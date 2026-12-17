// Independently versioned P2 tables in the memory database. The P1 migration and
// deletion walker do not own these tables; integration uses the work API only.
export const WORK_SCHEMA_VERSION = 1;
export const WORK_SCHEMA = `
CREATE TABLE work_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL,
  journal_name TEXT NOT NULL, journal_id TEXT NOT NULL);
CREATE TABLE work_scopes (scope_id TEXT PRIMARY KEY REFERENCES scopes(scope_id), epoch INTEGER NOT NULL DEFAULT 0,
  frozen INTEGER NOT NULL DEFAULT 0 CHECK(frozen IN (0,1)));
CREATE TABLE work_projects (project_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  owner_id TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, progress_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('active','archived','deleted')), revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL, archived_at INTEGER, source_sequence INTEGER NOT NULL DEFAULT 0);
CREATE INDEX work_projects_scope ON work_projects(scope_id,owner_id,status,updated_at);
CREATE TABLE work_project_revisions (project_id TEXT NOT NULL REFERENCES work_projects(project_id), revision INTEGER NOT NULL,
  body TEXT NOT NULL, source_id TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(project_id,revision));
CREATE TABLE work_decisions (decision_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES work_projects(project_id),
  decision_key TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL, rationale TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','superseded')), superseded_by TEXT, decided_at INTEGER NOT NULL,
  UNIQUE(project_id,decision_key,version));
CREATE UNIQUE INDEX work_decisions_current ON work_decisions(project_id,decision_key) WHERE status='active';
CREATE TABLE work_items (item_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES work_projects(project_id),
  title TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','completed','canceled')),
  task_id TEXT, due_at INTEGER, updated_at INTEGER NOT NULL);
CREATE INDEX work_items_project ON work_items(project_id,status);
CREATE TABLE work_resources (resource_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES work_projects(project_id),
  kind TEXT NOT NULL, ref TEXT NOT NULL, revision TEXT NOT NULL, summary TEXT NOT NULL);
CREATE TABLE work_tasks (task_id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  owner_id TEXT NOT NULL, caller_id TEXT NOT NULL, delivery_scope TEXT NOT NULL REFERENCES scopes(scope_id),
  title TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('direct','isolated')), payload TEXT NOT NULL,
  status TEXT NOT NULL, timezone TEXT, schedule_spec TEXT, next_run_at INTEGER, scheduler_id TEXT,
  project_id TEXT REFERENCES work_projects(project_id), revision INTEGER NOT NULL DEFAULT 1,
  source_id TEXT NOT NULL, retained INTEGER NOT NULL DEFAULT 0 CHECK(retained IN (0,1)), created_at INTEGER NOT NULL);
CREATE INDEX work_tasks_scope ON work_tasks(scope_id,caller_id,created_at);
CREATE TABLE work_runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES work_tasks(task_id),
  occurrence_key TEXT NOT NULL, status TEXT NOT NULL, lease_owner TEXT, lease_epoch INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  expected_epoch INTEGER NOT NULL, source_epoch INTEGER NOT NULL, delivery_epoch INTEGER NOT NULL,
  result TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, UNIQUE(task_id,occurrence_key));
CREATE INDEX work_runs_claim ON work_runs(status,lease_expires_at);
CREATE TABLE work_turns (run_id TEXT NOT NULL REFERENCES work_runs(run_id), turn_no INTEGER NOT NULL,
  plan TEXT NOT NULL, PRIMARY KEY(run_id,turn_no));
CREATE TABLE work_steps (step_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES work_runs(run_id),
  step_key TEXT NOT NULL, idem_key TEXT NOT NULL UNIQUE, tool TEXT NOT NULL, risk TEXT NOT NULL,
  fingerprint TEXT NOT NULL, spec TEXT NOT NULL, status TEXT NOT NULL, effect_id TEXT,
  receipt TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, UNIQUE(run_id,step_key));
CREATE TABLE work_executions (exec_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES work_steps(step_id),
  attempt_no INTEGER NOT NULL, tool TEXT NOT NULL, risk TEXT NOT NULL, status TEXT NOT NULL,
  reservation_id TEXT, error_code TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
  UNIQUE(step_id,attempt_no));
CREATE TABLE work_approvals (token_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES work_steps(step_id),
  approver_id TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL,
  expires_at INTEGER NOT NULL, consumed_at INTEGER);
CREATE TABLE work_prospectives (pm_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  disclosure_scope TEXT NOT NULL REFERENCES scopes(scope_id), owner_id TEXT NOT NULL,
  trigger_type TEXT NOT NULL CHECK(trigger_type IN ('time','topic','event','tool','state')),
  trigger_spec TEXT NOT NULL, intent TEXT NOT NULL, action_mode TEXT NOT NULL CHECK(action_mode IN ('hint','dispatch','rule')),
  action_spec TEXT NOT NULL, task_id TEXT REFERENCES work_tasks(task_id), project_id TEXT REFERENCES work_projects(project_id),
  fire_policy TEXT NOT NULL, status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER, expires_at INTEGER, last_fired_at INTEGER, revision INTEGER NOT NULL DEFAULT 1);
CREATE INDEX work_prospectives_scope ON work_prospectives(scope_id,owner_id,status,trigger_type);
CREATE TABLE work_fires (fire_id TEXT PRIMARY KEY, pm_id TEXT NOT NULL REFERENCES work_prospectives(pm_id),
  occurrence_key TEXT NOT NULL, event_id TEXT, run_id TEXT REFERENCES work_runs(run_id), status TEXT NOT NULL,
  receipt TEXT, fired_at INTEGER NOT NULL, UNIQUE(pm_id,occurrence_key));
CREATE TABLE work_states (pm_id TEXT PRIMARY KEY REFERENCES work_prospectives(pm_id), value INTEGER NOT NULL, version INTEGER NOT NULL);
CREATE TABLE work_links (child_type TEXT NOT NULL, child_id TEXT NOT NULL, parent_type TEXT NOT NULL, parent_id TEXT NOT NULL,
  scope_id TEXT NOT NULL, PRIMARY KEY(child_type,child_id,parent_type,parent_id,scope_id));
CREATE INDEX work_links_parent ON work_links(scope_id,parent_type,parent_id);
CREATE TABLE work_tombstones (scope_id TEXT NOT NULL, type TEXT NOT NULL, target_id TEXT NOT NULL,
  PRIMARY KEY(scope_id,type,target_id));
CREATE TABLE work_forget_plans (plan_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, actor_id TEXT NOT NULL,
  epoch INTEGER NOT NULL, roots TEXT NOT NULL, targets TEXT NOT NULL, status TEXT NOT NULL, linked_memory_id TEXT, linked_epoch INTEGER);
`;
