import { createHash } from 'node:crypto';
import { memoryError } from './error.js';
import { normalizeText } from './normalize-text.js';
import { clusterKey, cues, rankAuthorized } from './rank.js';
import { RETRIEVAL_SCHEMA } from './retrieval-schema.js';
import { normalizeRetrievalConfig } from './retrieval-config.js';
import { validateVector } from './embeddings.js';

export const TOKENIZER_VERSION = 'nfkc-cjk-1-2-3-unicode61-v1';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const modes = new Set(['current', 'history', 'explicit', 'automatic', 'tool']);
const bounded = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const aliasTypes = new Set(['name', 'nickname', 'acronym', 'phrase']);
const tagTypes = new Set(['topic', 'person', 'keyword', 'project']);
const provenanceWhere = `m.epistemic_type!='fiction' AND m.mention_policy!='no_disclosure'
  AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.scope_id=m.source_scope AND t.target_type='memory' AND t.target_id=m.memory_id)
  AND EXISTS (SELECT 1 FROM raw_events e WHERE e.sequence=m.source_sequence AND e.scope_id=m.source_scope AND e.actor_id=m.subject_id
    AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.scope_id=e.scope_id AND t.target_type='event' AND t.target_id=e.event_id))
  AND NOT EXISTS (SELECT 1 FROM memory_lineage l LEFT JOIN raw_events e ON e.event_id=l.parent_id
    WHERE l.child_type='memory' AND l.child_id=m.memory_id AND l.parent_type='event'
    AND (e.event_id IS NULL OR e.scope_id!=m.source_scope OR e.actor_id!=m.subject_id
      OR EXISTS (SELECT 1 FROM tombstones t WHERE t.scope_id=e.scope_id AND t.target_type='event' AND t.target_id=e.event_id)))`;
// Discovery must exclude rows that a history rebuild would skip. Otherwise a
// permanently blocked missing vector can continually reopen a completed job.
// Keep canStore/#roots and the epoch checks at dispatch/commit as the authority.
const vectorIndexableWhere = `${provenanceWhere} AND m.source_scope=m.disclosure_scope AND m.disclosure_scope=d.scope_id AND m.status!='revoked' AND m.valid_from<=?
  AND NOT EXISTS (SELECT 1 FROM memory_policy_rules p WHERE p.scope_id=m.source_scope AND p.actor_id=m.subject_id
    AND (p.selector='*' OR instr(memory_retrieval_normalize(m.content),p.selector)>0
      OR EXISTS (SELECT 1 FROM raw_events e WHERE (e.sequence=m.source_sequence OR e.event_id IN
        (SELECT parent_id FROM memory_lineage WHERE child_type='memory' AND child_id=m.memory_id AND parent_type='event'))
        AND instr(memory_retrieval_normalize(e.content),p.selector)>0)))`;

// FTS5 unicode61 does not segment Chinese. Encode deterministic local CJK
// unigrams/bigrams/trigrams as ASCII tokens; never interpolate MATCH syntax.
export function ftsTerms(text) {
  const terms = new Set(cues(normalizeText(text)));
  for (const [run] of normalizeText(text).matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu)) {
    const chars = [...run];
    for (const char of chars) terms.add(char);
    for (let i = 0; i + 2 < chars.length; i++) terms.add(chars.slice(i, i + 3).join(''));
  }
  return [...terms].map(term => `x${Buffer.from(term).toString('hex')}`);
}

