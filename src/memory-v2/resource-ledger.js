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
      embeddings INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS memory_v2_usage_day ON memory_v2_usage(day,tier,provider,model)`);
  }

  reserve({ tier, provider, model, tokens, cap, now = Date.now() }) {
    if (!usageTiers.includes(tier) || ![provider, model].every(x => typeof x === 'string' && x.trim())) {
      throw new TypeError('Invalid usage bucket');
    }
    count(tokens);
    count(cap);
    const day = new Date(now).toISOString().slice(0, 10);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { used } = this.db.prepare(`SELECT COALESCE(SUM(reserved+input+output),0) AS used FROM memory_v2_usage
        WHERE day=? AND tier=? AND provider=? AND model=?`).get(day,tier,provider,model);
      const id = tokens <= cap - used ? randomUUID() : null;
      if (id) this.db.prepare('INSERT INTO memory_v2_usage(id,day,tier,provider,model,reserved) VALUES(?,?,?,?,?,?)')
        .run(id,day,tier,provider,model,tokens);
      this.db.exec('COMMIT');
      return id;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  settle(id, { input, cached = 0, output, embeddings = 0 }) {
    [input,cached,output,embeddings].forEach(count);
    if (cached > input) throw new RangeError('Cached input exceeds total input');
    return this.db.prepare(`UPDATE memory_v2_usage SET settled=1,reserved=0,input=?,cached=?,output=?,embeddings=?
      WHERE id=? AND settled=0`).run(input,cached,output,embeddings,id).changes === 1;
  }

  totals(day) {
    return this.db.prepare(`SELECT tier,provider,model,SUM(reserved) AS reserved,SUM(input) AS input,
      SUM(cached) AS cached,SUM(output) AS output,SUM(embeddings) AS embeddings FROM memory_v2_usage
      WHERE day=? GROUP BY tier,provider,model ORDER BY tier,provider,model`).all(day);
  }
}
