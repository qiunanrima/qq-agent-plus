import { memoryError, normalizeText, safeContent } from './store.js';

const ordinary = value => value === 'semantic' || value === 'relationship';
const ordinaryEvidence = value => value === 'self_report' || value === 'interaction';
const fieldsAllowed = (store, ctx, fields) => fields.every(field => {
  if (!field) return true;
  try { safeContent(field); } catch { return false; }
  return store.canStore(ctx, field);
});
const factKey = c => JSON.stringify([c.factKey, c.conditionKey || '']);

export function writableCandidate(store, ctx, c, old, now) {
  const source = c.roots.at(-1);
  return (c.validUntil == null || c.validUntil > now)
    && (!old || (source.sequence > old.source_sequence && source.occurred_at >= old.valid_from
      && old.mutate_policy === 'revise' && old.mention_policy === 'allow' && old.decay_policy === 'natural'))
    && fieldsAllowed(store, ctx, [c.content, c.factKey, c.conditionKey]);
}

export function sameFact(c, m, now) {
  return m && c.kind !== 'event' && c.kind === m.kind && c.epistemicType === m.epistemic_type
    && c.conditionKey === m.condition_key && (c.validUntil ?? null) === m.valid_until
    && m.valid_from <= now && (m.valid_until == null || m.valid_until > now)
    && c.roots.at(-1).sequence > m.source_sequence && c.roots.at(-1).occurred_at >= m.valid_from
    && m.status === 'active' && m.mention_policy === 'allow' && m.mutate_policy === 'revise' && m.decay_policy === 'natural';
}

// Separate policy/identity checks from the model's sole job: comparing two
// already-permitted strings. No DB ID, original event, fact key or scope label
// is needed by the additional provider.
export function buildComparison(store, ctx, candidates, heads, now, validateSources) {
  const db = store.db;
  const rootContexts = db.prepare(`SELECT m.* FROM memory_lineage l JOIN memories m ON m.memory_id=l.child_id
    WHERE l.child_type='memory' AND l.parent_type='event' AND l.parent_id=?`);
  const mayCompare = m => ordinary(m.kind) && ordinaryEvidence(m.epistemic_type) && m.condition_key !== 'mail_summary'
    && m.disclosure_scope === ctx.scopeId && m.source_scope === ctx.scopeId && m.subject_id === ctx.actorId
    && m.mention_policy === 'allow' && m.mutate_policy === 'revise' && m.decay_policy === 'natural'
    && fieldsAllowed(store, ctx, [m.content, m.fact_key, m.condition_key]);
  const protectedRoots = new Map();
  const protectedRoot = id => {
    if (!protectedRoots.has(id)) protectedRoots.set(id, rootContexts.all(id).some(m => !mayCompare(m)));
    return protectedRoots.get(id);
  };
  const rows = candidates.filter(c => {
    const old = heads.get(factKey(c));
    return ordinary(c.kind) && ordinaryEvidence(c.epistemicType) && c.conditionKey !== 'mail_summary'
      && writableCandidate(store, ctx, c, old, now) && (!old || mayCompare(old))
      && !(sameFact(c, old, now) && normalizeText(old.content) === normalizeText(c.content))
      && !c.sourceIds.some(protectedRoot);
  }).map(c => ({ c, allowed: [] }));
  if (!rows.length) return null;
  const existing = db.prepare(`SELECT m.* FROM memories m WHERE m.source_scope=? AND m.disclosure_scope=? AND m.subject_id=?
    AND m.status='active' AND m.kind IN ('semantic','relationship') AND m.epistemic_type IN ('self_report','interaction')
    AND m.mention_policy='allow' AND m.mutate_policy='revise' AND m.decay_policy='natural' AND m.condition_key!='mail_summary'
    AND m.valid_from<=? AND (m.valid_until IS NULL OR m.valid_until>?)
    AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.scope_id=m.source_scope AND t.target_type='memory' AND t.target_id=m.memory_id)
    ORDER BY m.source_sequence DESC LIMIT 100`).all(ctx.scopeId, ctx.scopeId, ctx.actorId, now, now);
  const source = db.prepare('SELECT event_id FROM raw_events WHERE sequence=? AND scope_id=? AND actor_id=?');
  const parents = db.prepare("SELECT parent_id FROM memory_lineage WHERE child_type='memory' AND child_id=? AND parent_type='event' LIMIT 101");
  const memories = new Map();
  const existingMemories = [];
  let chars = 0;
  for (const m of existing) {
    const allowed = rows.filter(({ c }) => {
      const head = heads.get(factKey(c));
      return (!head || head.memory_id === m.memory_id) && sameFact(c, m, now);
    });
    if (!allowed.length || !mayCompare(m)) continue;
    const primary = source.get(m.source_sequence, ctx.scopeId, ctx.actorId);
    const ids = parents.all(m.memory_id).map(edge => edge.parent_id);
    if (!primary || !ids.includes(primary.event_id) || ids.length > 100 || ids.some(protectedRoot)) continue;
    try { validateSources(ids); }
    catch (error) {
      if (['NO_STORE', 'RESTRICTED_SOURCE', 'DELETED_SOURCE', 'INVALID_SOURCE'].includes(error?.code)) continue;
      throw error;
    }
    const id = 'm' + memories.size;
    const item = { id, content: m.content };
    const size = JSON.stringify(item).length + 1;
    if (chars + size > 12000) continue;
    chars += size;
    memories.set(id, m); existingMemories.push(item);
    for (const row of allowed) row.allowed.push(id);
  }
  const selected = rows.filter(row => row.allowed.length);
  if (!selected.length) return null;
  return { rows: selected, memories, input: { existingMemories, candidates: selected.map(({ c, allowed }, candidateIndex) =>
    ({ candidateIndex, content: c.content, allowed })) } };
}

export function readMatches(response, comparison) {
  const fail = () => { throw memoryError('INVALID_CANDIDATE'); };
  const content = response?.message?.content;
  if (typeof content !== 'string' || content.length > 12000) fail();
  let data;
  try { data = JSON.parse(content); } catch { fail(); }
  if (!data || Array.isArray(data) || Object.keys(data).length !== 1 || !Array.isArray(data.duplicates)
    || data.duplicates.length > comparison.rows.length) fail();
  const matches = new Map();
  for (const pair of data.duplicates) {
    if (!pair || Array.isArray(pair) || Object.keys(pair).length !== 2 || !Number.isSafeInteger(pair.candidateIndex)) fail();
    const row = comparison.rows[pair.candidateIndex];
    if (!row || matches.has(row.c) || !row.allowed.includes(pair.memoryId)) fail();
    matches.set(row.c, comparison.memories.get(pair.memoryId));
  }
  return matches;
}