export class MemoryRetrieval {
  #cache = new Map();
  #running = new Set();
  #pendingEmbeddings = new Map();
  #signature = '';
  #adapter = null;
  #generation = 0;
  constructor(store, { config = () => ({}), embeddingAdapter = null, budget = null,
    guard = () => {}, invalidate = () => {} } = {}) {
    this.store = store; this.db = store.db; this.config = config; this.adapter = embeddingAdapter;
    this.budget = budget; this.guard = guard; this.bump = invalidate; this.lastError = '';
    this.db.function('memory_retrieval_normalize', { deterministic: true }, normalizeText);
    store.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_retrieval_schema'").get()) {
        const versions = this.db.prepare('SELECT version FROM memory_retrieval_schema').all();
        if (versions.length !== 1 || versions[0].version !== 1) throw memoryError('NEWER_RETRIEVAL_SCHEMA');
      }
      this.db.exec(RETRIEVAL_SCHEMA);
    });
    try {
      this.db.exec("CREATE VIRTUAL TABLE temp.memory_fts_probe USING fts5(content,tokenize='unicode61'); DROP TABLE temp.memory_fts_probe;");
      this.ftsAvailable = true;
    } catch { this.ftsAvailable = false; }
  }
  async drain() {
    // A cancelled consumer may finish before provider usage arrives. Keep the
    // database open for accounting up to the original request deadline; an
    // unresponsive provider must not prevent shutdown indefinitely.
    await Promise.allSettled([...this.#pendingEmbeddings].map(async ([work, deadline]) => {
      let timer;
      try {
        await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]);
      } finally { clearTimeout(timer); }
    }));
  }
  settings() { return normalizeRetrievalConfig(this.config()); }
  descriptor() {
    const adapter = typeof this.adapter === 'function' ? this.adapter() : this.adapter;
    if (!this.settings().vectorsEnabled || !adapter) return null;
    if (typeof adapter.encode !== 'function' || !bounded(adapter.dimensions, 1, 4096)
      || ![adapter.modelVersion, adapter.provider].every(value => typeof value === 'string' && /^[\w./:@+-]{1,160}$/u.test(value))) throw memoryError('INVALID_EMBEDDING_ADAPTER');
    return { adapter, modelVersion: adapter.modelVersion, dimensions: adapter.dimensions, provider: adapter.provider,
      indexVersion: JSON.stringify([adapter.provider, adapter.modelVersion]) };
  }
  invalidate(scopeId = null) {
    for (const [key, entry] of this.#cache) if (!scopeId || entry.scopeId === scopeId) this.#cache.delete(key);
  }
  synchronize() {
    const signature = JSON.stringify(this.settings());
    const adapter = this.descriptor()?.adapter || null;
    if (signature !== this.#signature || adapter !== this.#adapter) {
      this.#signature = signature; this.#adapter = adapter; this.#generation++; this.invalidate();
    }
    return this.#generation;
  }
  status() {
    const descriptor = this.descriptor();
    return { fts: this.settings().ftsEnabled && this.ftsAvailable, tokenizer: TOKENIZER_VERSION,
      vectors: Boolean(descriptor), modelVersion: descriptor?.modelVersion || null, dimensions: descriptor?.dimensions || null,
      vectorIndex: 'scoped-exact-cosine', queryCacheEntries: this.#cache.size, errorCode: this.lastError,
      rebuilds: this.db.prepare('SELECT channel,status,count(*) AS count FROM memory_rebuilds GROUP BY channel,status').all() };
  }
  #partition(scopeId, create = false) {
    if (!/^[a-f0-9]{64}$/u.test(scopeId)) throw memoryError('DENIED');
    const name = `memory_fts_${scopeId}`;
    if (!create) {
      const registered = this.db.prepare('SELECT table_name FROM memory_fts_partitions WHERE scope_id=? AND tokenizer_version=?')
        .get(scopeId, TOKENIZER_VERSION)?.table_name;
      if (registered && registered !== name) throw memoryError('FTS_UNAVAILABLE');
      return registered || null;
    }
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(content,tags_text,tokenize='unicode61');
      CREATE TRIGGER IF NOT EXISTS ${name}_delete AFTER DELETE ON memory_search_documents WHEN old.scope_id='${scopeId}' BEGIN
        DELETE FROM ${name} WHERE rowid=old.search_id;
      END;`);
    this.db.prepare('INSERT INTO memory_fts_partitions VALUES(?,?,?) ON CONFLICT(scope_id) DO UPDATE SET tokenizer_version=excluded.tokenizer_version')
      .run(scopeId, name, TOKENIZER_VERSION);
    return name;
  }
  #options(options = {}) {
    const { mode = 'current', factKey = null, conditionKey = '', subjectId = null, limit = 8,
      focus = 'neutral' } = options;
    if (!modes.has(mode) || !bounded(limit, 0, 100000) || !['neutral', 'problem', 'distress'].includes(focus)) throw memoryError('INVALID_INPUT');
    const query = normalizeText(String(options.query || '').slice(0, 500));
    return { mode, factKey, conditionKey, subjectId, limit: Math.min(20, Math.max(1, limit)), query, focus };
  }
  #authorized(ctx, options) {
    this.store.assertContext(ctx);
    const params = [ctx.scopeId, ctx.scopeId, this.store.now()];
    let where = `m.disclosure_scope=? AND m.source_scope=? AND m.valid_from<=? AND ${provenanceWhere}`;
    if (options.mode !== 'history') {
      where += " AND m.status IN ('active','dormant') AND (m.valid_until IS NULL OR m.valid_until>?)"; params.push(this.store.now());
    } else where += " AND m.status!='revoked'";
    if (['current', 'automatic', 'tool'].includes(options.mode)) where += " AND m.status='active'";
    if (options.mode === 'automatic') {
      where += " AND m.mention_policy='allow' AND (m.cooldown_until IS NULL OR m.cooldown_until<=?)"; params.push(this.store.now());
    }
    if (options.factKey !== null) {
      where += ' AND m.fact_key=? AND m.condition_key=?'; params.push(String(options.factKey), String(options.conditionKey));
    } else where += " AND m.condition_key=''";
    if (options.subjectId !== null) { where += ' AND m.subject_id=?'; params.push(String(options.subjectId)); }
    return { where, params };
  }
  #roots(ctx, memory) {
    this.store.assertContext(ctx);
    if (memory.source_scope !== ctx.scopeId || memory.disclosure_scope !== ctx.scopeId) throw memoryError('DENIED');
    const roots = this.db.prepare(`SELECT e.* FROM raw_events e WHERE e.sequence=? OR e.event_id IN
      (SELECT parent_id FROM memory_lineage WHERE child_type='memory' AND child_id=? AND parent_type='event') ORDER BY e.sequence`)
      .all(memory.source_sequence, memory.memory_id);
    const expected = this.db.prepare("SELECT count(*) AS n FROM memory_lineage WHERE child_type='memory' AND child_id=? AND parent_type='event'").get(memory.memory_id).n;
    if (!roots.length || !roots.some(root => root.sequence === memory.source_sequence) || roots.length < expected
      || roots.some(root => root.scope_id !== ctx.scopeId || root.actor_id !== memory.subject_id || this.store.isDeletedEvent(ctx, root.platform_id)
        || this.db.prepare("SELECT 1 FROM tombstones WHERE scope_id=? AND target_type='event' AND target_id=?").get(ctx.scopeId, root.event_id))) throw memoryError('DELETED_SOURCE');
    return roots;
  }
  #fingerprint(ctx, memory) {
    const roots = this.#roots(ctx, memory);
    const aliases = this.db.prepare('SELECT * FROM memory_aliases WHERE memory_id=? ORDER BY alias_type,alias_value').all(memory.memory_id);
    const tags = this.db.prepare('SELECT * FROM memory_tags WHERE memory_id=? ORDER BY tag_type,tag_value').all(memory.memory_id);
    return { roots, aliases, tags, fingerprint: hash([memory.memory_id, memory.revision, memory.source_scope,
      memory.disclosure_scope, memory.content, memory.fact_key, memory.condition_key, roots, aliases, tags]) };
  }
  // Called by the store in the memory write transaction, after provenance exists.
  indexMemory(ctx, memoryId) {
    const memory = this.db.prepare('SELECT * FROM memories WHERE memory_id=? AND disclosure_scope=?').get(memoryId, ctx.scopeId);
    if (!memory) throw memoryError('DELETED_SOURCE');
    const data = this.#fingerprint(ctx, memory);
    if (!this.ftsAvailable || !this.settings().ftsEnabled) return false;
    try {
      const table = this.#partition(ctx.scopeId, true);
      const document = this.db.prepare('SELECT * FROM memory_search_documents WHERE memory_id=?').get(memoryId);
      this.db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(document.search_id);
      this.db.prepare(`INSERT INTO ${table}(rowid,content,tags_text) VALUES(?,?,?)`).run(document.search_id,
        ftsTerms(`${memory.content} ${memory.fact_key}`).join(' '), ftsTerms([...data.aliases.map(a => a.alias_value), ...data.tags.map(t => t.tag_value)].join(' ')).join(' '));
      this.db.prepare('UPDATE memory_search_documents SET fingerprint=? WHERE memory_id=?').run(data.fingerprint, memoryId);
      return true;
    } catch { this.lastError = 'FTS_UNAVAILABLE'; return false; }
  }
  setMetadata(ctx, { memoryId, expectedRevision, ticket, aliases = [], tags = [] } = {}) {
    return this.store.transaction(() => {
      this.store.assertEpoch(ctx, ticket);
      const memory = this.store.getMemory(ctx, memoryId);
      if (memory.subject_id !== ctx.actorId || memory.revision !== expectedRevision || memory.status !== 'active') throw memoryError('CONFLICT');
      const roots = this.#roots(ctx, memory);
      const validate = (entries, types, tag) => {
        if (!Array.isArray(entries) || entries.length > 32) throw memoryError('INVALID_METADATA');
        const seen = new Set();
        return entries.map(entry => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)
            || Object.keys(entry).some(key => !['type', 'value', 'sourceId', ...(tag ? ['weight'] : [])].includes(key))
            || !types.has(entry.type) || typeof entry.value !== 'string' || !entry.value.trim() || entry.value.length > 100
            || /[\p{C}]/u.test(entry.value) || /(?:Bearer\s|sk-[\w-]{12,}|(?:password|api[_ -]?key|token)\s*[:=])/iu.test(entry.value)
            || !roots.some(root => root.event_id === entry.sourceId && this.store.canStore(ctx, root.content))) throw memoryError('INVALID_METADATA');
          const value = normalizeText(entry.value), key = JSON.stringify([entry.type, value]);
          const weight = tag ? entry.weight ?? 1 : 1;
          if (!value || value.length > 100 || seen.has(key) || typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 || weight > 1
            || !this.store.canStore(ctx, value)) throw memoryError('INVALID_METADATA');
          seen.add(key); return { type: entry.type, value, sourceId: entry.sourceId, weight };
        });
      };
      const validAliases = validate(aliases, aliasTypes, false), validTags = validate(tags, tagTypes, true);
      this.db.prepare('DELETE FROM memory_aliases WHERE memory_id=?').run(memoryId);
      this.db.prepare('DELETE FROM memory_tags WHERE memory_id=?').run(memoryId);
      for (const entry of validAliases) this.db.prepare('INSERT INTO memory_aliases VALUES(?,?,?,?)').run(memoryId, entry.type, entry.value, entry.sourceId);
      for (const entry of validTags) this.db.prepare('INSERT INTO memory_tags VALUES(?,?,?,?,?)').run(memoryId, entry.type, entry.value, entry.weight, entry.sourceId);
      this.db.prepare('DELETE FROM memory_vectors WHERE search_id=(SELECT search_id FROM memory_search_documents WHERE memory_id=?)').run(memoryId);
      this.db.prepare("UPDATE memory_search_documents SET fingerprint='' WHERE memory_id=?").run(memoryId);
      this.db.prepare(`UPDATE memory_rebuilds SET cursor=0,status='pending',lease_epoch=lease_epoch+1,lease_until=0,
        attempts=0,next_attempt_at=0,error_code='' WHERE scope_id=?`).run(ctx.scopeId);
      this.indexMemory(ctx, memoryId); this.bump(ctx); this.invalidate(ctx.scopeId);
      return { aliases: validAliases.length, tags: validTags.length };
    });
  }
  search(ctx, raw = {}, { queryVector = null, descriptor = null } = {}) {
    const options = this.#options(raw), { query, mode, limit } = options;
    const { where, params } = this.#authorized(ctx, options);
    const trace = { channels: { lexical: 0, fts: 0, alias: 0, tag: 0, vector: 0 }, degraded: [], clusters: 0, suppressed: '' };
    if ((!query && options.factKey === null) || (mode === 'automatic' && [...query].length < 2)) return { memories: [], trace };
    // The fallback scans only authorized rows. It is also the independent path
    // for <3-character names, missing FTS5, and a partially rebuilt index.
    const rows = this.db.prepare(`SELECT m.* FROM memories m WHERE ${where} ORDER BY m.source_sequence DESC`).all(...params)
      .filter(memory => { try { this.#roots(ctx, memory); return true; } catch (error) { if (error.code === 'DELETED_SOURCE') return false; throw error; } });
    trace.authorized = rows.length;
    if (!query || ['current', 'tool'].includes(mode)) {
      const groups = new Map();
      for (const memory of rows) if ((!query || memory.normalized_content.includes(query) || normalizeText(memory.fact_key) === query) && !groups.has(clusterKey(memory))) groups.set(clusterKey(memory), { ...memory });
      return { memories: [...groups.values()].slice(0, limit), trace };
    }
    const channels = {}, authorized = new Map(rows.map(row => [row.memory_id, row]));
    for (const [name, table, column] of [['alias', 'memory_aliases', 'alias_value'], ['tag', 'memory_tags', 'tag_value']]) {
      const terms = [...new Set([query, ...cues(query)])].slice(0, 128);
      try {
        const hits = this.db.prepare(`SELECT m.memory_id AS id,${name === 'tag' ? 'x.weight' : '1'} AS strength FROM ${table} x
          JOIN memories m USING(memory_id) WHERE ${where} AND x.${column} IN (${terms.map(() => '?').join(',')})`)
          .all(...params, ...terms).filter(hit => authorized.has(hit.id) && (name !== 'tag' || hit.strength >= (mode === 'automatic' ? 0.75 : 0.2)));
        channels[name] = hits; trace.channels[name] = new Set(hits.map(hit => hit.id)).size;
      } catch { trace.degraded.push(`${name.toUpperCase()}_UNAVAILABLE`); }
    }
    if (this.settings().ftsEnabled && this.ftsAvailable) {
      try {
        const table = this.#partition(ctx.scopeId);
        if (table) channels.fts = this.db.prepare(`SELECT m.memory_id AS id,-bm25(${table}) AS strength FROM ${table}
          JOIN memory_search_documents d ON d.search_id=${table}.rowid JOIN memories m USING(memory_id)
          WHERE ${where} AND ${table} MATCH ? ORDER BY bm25(${table})`)
          .all(...params, ftsTerms(query).slice(0, 128).map(term => `"${term}"`).join(' OR ')).filter(hit => authorized.has(hit.id));
        trace.channels.fts = channels.fts?.length || 0;
      } catch { trace.degraded.push('FTS_UNAVAILABLE'); }
    } else trace.degraded.push('FTS_DISABLED');
    if (queryVector && descriptor) {
      const vector = validateVector(queryVector, descriptor.dimensions);
      channels.vector = [];
      // Exact cosine is intentionally scope/version partitioned, with every
      // authorization predicate in SQL before any similarity or top-k operation.
      try {
        for (const hit of this.db.prepare(`SELECT v.*,m.memory_id FROM memory_vectors v
          JOIN memory_search_documents d USING(search_id) JOIN memories m USING(memory_id)
          WHERE ${where} AND v.partition_id=? AND v.model_version=? AND v.dimensions=?`).iterate(...params, ctx.scopeId, descriptor.indexVersion, descriptor.dimensions)) {
          const memory = authorized.get(hit.memory_id);
          if (!memory || this.#fingerprint(ctx, memory).fingerprint !== hit.fingerprint) continue;
          const embedding = validateVector(JSON.parse(hit.embedding), descriptor.dimensions);
          const strength = embedding.reduce((sum, n, i) => sum + n * vector[i], 0);
          if (strength >= (mode === 'automatic' ? 0.92 : 0.75)) channels.vector.push({ id: memory.memory_id, strength });
        }
      } catch { trace.degraded.push('VECTOR_UNAVAILABLE'); channels.vector = []; }
      trace.channels.vector = channels.vector.length;
    }
    const memories = rankAuthorized(rows, query, mode, limit, this.store.now(), { channels, trace, focus: options.focus });
    return { memories, trace };
  }
  #cacheKey(ctx, ticket, descriptor, query) {
    return hash([ctx.scopeId, ctx.actorId, ticket.epoch, descriptor.provider, descriptor.modelVersion, descriptor.dimensions, query]);
  }
  simulate(ctx, raw = {}) {
    const options = this.#options(raw), ticket = this.store.ticket(ctx), descriptor = this.descriptor();
    const cached = descriptor && this.#signature === JSON.stringify(this.settings()) && this.#adapter === descriptor.adapter
      && this.#cache.get(this.#cacheKey(ctx, ticket, descriptor, options.query));
    const result = this.search(ctx, options, { descriptor, queryVector: cached && cached.expires > this.store.now() ? cached.vector : null });
    if (descriptor && (!cached || cached.expires <= this.store.now())) result.trace.degraded.push('VECTOR_QUERY_UNAVAILABLE');
    return result;
  }
  async #encode(ctx, texts, descriptor, tier, signal, guard) {
    if (!this.budget) throw memoryError('ACCOUNTING_UNAVAILABLE');
    const settings = this.settings(), ticket = this.store.ticket(ctx), generation = this.synchronize();
    const check = () => {
      signal?.throwIfAborted(); guard?.(); this.guard(); this.store.assertEpoch(ctx, ticket);
      const current = this.descriptor();
      if (this.synchronize() !== generation || !current || current.adapter !== descriptor.adapter || current.indexVersion !== descriptor.indexVersion || current.dimensions !== descriptor.dimensions) throw memoryError('STALE_INDEX_VERSION');
    };
    check();
    const controller = new AbortController();
    const callSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timeout = setTimeout(() => controller.abort(memoryError('EMBEDDING_TIMEOUT')), settings.timeoutMs);
    try {
      const work = this.budget.runEmbedding({ tier, provider: descriptor.provider, model: descriptor.modelVersion, texts }, () => {
        check();
        return descriptor.adapter.encode(texts, { scopeId: ctx.scopeId, actorId: ctx.actorId, purpose: tier === 'recall' ? 'query' : 'rebuild', signal: callSignal });
      });
      this.#pendingEmbeddings.set(work, Date.now() + settings.timeoutMs);
      const settled = () => this.#pendingEmbeddings.delete(work);
      work.then(settled, settled);
      const result = await new Promise((resolve, reject) => {
        const abort = () => reject(callSignal.reason || memoryError('EMBEDDING_UNAVAILABLE'));
        callSignal.addEventListener('abort', abort, { once: true });
        if (callSignal.aborted) abort();
        work.then(resolve, reject).finally(() => callSignal.removeEventListener('abort', abort));
      });
      check();
      if (!Array.isArray(result?.vectors) || result.vectors.length !== texts.length) throw memoryError('INVALID_EMBEDDING');
      return result.vectors.map(vector => validateVector(vector, descriptor.dimensions));
    } finally { clearTimeout(timeout); }
  }
  async retrieve(ctx, raw = {}, { signal, guard = () => {} } = {}) {
    const options = this.#options(raw), ticket = this.store.ticket(ctx);
    this.synchronize();
    guard(); this.guard();
    const descriptor = this.descriptor();
    if (!descriptor || !options.query || ['current', 'tool'].includes(options.mode)) return this.search(ctx, options).memories;
    const key = this.#cacheKey(ctx, ticket, descriptor, options.query);
    const settings = this.settings();
    let vector;
    for (const [cacheKey, entry] of this.#cache) if (entry.expires <= this.store.now()
      || entry.scopeId === ctx.scopeId && entry.epoch !== ticket.epoch) this.#cache.delete(cacheKey);
    try {
      const cached = this.#cache.get(key);
      if (cached) vector = cached.vector;
      else {
        [vector] = await this.#encode(ctx, [options.query], descriptor, 'recall', signal, guard);
        guard(); this.store.assertEpoch(ctx, ticket);
        if (settings.cacheTtlMs) {
          if (this.#cache.size >= 64) this.#cache.delete(this.#cache.keys().next().value);
          this.#cache.set(key, { vector, scopeId: ctx.scopeId, epoch: ticket.epoch, expires: this.store.now() + settings.cacheTtlMs });
        }
      }
      this.lastError = '';
    } catch (error) {
      guard(); this.guard(); this.store.assertEpoch(ctx, ticket);
      if (signal?.aborted) throw signal.reason;
      this.lastError = ['BUDGET_EXHAUSTED', 'ACCOUNTING_UNAVAILABLE', 'EMBEDDING_TIMEOUT', 'STALE_INDEX_VERSION'].includes(error.code) ? error.code : 'EMBEDDING_UNAVAILABLE';
    }
    guard(); this.guard(); this.store.assertEpoch(ctx, ticket);
    return this.search(ctx, options, { queryVector: vector, descriptor }).memories;
  }
  requestRebuild(ctx, { channel = 'fts', restart = false } = {}) {
    this.store.assertContext(ctx);
    if (!['fts', 'vector'].includes(channel) || typeof restart !== 'boolean') throw memoryError('INVALID_INPUT');
    const descriptor = channel === 'vector' ? this.descriptor() : { indexVersion: TOKENIZER_VERSION, dimensions: 0 };
    if (!descriptor) throw memoryError('VECTORS_DISABLED');
    const key = [ctx.scopeId, channel, descriptor.indexVersion, descriptor.dimensions, ctx.actorId];
    return this.store.transaction(() => {
      const through = this.db.prepare(`SELECT coalesce(max(search_id),0) AS n FROM memory_search_documents d JOIN memories m USING(memory_id)
        WHERE d.scope_id=? AND m.subject_id=?`).get(ctx.scopeId, ctx.actorId).n;
      const old = this.db.prepare('SELECT * FROM memory_rebuilds WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=?').get(...key);
      // A completed cursor records that rows were visited, not that hidden rows
      // were encoded. Reopen at the first currently indexable hole, including
      // holes preceding newly appended documents. Review/backoff/leases stay put.
      const missing = !restart && channel === 'vector' && old?.status === 'completed'
        ? this.db.prepare(`SELECT d.search_id FROM memory_search_documents d JOIN memories m USING(memory_id)
          WHERE d.scope_id=? AND m.subject_id=? AND d.search_id<=?
          AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.search_id=d.search_id AND v.model_version=? AND v.dimensions=?)
          AND ${vectorIndexableWhere} ORDER BY d.search_id LIMIT 1`)
          .get(ctx.scopeId, ctx.actorId, old.cursor, descriptor.indexVersion, descriptor.dimensions, this.store.now()) : null;
      if (!old) this.db.prepare("INSERT INTO memory_rebuilds(scope_id,channel,model_version,dimensions,actor_id,through_id,status) VALUES(?,?,?,?,?,?,'pending')").run(...key, through);
      else if (restart || old.status === 'completed' && (through > old.through_id || missing)) this.db.prepare(`UPDATE memory_rebuilds SET cursor=?,through_id=?,status='pending',
        lease_epoch=lease_epoch+1,lease_until=0,attempts=0,error_code='',next_attempt_at=0 WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=?`)
        .run(restart ? 0 : missing ? missing.search_id - 1 : old.cursor, through, ...key);
      return { ...this.db.prepare('SELECT * FROM memory_rebuilds WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=?').get(...key) };
    });
  }
  async rebuildBatch(ctx, { channel = 'fts', signal, guard = () => {} } = {}) {
    const settings = this.settings();
    const descriptor = channel === 'vector' ? this.descriptor() : { indexVersion: TOKENIZER_VERSION, dimensions: 0 };
    if (!descriptor) return { processed: 0, paused: true };
    const job = this.requestRebuild(ctx, { channel });
    const key = [ctx.scopeId, channel, descriptor.indexVersion, descriptor.dimensions, ctx.actorId], runKey = JSON.stringify(key);
    if (this.#running.has(runKey) || job.status === 'completed' || job.status === 'review'
      || job.next_attempt_at > this.store.now() || job.status === 'leased' && job.lease_until > this.store.now()) return { processed: 0, status: job.status };
    this.#running.add(runKey);
    let lease;
    try {
      guard(); this.guard();
      lease = this.store.transaction(() => {
        this.store.assertContext(ctx);
        if (job.attempts >= 3) {
          this.db.prepare(`UPDATE memory_rebuilds SET status='review',error_code='ATTEMPTS_EXHAUSTED',lease_until=0
            WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=? AND lease_epoch=?`)
            .run(...key, job.lease_epoch);
          return null;
        }
        const changed = this.db.prepare(`UPDATE memory_rebuilds SET status='leased',lease_epoch=lease_epoch+1,lease_until=?,attempts=attempts+1,
          last_served=(SELECT coalesce(max(last_served),0)+1 FROM memory_rebuilds)
          WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=? AND lease_epoch=? AND (status='pending' OR lease_until<=?)`)
          .run(this.store.now() + settings.timeoutMs + 1000, ...key, job.lease_epoch, this.store.now());
        return changed.changes ? { ...job, lease_epoch: job.lease_epoch + 1 } : null;
      });
      if (!lease) return { processed: 0 };
      const ticket = this.store.ticket(ctx), selected = [];
      let chars = 0, cursor = job.cursor;
      for (const document of this.db.prepare(`SELECT d.search_id,m.* FROM memory_search_documents d JOIN memories m USING(memory_id)
        WHERE d.scope_id=? AND m.subject_id=? AND d.search_id>? AND d.search_id<=? ORDER BY d.search_id LIMIT ?`).all(ctx.scopeId, ctx.actorId, job.cursor, job.through_id, settings.batchSize)) {
        if (chars + document.content.length > settings.maxBatchChars) break;
        cursor = document.search_id;
        const { where, params } = this.#authorized(ctx, { mode: 'history', factKey: document.fact_key, conditionKey: document.condition_key, subjectId: document.subject_id });
        if (!this.db.prepare(`SELECT 1 FROM memories m WHERE ${where} AND m.memory_id=?`).get(...params, document.memory_id)) continue;
        const data = this.#fingerprint(ctx, document);
        if (!this.store.canStore(ctx, document.content) || data.roots.some(root => !this.store.canStore(ctx, root.content))) continue;
        chars += document.content.length; selected.push({ document, fingerprint: data.fingerprint });
      }
      const vectors = channel === 'vector' && selected.length
        ? await this.#encode(ctx, selected.map(item => item.document.content), descriptor, 'consolidate', signal, guard) : [];
      return this.store.transaction(() => {
        guard(); this.guard(); signal?.throwIfAborted(); this.store.assertEpoch(ctx, ticket);
        const current = this.db.prepare('SELECT * FROM memory_rebuilds WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=?').get(...key);
        if (!current || current.status !== 'leased' || current.lease_epoch !== lease.lease_epoch || current.lease_until <= this.store.now()) throw memoryError('STALE_LEASE');
        for (const [i, item] of selected.entries()) {
          const live = this.db.prepare('SELECT * FROM memories WHERE memory_id=?').get(item.document.memory_id);
          if (!live || this.#fingerprint(ctx, live).fingerprint !== item.fingerprint) throw memoryError('DELETED_SOURCE');
          if (channel === 'fts') { if (!this.indexMemory(ctx, live.memory_id)) throw memoryError('FTS_UNAVAILABLE'); }
          else this.db.prepare(`INSERT INTO memory_vectors VALUES(?,?,?,?,?,?,?) ON CONFLICT(search_id,model_version,dimensions)
            DO UPDATE SET fingerprint=excluded.fingerprint,source_epoch=excluded.source_epoch,embedding=excluded.embedding`)
            .run(item.document.search_id, ctx.scopeId, descriptor.indexVersion, descriptor.dimensions, item.fingerprint, ticket.epoch,
              JSON.stringify(validateVector(vectors[i], descriptor.dimensions)));
        }
        if (!this.db.prepare(`SELECT 1 FROM memory_search_documents d JOIN memories m USING(memory_id)
          WHERE d.scope_id=? AND m.subject_id=? AND d.search_id>? AND d.search_id<=?`).get(ctx.scopeId, ctx.actorId, cursor, job.through_id)) cursor = job.through_id;
        const status = cursor >= job.through_id ? 'completed' : 'pending';
        this.db.prepare(`UPDATE memory_rebuilds SET cursor=?,status=?,lease_until=0,attempts=0,error_code='' WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=?`)
          .run(cursor, status, ...key);
        return { processed: selected.length, cursor, status };
      });
    } catch (error) {
      const safe = new Set(['STALE_EPOCH', 'SCOPE_FROZEN', 'STALE_LEASE', 'STALE_INDEX_VERSION', 'DELETED_SOURCE', 'BUDGET_EXHAUSTED', 'ACCOUNTING_UNAVAILABLE', 'FTS_UNAVAILABLE', 'DISABLED', 'DENIED']);
      const code = safe.has(error.code) ? error.code : 'EMBEDDING_UNAVAILABLE'; this.lastError = code;
      const retryFree = ['STALE_EPOCH', 'SCOPE_FROZEN', 'STALE_LEASE', 'STALE_INDEX_VERSION', 'BUDGET_EXHAUSTED', 'ACCOUNTING_UNAVAILABLE', 'DISABLED', 'DENIED'].includes(code);
      if (lease) this.db.prepare(`UPDATE memory_rebuilds SET status=CASE WHEN attempts-? >=3 THEN 'review' ELSE 'pending' END,
        attempts=max(0,attempts-?),error_code=?,lease_until=0,next_attempt_at=? WHERE scope_id=? AND channel=? AND model_version=? AND dimensions=? AND actor_id=? AND lease_epoch=?`)
        .run(retryFree ? 1 : 0, retryFree ? 1 : 0, code, this.store.now() + 30000, ...key, lease.lease_epoch);
      return { processed: 0, errorCode: code };
    } finally { this.#running.delete(runKey); }
  }
  async maintain({ botId, signal, guard = () => {}, authorize = () => true }) {
    // One scope and one bounded batch per maintenance tick. No global top-k or
    // bulk provider call. Disabled vectors retain their rows and progress.
    const descriptor = this.descriptor(), fts = this.settings().ftsEnabled && this.ftsAvailable;
    const candidates = this.db.prepare(`SELECT s.*,r.actor_id,r.channel,r.last_served FROM memory_rebuilds r JOIN scopes s USING(scope_id)
      WHERE s.bot_id=? AND s.frozen=0 AND (r.status='pending' OR r.status='leased' AND r.lease_until<=?) AND r.next_attempt_at<=?
      AND ((? AND r.channel='fts' AND r.model_version=?) OR (? AND r.channel='vector' AND r.model_version=? AND r.dimensions=?))
      ORDER BY r.last_served,r.rowid LIMIT 64`).all(botId, this.store.now(), this.store.now(), fts ? 1 : 0, TOKENIZER_VERSION,
      descriptor ? 1 : 0, descriptor?.indexVersion || '', descriptor?.dimensions || 0);
    for (const channel of [fts ? 'fts' : null, descriptor ? 'vector' : null].filter(Boolean)) {
      const version = channel === 'fts' ? TOKENIZER_VERSION : descriptor.indexVersion, dimensions = channel === 'fts' ? 0 : descriptor.dimensions;
      candidates.push(...this.db.prepare(`SELECT s.*,m.subject_id AS actor_id,? AS channel FROM memory_search_documents d
        JOIN memories m USING(memory_id) JOIN scopes s ON s.scope_id=d.scope_id
        WHERE s.bot_id=? AND s.frozen=0
        AND ${channel === 'fts' ? "(d.fingerprint='' OR NOT EXISTS (SELECT 1 FROM memory_fts_partitions p WHERE p.scope_id=d.scope_id AND p.tokenizer_version=?))" : 'NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.search_id=d.search_id AND v.model_version=? AND v.dimensions=?)'}
        AND ${channel === 'vector' ? vectorIndexableWhere : "m.epistemic_type!='fiction' AND m.mention_policy!='no_disclosure' AND m.status!='revoked'"}
        AND NOT EXISTS (SELECT 1 FROM memory_rebuilds r WHERE r.scope_id=s.scope_id AND r.channel=? AND r.model_version=?
          AND r.dimensions=? AND r.actor_id=m.subject_id AND r.through_id>=d.search_id ${channel === 'vector' ? "AND r.status!='completed'" : ''}) ORDER BY d.search_id LIMIT 64`)
        .all(channel, botId, ...(channel === 'vector' ? [version, dimensions, this.store.now()] : [TOKENIZER_VERSION]), channel, version, dimensions));
    }
    candidates.sort((a, b) => (a.last_served || 0) - (b.last_served || 0));
    for (const candidate of candidates) {
      const ctx = this.store.context({ botId, kind: candidate.kind, peerId: candidate.peer_id, actorId: candidate.actor_id });
      const scopedGuard = () => { guard(); if (authorize(ctx) !== true) throw memoryError('DENIED'); };
      try { scopedGuard(); } catch { continue; }
      await this.rebuildBatch(ctx, { channel: candidate.channel, signal, guard: scopedGuard });
      return;
    }
  }
}
