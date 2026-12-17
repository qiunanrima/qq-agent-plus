import { randomUUID } from 'node:crypto';
import { memoryError } from './error.js';
import { redactText } from '../core/redact.js';
import { redactSecretFields } from '../core/secret-keys.js';

// Keep the work-common.json validation policy without importing its store-bound
// helpers: source recovery must remain independent of store initialization.
function retainedPayloadJson(value, max = 8000) {
  const encoded = JSON.stringify(value, (_key, item) => {
    if (typeof item === 'string') {
      if (item.length > max || /[\u0000-\u0008]/u.test(item)) throw memoryError('INVALID_INPUT');
      if (/\b(?:Bearer\s+\S+|sk-[a-z0-9_-]{12,}|(?:api[_ -]?key|password|access[_ -]?token|authorization)\s*[:=]\s*\S+)/iu.test(item)) throw memoryError('SENSITIVE_CONTENT');
      if (redactText(item, item.length) !== item.trim()) throw memoryError('SENSITIVE_CONTENT');
    }
    return item;
  });
  if (typeof encoded !== 'string' || encoded.length > max) throw memoryError('INVALID_INPUT');
  if (JSON.stringify(redactSecretFields(value)) !== encoded) throw memoryError('SENSITIVE_CONTENT');
  return encoded;
}

// The work owner exposes deletion-only operations to the source recovery walker.
// No runtime, scheduler, journal or schema is created merely to replay a source.
export function workDeletionClosure(db, scopeId, roots) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_links'").get()) return [];
  const found = new Map(), pending = [...roots];
  while (pending.length) {
    const target = pending.pop(), key = JSON.stringify([target.type, target.id]);
    if (found.has(key)) continue;
    found.set(key, target);
    for (const edge of db.prepare('SELECT child_type,child_id FROM work_links WHERE scope_id=? AND parent_type=? AND parent_id=?').all(scopeId, target.type, target.id)) {
      pending.push({ type: edge.child_type, id: edge.child_id });
    }
  }
  return [...found.values()];
}

export function replayWorkDeletion(db, scopeId, roots) {
  const targets = workDeletionClosure(db, scopeId, roots.filter(root => ['event', 'memory', 'project', 'task', 'prospective'].includes(root.type)));
  if (targets.length) eraseWorkTargets({ db }, scopeId, targets, 'replay');
}

// Shared with ordinary work deletion. Unknown external writes retain only their
// reconciliation state; replay never invokes a scheduler or retries an action.
export function eraseWorkTargets(work, scopeId, targets, action, retained = new Map()) {
  const { db } = work, uncertain = [];
  for (const target of targets) {
    db.prepare('INSERT OR IGNORE INTO work_tombstones VALUES(?,?,?)').run(scopeId, target.type, target.id);
    if (target.type === 'task') {
      const task = db.prepare('SELECT * FROM work_tasks WHERE task_id=? AND scope_id=?').get(target.id, scopeId);
      if (!task) continue;
      if (action === 'replay' && task.retained === 1) continue;
      db.prepare('DELETE FROM work_turns WHERE run_id IN (SELECT run_id FROM work_runs WHERE task_id=?)').run(task.task_id);
      for (const step of db.prepare('SELECT s.* FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?').all(task.task_id)) {
        if (['dispatching_external', 'needs_reconcile'].includes(step.status)) uncertain.push(step.step_id);
        db.prepare("UPDATE work_steps SET spec='{}',receipt=NULL,status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile' ELSE 'canceled' END WHERE step_id=?").run(step.step_id);
        db.prepare("UPDATE work_approvals SET status='revoked' WHERE step_id=?").run(step.step_id);
      }
      const minimal = retained.get(task.task_id);
      if (action === 'keep_minimal' && minimal) {
        const payload = { objective: 'Retained reminder', allowedTools: [], steps: [{ key: `retained:${randomUUID()}`, tool: 'work.notify', args: minimal }] };
        db.prepare("UPDATE work_tasks SET title='Retained reminder',payload=?,mode='direct',source_id='',retained=1,project_id=NULL,status='paused_by_forget',revision=revision+1 WHERE task_id=?")
          .run(retainedPayloadJson(payload), task.task_id);
        db.prepare('UPDATE work_prospectives SET task_id=NULL WHERE task_id=?').run(task.task_id);
        db.prepare('DELETE FROM work_executions WHERE step_id IN (SELECT s.step_id FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?)').run(task.task_id);
        db.prepare('DELETE FROM work_approvals WHERE step_id IN (SELECT s.step_id FROM work_steps s JOIN work_runs r USING(run_id) WHERE r.task_id=?)').run(task.task_id);
        db.prepare('DELETE FROM work_steps WHERE run_id IN (SELECT run_id FROM work_runs WHERE task_id=?)').run(task.task_id);
      } else {
        if (task.scheduler_id) work.scheduler?.cancel({ id: task.scheduler_id, chatKey: work.chatKey(task.delivery_scope), scrub: true });
        db.prepare("UPDATE work_tasks SET title='',payload='{}',source_id='',project_id=NULL,status='canceled',revision=revision+1 WHERE task_id=? AND (title!='' OR payload!='{}' OR source_id!='' OR project_id IS NOT NULL OR status!='canceled')").run(task.task_id);
        db.prepare("UPDATE work_runs SET result='{}',status=CASE WHEN status IN ('dispatching_external','needs_reconcile') THEN 'needs_reconcile' ELSE 'canceled' END,lease_epoch=lease_epoch+1 WHERE task_id=? AND (result!='{}' OR status NOT IN ('canceled','needs_reconcile'))").run(task.task_id);
      }
    } else if (target.type === 'project') {
      if (!db.prepare('SELECT 1 FROM work_projects WHERE project_id=? AND scope_id=?').get(target.id, scopeId)) continue;
      db.prepare('DELETE FROM work_project_revisions WHERE project_id=?').run(target.id);
      db.prepare('DELETE FROM work_decisions WHERE project_id=?').run(target.id);
      db.prepare('DELETE FROM work_items WHERE project_id=?').run(target.id);
      db.prepare('DELETE FROM work_resources WHERE project_id=?').run(target.id);
      db.prepare("UPDATE work_projects SET title='',goal='',progress_summary='',status='deleted',revision=revision+1 WHERE project_id=? AND scope_id=? AND (title!='' OR goal!='' OR progress_summary!='' OR status!='deleted')").run(target.id, scopeId);
    } else if (target.type === 'prospective') {
      if (!db.prepare('SELECT 1 FROM work_prospectives WHERE pm_id=? AND scope_id=?').get(target.id, scopeId)) continue;
      db.prepare("UPDATE work_prospectives SET intent='',trigger_spec='{}',action_spec='{}',status='canceled',revision=revision+1 WHERE pm_id=? AND scope_id=? AND (intent!='' OR trigger_spec!='{}' OR action_spec!='{}' OR status!='canceled')").run(target.id, scopeId);
      db.prepare("UPDATE work_fires SET status=CASE WHEN status='needs_reconcile' THEN status ELSE 'canceled' END,receipt=NULL WHERE pm_id=?").run(target.id);
    }
  }
  for (const target of targets) db.prepare('DELETE FROM work_links WHERE scope_id=? AND ((child_type=? AND child_id=?) OR (parent_type=? AND parent_id=?))')
    .run(scopeId, target.type, target.id, target.type, target.id);
  return uncertain;
}
