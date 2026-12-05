import { fail, id, identifier, integer, json, object, parsed, sync, text } from './work-common.js';

export class WorkProjects {
  constructor(work) { this.work = work; this.db = work.db; }
  get(ctx, projectId, { history = false } = {}) {
    this.work.assert(ctx, { inspect: true });
    const project = this.db.prepare("SELECT * FROM work_projects WHERE project_id=? AND scope_id=? AND owner_id=? AND status!='deleted'")
      .get(identifier(projectId), ctx.scopeId, ctx.actorId);
    if (!project) fail('DENIED');
    return { ...project,
      decisions: this.db.prepare(`SELECT * FROM work_decisions WHERE project_id=? ${history ? '' : "AND status='active'"} ORDER BY decision_key,version`).all(projectId),
      items: this.db.prepare('SELECT * FROM work_items WHERE project_id=? ORDER BY updated_at,item_id').all(projectId),
      // A reference is metadata, never proof that the file is still accessible.
      resources: this.db.prepare('SELECT resource_id,kind,ref,revision FROM work_resources WHERE project_id=?').all(projectId),
      ...(history ? { revisions: this.db.prepare('SELECT revision,body,updated_at FROM work_project_revisions WHERE project_id=? ORDER BY revision')
        .all(projectId).map(row => ({ ...row, body: parsed(row.body) })) } : {}) };
  }
  list(ctx, { title = '', archived = false } = {}) {
    if (!this.work.assert(ctx, { inspect: true })) return [];
    return this.db.prepare(`SELECT project_id,title,goal,status,progress_summary,revision,updated_at FROM work_projects
      WHERE scope_id=? AND owner_id=? AND status ${archived ? "IN ('active','archived')" : "='active'"} ${title ? 'AND title=?' : ''}
      ORDER BY updated_at DESC LIMIT 100`).all(ctx.scopeId, ctx.actorId, ...(title ? [text(title, 200)] : []));
  }
  find(ctx, title) {
    const candidates = this.list(ctx, { title, archived: true });
    if (candidates.length > 1) fail('AMBIGUOUS_PROJECT');
    return candidates[0] ? this.get(ctx, candidates[0].project_id) : null;
  }
  snapshot(ctx, projectId, sourceId) {
    const project = this.db.prepare('SELECT * FROM work_projects WHERE project_id=?').get(projectId);
    const body = { title: project.title, goal: project.goal, progressSummary: project.progress_summary, status: project.status,
      decisions: this.db.prepare("SELECT decision_id,decision_key,version,text,rationale FROM work_decisions WHERE project_id=? AND status='active'").all(projectId),
      items: this.db.prepare('SELECT item_id,title,status,task_id,due_at FROM work_items WHERE project_id=?').all(projectId),
      resources: this.db.prepare('SELECT resource_id,kind,ref,revision,summary FROM work_resources WHERE project_id=?').all(projectId) };
    this.db.prepare('INSERT INTO work_project_revisions VALUES(?,?,?,?,?)').run(projectId, project.revision, json(body, 200000), sourceId, this.work.now());
    this.work.link(ctx, 'project', projectId, 'event', sourceId);
  }
  create(ctx, input) {
    this.work.feature('projects');
    this.work.assert(ctx); object(input, ['sourceId', 'title', 'goal']);
    if (!this.work.store.canStore(ctx, json(input))) fail('NO_STORE');
    return this.work.tx(() => {
      const source = this.work.source(ctx, input.sourceId);
      const projectId = id();
      this.db.prepare("INSERT INTO work_projects(project_id,scope_id,owner_id,title,goal,status,updated_at,source_sequence) VALUES(?,?,?,?,?,'active',?,?)")
        .run(projectId, ctx.scopeId, ctx.actorId, text(input.title, 200), text(input.goal, 2000), this.work.now(), source.sequence);
      this.snapshot(ctx, projectId, input.sourceId);
      return this.get(ctx, projectId);
    });
  }
  mutate(ctx, { projectId, expectedRevision, sourceId }, update) {
    this.work.feature('projects');
    this.work.assert(ctx);
    return this.work.tx(() => {
      const project = this.get(ctx, projectId);
      const source = this.work.source(ctx, sourceId);
      if (project.revision !== integer(expectedRevision)) fail('CONFLICT');
      const previous = this.db.prepare('SELECT occurred_at FROM raw_events WHERE sequence=?').get(project.source_sequence);
      if (source.sequence <= project.source_sequence || source.occurred_at < (previous?.occurred_at || 0)) fail('CONFLICT');
      update(project);
      this.db.prepare('UPDATE work_projects SET revision=revision+1,updated_at=?,source_sequence=? WHERE project_id=? AND revision=?')
        .run(this.work.now(), source.sequence, projectId, expectedRevision);
      this.snapshot(ctx, projectId, sourceId);
      return this.get(ctx, projectId);
    });
  }
  revise(ctx, input) {
    object(input, ['projectId', 'expectedRevision', 'sourceId', 'title', 'goal', 'progressSummary', 'status']);
    if (!this.work.store.canStore(ctx, json(input))) fail('NO_STORE');
    return this.mutate(ctx, input, project => {
      const status = input.status || project.status;
      if (!['active', 'archived'].includes(status)) fail('INVALID_INPUT');
      this.db.prepare('UPDATE work_projects SET title=?,goal=?,progress_summary=?,status=?,archived_at=? WHERE project_id=?')
        .run(input.title === undefined ? project.title : text(input.title, 200), input.goal === undefined ? project.goal : text(input.goal, 2000),
          input.progressSummary === undefined ? project.progress_summary : text(input.progressSummary, 2000, true),
          status, status === 'archived' ? this.work.now() : null, project.project_id);
    });
  }
  decide(ctx, input) {
    object(input, ['projectId', 'expectedRevision', 'sourceId', 'key', 'text', 'rationale', 'expectedVersion']);
    if (!this.work.store.canStore(ctx, json(input))) fail('NO_STORE');
    return this.mutate(ctx, input, project => {
      const key = identifier(input.key);
      const previous = this.db.prepare("SELECT * FROM work_decisions WHERE project_id=? AND decision_key=? AND status='active'").get(project.project_id, key);
      if ((previous?.version || 0) !== integer(input.expectedVersion)) fail('CONFLICT');
      const decisionId = id();
      if (previous) this.db.prepare("UPDATE work_decisions SET status='superseded',superseded_by=? WHERE decision_id=?").run(decisionId, previous.decision_id);
      this.db.prepare("INSERT INTO work_decisions VALUES(?,?,?,?,?,?,'active',NULL,?)")
        .run(decisionId, project.project_id, key, (previous?.version || 0) + 1, text(input.text, 2000), text(input.rationale || '', 2000, true), this.work.now());
    });
  }
  item(ctx, input) {
    object(input, ['projectId', 'expectedRevision', 'sourceId', 'itemId', 'title', 'status', 'taskId', 'dueAt']);
    if (!this.work.store.canStore(ctx, json(input))) fail('NO_STORE');
    return this.mutate(ctx, input, project => {
      const before = this.db.prepare("SELECT count(*) AS n FROM work_items WHERE project_id=? AND status='pending'").get(project.project_id).n;
      const old = input.itemId ? this.db.prepare('SELECT * FROM work_items WHERE item_id=? AND project_id=?').get(identifier(input.itemId), project.project_id) : null;
      if (input.itemId && !old) fail('DENIED');
      const status = input.status || old?.status || 'pending';
      if (!['pending', 'completed', 'canceled'].includes(status)) fail('INVALID_INPUT');
      const taskId = input.taskId === undefined ? old?.task_id || null : input.taskId;
      if (taskId) {
        this.work.task(ctx, identifier(taskId));
        this.work.link(ctx, 'project', project.project_id, 'task', taskId);
      }
      const due = input.dueAt === undefined ? old?.due_at || null : input.dueAt;
      if (due !== null) integer(due);
      this.db.prepare(`INSERT INTO work_items VALUES(?,?,?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET
        title=excluded.title,status=excluded.status,task_id=excluded.task_id,due_at=excluded.due_at,updated_at=excluded.updated_at`)
        .run(old?.item_id || id(), project.project_id, text(input.title === undefined ? old?.title : input.title, 300), status, taskId, due, this.work.now());
      const after = this.db.prepare("SELECT count(*) AS n FROM work_items WHERE project_id=? AND status='pending'").get(project.project_id).n;
      this.work.triggers.projectState(ctx, project.project_id, before, after, project.revision + 1, input.sourceId);
    });
  }
  resource(ctx, input) {
    object(input, ['projectId', 'expectedRevision', 'sourceId', 'kind', 'ref', 'revision', 'summary']);
    if (!this.work.store.canStore(ctx, json(input))) fail('NO_STORE');
    return this.mutate(ctx, input, project => {
      const ref = identifier(input.ref), revision = identifier(input.revision);
      this.checkResource(ctx, ref, revision);
      this.db.prepare('INSERT INTO work_resources VALUES(?,?,?,?,?,?)')
        .run(id(), project.project_id, identifier(input.kind), ref, revision, text(input.summary || '', 1000, true));
    });
  }
  checkResource(ctx, ref, revision) {
    if (!this.work.resolveResource) fail('RESOURCE_ADAPTER_UNAVAILABLE');
    const current = sync(this.work.resolveResource({ context: ctx, ref, revision }));
    if (!current || current.verified !== true || current.ref !== ref || current.revision !== revision
      || current.ownerId !== ctx.actorId) fail('RESOURCE_CHANGED');
    this.work.owner(ctx, current.ownerId, ref);
    this.work.permission(ctx, { ownerId: current.ownerId, destination: ctx.scopeId, resource: ref, action: 'resource.read', risk: 'L0', args: { revision } });
    return current;
  }
  loadResources(ctx, projectId) {
    const project = this.get(ctx, projectId);
    return project.resources.map(resource => ({ ...resource, verified: this.checkResource(ctx, resource.ref, resource.revision).verified }));
  }
}
