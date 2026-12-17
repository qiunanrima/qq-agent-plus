// A separate database; deliberately DELETE journal mode until deployment backup
// tooling has an explicit contract for this module. Never imports legacy memory.
export const SCHEMA_VERSION = 3;
const REMINDER_LINKS = `CREATE TABLE reminder_links (
  link_id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES raw_events(event_id) ON DELETE CASCADE,
  scheduler_id TEXT, expected_epoch INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','scheduled','paused_by_forget','canceled','completed','expired','failed','needs_reconcile')),
  payload TEXT NOT NULL
);`;
const INGRESS_RECEIPTS = `CREATE TABLE IF NOT EXISTS ingress_receipts (
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  event_key TEXT NOT NULL, PRIMARY KEY(scope_id,actor_id,event_key));`;
export const MIGRATE_V2 = `ALTER TABLE reminder_links RENAME TO reminder_links_v1;
  ${REMINDER_LINKS}
  INSERT INTO reminder_links SELECT * FROM reminder_links_v1;
  DROP TABLE reminder_links_v1;
  ${INGRESS_RECEIPTS}`;
export const MIGRATE_V3 = `CREATE TABLE IF NOT EXISTS forget_plans (
  scope_id TEXT PRIMARY KEY REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  memory_id TEXT NOT NULL, epoch INTEGER NOT NULL
);`;
export const SCHEMA = `
CREATE TABLE scopes (
  scope_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('private','group')),
  peer_id TEXT NOT NULL, cache_epoch INTEGER NOT NULL DEFAULT 0 CHECK(cache_epoch>=0),
  frozen INTEGER NOT NULL DEFAULT 0 CHECK(frozen IN (0,1)), invalidated_at INTEGER,
  UNIQUE(bot_id,kind,peer_id)
);
CREATE TABLE raw_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), platform_id TEXT NOT NULL,
  actor_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('user','tool','fiction','setting','assistant')),
  content TEXT NOT NULL, occurred_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL,
  UNIQUE(scope_id,platform_id)
);
CREATE INDEX raw_events_scope ON raw_events(scope_id,occurred_at);
CREATE TABLE memories (
  memory_id TEXT PRIMARY KEY, family_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
  kind TEXT NOT NULL, epistemic_type TEXT NOT NULL, subject_id TEXT NOT NULL,
  source_scope TEXT NOT NULL REFERENCES scopes(scope_id), disclosure_scope TEXT NOT NULL REFERENCES scopes(scope_id),
  fact_key TEXT NOT NULL, condition_key TEXT NOT NULL DEFAULT '', cluster_id TEXT,
  content TEXT NOT NULL, normalized_content TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','superseded','revoked','dormant')),
  valid_from INTEGER NOT NULL, valid_until INTEGER, superseded_by TEXT REFERENCES memories(memory_id) DEFERRABLE INITIALLY DEFERRED,
  source_sequence INTEGER NOT NULL, confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
  stability_days REAL NOT NULL CHECK(stability_days>0), reinforced_at INTEGER,
  mention_policy TEXT NOT NULL CHECK(mention_policy IN ('allow','no_proactive','no_disclosure')),
  cooldown_until INTEGER, decay_policy TEXT NOT NULL CHECK(decay_policy IN ('natural','none')),
  mutate_policy TEXT NOT NULL CHECK(mutate_policy IN ('revise','locked')),
  UNIQUE(family_id,revision)
);
CREATE UNIQUE INDEX memories_current ON memories(source_scope,subject_id,fact_key,condition_key)
  WHERE status='active' AND fact_key!='';
CREATE INDEX memories_scope ON memories(disclosure_scope,status,kind);
CREATE INDEX memories_cluster ON memories(disclosure_scope,cluster_id);
CREATE TABLE retention_pins (
  pin_id TEXT PRIMARY KEY, target_type TEXT NOT NULL CHECK(target_type='memory'),
  target_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), owner_id TEXT NOT NULL,
  trigger_spec TEXT NOT NULL, previous_decay TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(target_type,target_id,scope_id,owner_id)
);
CREATE TABLE memory_lineage (
  child_type TEXT NOT NULL, child_id TEXT NOT NULL, parent_type TEXT NOT NULL, parent_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'evidence',
  PRIMARY KEY(child_type,child_id,parent_type,parent_id,relation)
);
CREATE INDEX lineage_parent ON memory_lineage(parent_type,parent_id);
CREATE TABLE tombstones (
  target_type TEXT NOT NULL, target_id TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  epoch INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(scope_id,target_type,target_id)
);
CREATE TABLE memory_policy_rules (
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  rule_type TEXT NOT NULL CHECK(rule_type='no_store'), selector TEXT NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY(scope_id,actor_id,rule_type,selector)
);
CREATE TABLE async_jobs (
  job_id TEXT PRIMARY KEY, batch_key TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  source_ids TEXT NOT NULL, expected_epoch INTEGER NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','leased','completed','canceled','review')),
  lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, retries INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE compiled_snapshots (
  snapshot_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  epoch INTEGER NOT NULL, compiled_text TEXT NOT NULL, dirty INTEGER NOT NULL DEFAULT 0 CHECK(dirty IN (0,1))
);
CREATE TABLE reinforcements (
  memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES raw_events(event_id) ON DELETE CASCADE,
  PRIMARY KEY(memory_id,event_id)
);
CREATE TABLE topic_slots (
  slot_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(scope_id), actor_id TEXT NOT NULL,
  label TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','suspended','available','closing')),
  explicit_pause INTEGER NOT NULL DEFAULT 0 CHECK(explicit_pause IN (0,1)),
  recent_ids TEXT NOT NULL, last_active_at INTEGER NOT NULL
);
CREATE INDEX topics_scope ON topic_slots(scope_id,status,last_active_at);
${REMINDER_LINKS}
${INGRESS_RECEIPTS}
${MIGRATE_V3}
`;
