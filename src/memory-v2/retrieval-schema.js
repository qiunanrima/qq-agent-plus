// Independently versioned, disposable search views. Authority stays in memories,
// raw_events, lineage, scopes and the separately retained deletion journal.
export const RETRIEVAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_retrieval_schema (version INTEGER PRIMARY KEY CHECK(version=1));
INSERT OR IGNORE INTO memory_retrieval_schema VALUES(1);
CREATE TABLE IF NOT EXISTS memory_search_documents (
  search_id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL UNIQUE REFERENCES memories(memory_id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), fingerprint TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS memory_search_scope ON memory_search_documents(scope_id,search_id);
CREATE TABLE IF NOT EXISTS memory_fts_partitions (
  scope_id TEXT PRIMARY KEY REFERENCES scopes(scope_id), table_name TEXT NOT NULL UNIQUE,
  tokenizer_version TEXT NOT NULL
);
INSERT OR IGNORE INTO memory_search_documents(memory_id,scope_id) SELECT memory_id,disclosure_scope FROM memories;
CREATE TRIGGER IF NOT EXISTS memory_search_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memory_search_documents(memory_id,scope_id) VALUES(new.memory_id,new.disclosure_scope);
END;
CREATE TABLE IF NOT EXISTS memory_aliases (
  memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE CASCADE,
  alias_type TEXT NOT NULL CHECK(alias_type IN ('name','nickname','acronym','phrase')),
  alias_value TEXT NOT NULL CHECK(length(alias_value) BETWEEN 1 AND 100),
  source_id TEXT NOT NULL REFERENCES raw_events(event_id) ON DELETE CASCADE,
  PRIMARY KEY(memory_id,alias_type,alias_value)
);
CREATE INDEX IF NOT EXISTS memory_alias_lookup ON memory_aliases(alias_value,memory_id);
CREATE TABLE IF NOT EXISTS memory_tags (
  memory_id TEXT NOT NULL REFERENCES memories(memory_id) ON DELETE CASCADE,
  tag_type TEXT NOT NULL CHECK(tag_type IN ('topic','person','keyword','project')),
  tag_value TEXT NOT NULL CHECK(length(tag_value) BETWEEN 1 AND 100),
  weight REAL NOT NULL CHECK(weight BETWEEN 0 AND 1),
  source_id TEXT NOT NULL REFERENCES raw_events(event_id) ON DELETE CASCADE,
  PRIMARY KEY(memory_id,tag_type,tag_value)
);
CREATE INDEX IF NOT EXISTS memory_tag_lookup ON memory_tags(tag_type,tag_value,memory_id);
CREATE TABLE IF NOT EXISTS memory_vectors (
  search_id INTEGER NOT NULL REFERENCES memory_search_documents(search_id) ON DELETE CASCADE,
  partition_id TEXT NOT NULL REFERENCES scopes(scope_id), model_version TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK(dimensions BETWEEN 1 AND 4096),
  fingerprint TEXT NOT NULL, source_epoch INTEGER NOT NULL CHECK(source_epoch>=0), embedding TEXT NOT NULL,
  PRIMARY KEY(search_id,model_version,dimensions)
);
CREATE INDEX IF NOT EXISTS memory_vector_partition ON memory_vectors(partition_id,model_version,dimensions,search_id);
CREATE TRIGGER IF NOT EXISTS memory_search_source_delete AFTER DELETE ON raw_events BEGIN
  DELETE FROM memory_aliases WHERE memory_id IN (SELECT memory_id FROM memories WHERE source_sequence=old.sequence
    UNION SELECT child_id FROM memory_lineage WHERE child_type='memory' AND parent_type='event' AND parent_id=old.event_id);
  DELETE FROM memory_tags WHERE memory_id IN (SELECT memory_id FROM memories WHERE source_sequence=old.sequence
    UNION SELECT child_id FROM memory_lineage WHERE child_type='memory' AND parent_type='event' AND parent_id=old.event_id);
  DELETE FROM memory_search_documents WHERE memory_id IN (SELECT memory_id FROM memories WHERE source_sequence=old.sequence
    UNION SELECT child_id FROM memory_lineage WHERE child_type='memory' AND parent_type='event' AND parent_id=old.event_id);
END;
CREATE TRIGGER IF NOT EXISTS memory_search_change AFTER UPDATE OF content,normalized_content,revision,source_sequence,source_scope,disclosure_scope ON memories BEGIN
  UPDATE memory_search_documents SET fingerprint='' WHERE memory_id=new.memory_id;
  DELETE FROM memory_vectors WHERE search_id IN (SELECT search_id FROM memory_search_documents WHERE memory_id=new.memory_id);
  UPDATE memory_rebuilds SET cursor=0,status='pending',lease_epoch=lease_epoch+1,lease_until=0,attempts=0,next_attempt_at=0
    WHERE scope_id=new.disclosure_scope;
END;
CREATE TABLE IF NOT EXISTS memory_rebuilds (
  scope_id TEXT NOT NULL REFERENCES scopes(scope_id), channel TEXT NOT NULL CHECK(channel IN ('fts','vector')),
  model_version TEXT NOT NULL, dimensions INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  cursor INTEGER NOT NULL DEFAULT 0, through_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','leased','completed','review')),
  lease_epoch INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_served INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT '', PRIMARY KEY(scope_id,channel,model_version,dimensions,actor_id)
);`;
