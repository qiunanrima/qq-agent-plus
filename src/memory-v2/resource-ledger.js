import { randomUUID } from 'node:crypto';

export const usageTiers = Object.freeze(['chat', 'recall', 'direct', 'executor', 'extract', 'consolidate']);

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid usage count');
  return value;
}

// One DB connection per caller. BEGIN IMMEDIATE serializes admissions across workers.
// Reservations survive a crash: release only after accounting or confirmed non-use.
export class ResourceLedger {
  constructor(db) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS memory_v2_usage (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, tier TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      reserved INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0,
      input INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
      embeddings INTEGER NOT NULL DEFAULT 0, admission_provider TEXT, admission_model TEXT);
      CREATE INDEX IF NOT EXISTS memory_v2_usage_day ON memory_v2_usage(day,tier,provider,model)`);
    const columns = new Set(db.prepare('PRAGMA table_info(memory_v2_usage)').all().map(column => column.name));
    for (const column of ['admission_provider', 'admission_model']) {
      if (!columns.has(column)) db.exec(`ALTER TABLE memory_v2_usage ADD COLUMN ${column} TEXT`);
    }
    db.exec(`UPDATE memory_v2_usage SET admission_provider=coalesce(admission_provider,provider),
      admission_model=coalesce(admission_model,model) WHERE admission_provider IS NULL OR admission_model IS NULL`);
  }

  reserve({ tier, provider, model, tokens, cap, now = Date.now() }) {
    if (!usageTiers.includes(tier) || ![provider, model].every(x => typeof x === 'string' && x.trim())) {
      throw new TypeError('Invalid usage bucket');
    }
    count(tokens);
    // null explicitly delegates token admission to an upstream CLI. Accounting
    // still persists the estimate and any later measured usage in the same row.
    if (cap !== null) count(cap);
    const day = new Date(now).toISOString().slice(0, 10);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { used } = this.db.prepare(`SELECT COALESCE(SUM(reserved+input+output),0) AS used FROM memory_v2_usage
        WHERE day=? AND tier=? AND ((provider=? AND model=?) OR (admission_provider=? AND admission_model=?))`)
        .get(day,tier,provider,model,provider,model);
      const id = cap === null || tokens <= cap - used ? randomUUID() : null;
      if (id) this.db.prepare(`INSERT INTO memory_v2_usage(id,day,tier,provider,model,reserved,admission_provider,admission_model)
        VALUES(?,?,?,?,?,?,?,?)`).run(id,day,tier,provider,model,tokens,provider,model);
      this.db.exec('COMMIT');
      return id;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  settle(id, { input, cached = 0, output, embeddings = 0, provider = null, model = null }) {
    [input,cached,output,embeddings].forEach(count);
    if (cached > input) throw new RangeError('Cached input exceeds total input');
    if ([provider, model].some(value => value !== null && (typeof value !== 'string' || !value.trim()))) throw new TypeError('Invalid usage bucket');
    return this.db.prepare(`UPDATE memory_v2_usage SET settled=1,reserved=0,input=?,cached=?,output=?,embeddings=?,
      provider=coalesce(?,provider),model=coalesce(?,model)
      WHERE id=? AND settled=0`).run(input,cached,output,embeddings,provider,model,id).changes === 1;
  }

  embeddingAttempt(id) {
    return this.db.prepare('UPDATE memory_v2_usage SET embeddings=1 WHERE id=? AND settled=0').run(id).changes === 1;
  }

  totals(day) {
    return this.db.prepare(`SELECT tier,provider,model,SUM(reserved) AS reserved,SUM(input) AS input,
      SUM(cached) AS cached,SUM(output) AS output,SUM(embeddings) AS embeddings,COUNT(*) AS calls,
      SUM(CASE WHEN settled=0 THEN 1 ELSE 0 END) AS unsettled FROM memory_v2_usage
      WHERE day=? GROUP BY tier,provider,model ORDER BY tier,provider,model`).all(day);
  }
}
