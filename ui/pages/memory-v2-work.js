import { api } from '../core/api.js';
import { esc } from '../core/dom.js';
import { state } from '../core/state.js';
import { askForConfirmation } from '../core/dom-util.js';

const workLabels = { pending: '等待运行', running: '运行中', waiting_user: '等待单次批准',
  dispatching_external: '外发中', needs_reconcile: '外发未知，停止重试', completed: '已完成',
  canceled: '已取消', failed: '已停止/失败', expired: '已过期', paused_by_forget: '删除冻结',
  active: '有效', paused: '已暂停' };
const workSwitches = { enabled: '启用工作模块', projectsEnabled: '项目', triggersEnabled: '前瞻', executorEnabled: '隔离执行器' };
const workTiers = { direct: '直达工具', executor: '隔离执行器' };
const memoryUsageTiers = { chat: '主聊天', recall: '主动回忆', ...workTiers, extract: '异步抽取', consolidate: '离线巩固' };
const retrievalSwitches = { automaticEnabled: '自动联想', ftsEnabled: '全文检索（FTS）', vectorsEnabled: '向量检索' };
const workActions = ['project.create', 'project.revise', 'project.decide', 'project.item', 'project.resource',
  'prospective.create', 'task.dispatch'];
const workText = value => esc(value == null ? '' : String(value));
const workStatus = value => workText(workLabels[value] || value);
const workJson = value => `<pre>${esc(JSON.stringify(value, null, 2))}</pre>`;
const workButton = (action, label, attrs = '', disabled = false) =>
  `<button type="button" class="btn btn-small" data-work-action="${action}" ${attrs} ${disabled ? 'disabled' : ''}>${label}</button>`;

// State belongs to this mounted panel. No module-level mutable state or shared
// globals: replacing the page or loading another selector invalidates all work.
function bindMemoryV2WorkPanel(panel, { identity, visible, refresh }) {
  panel.innerHTML = `<h3>项目、前瞻与工作任务</h3>
    <p>停用保留数据，仍可检查、取消与对账。取消不能撤回已发生的外发；未知结果绝不自动重试。</p>
    <form data-work-config class="memory-v2-controls" data-independent-save>
      ${Object.entries(workSwitches).map(([key, label]) => `<label><input name="${key}" type="checkbox">${label}</label>`).join('')}
      <label>单次运行上限（毫秒）<input name="maxRunMs" type="number" min="1000" max="600000" step="1" required></label>
      <button class="btn btn-small" type="submit">保存工作设置</button></form>
    <p data-work-status role="status">正在读取工作状态</p>
    <form data-work-budget class="memory-v2-controls" data-independent-save>
      ${Object.entries(workTiers).map(([tier, label]) => `<label>${label}每日 Token 上限（每供应商/模型）<input name="${tier}" type="number" min="0" max="9007199254740991" step="1" required></label>`).join('')}
      <button class="btn btn-small" type="submit">保存工作预算</button></form>
    <div data-work-usage class="memory-v2-record"></div>
    <h4>检索运行开关</h4><p>自动联想、FTS 默认开启，向量默认关闭；父记忆模块默认关闭。向量还需宿主 embedding 适配器，勾选不代表能力已接入。</p>
    <form data-work-retrieval class="memory-v2-controls" data-independent-save>
      ${Object.entries(retrievalSwitches).map(([key, label]) => `<label><input name="${key}" type="checkbox">${label}</label>`).join('')}
      <button class="btn btn-small" type="submit">保存检索开关</button></form>
    <p data-work-retrieval-status role="status"></p><p data-work-feedback role="status"></p>
    <div class="memory-v2-controls"><button class="btn btn-small" type="button" data-work-refresh>刷新工作记录</button></div>
    <p>单次批准：先申请，再在另一控制台窗口「设置 → Antigravity CLI → 工具审批」核对最终参数并决定（默认 60 秒）。批准后调度器可能恢复执行，也可显式运行实例；申请本身不授权外发。</p>
    <div data-work-records></div>
    <form data-work-result-read class="memory-v2-controls" data-independent-save>
      <label>投递结果实例 ID<input name="runId" maxlength="160" required aria-label="投递结果实例 ID"></label>
      <button class="btn btn-small" type="submit">读取当前投递范围结果</button></form>
    <p>私聊交付的结果正文只能在对应私聊范围读取。可复制来源任务的实例 ID，切换到投递会话与用户后查询；不会放宽原有权限。</p>
    <details><summary>高级委托与项目编辑</summary><p>必须使用当前范围中真实委托的 sourceId。修改项目需 expectedRevision；正式决策另需 expectedVersion。后端核验权限、来源与版本。</p>
      <form data-work-operation data-independent-save><label>操作 <select name="action">${workActions.map(action => `<option value="${action}">${action}</option>`).join('')}</select></label>
        <label>受限操作参数 JSON<textarea name="input" rows="7" cols="28" maxlength="16000" required aria-label="工作操作参数">{}</textarea></label>
        <button class="btn btn-small" type="submit">核对并提交工作操作</button></form></details>
    <pre data-work-result></pre>`;
  const configForm = panel.querySelector('[data-work-config]');
  const budgetForm = panel.querySelector('[data-work-budget]');
  const retrievalForm = panel.querySelector('[data-work-retrieval]');
  const operationForm = panel.querySelector('[data-work-operation]');
  const resultForm = panel.querySelector('[data-work-result-read]');
  const records = panel.querySelector('[data-work-records]');
  const feedback = panel.querySelector('[data-work-feedback]');
  const result = panel.querySelector('[data-work-result]');
  let data = {}, version = 0, runtime = {}, configBase = null, budgetBase = null, retrievalBase = null, loadedIdentity = '';
  const capture = () => {
    const selected = { ...identity() }, ticket = version;
    return { selected, valid: () => visible() && ticket === version && JSON.stringify(selected) === JSON.stringify(identity()),
      post: (route, body = {}) => api(`/api/memory-v2/work/${route}`, { method: 'POST', body: JSON.stringify({ ...selected, ...body }) }) };
  };
  const operate = (request, action, input) => request.post('operate', { action, input, confirm: true });
  function status(statusData) {
    runtime = statusData.work || {};
    configBase = Object.fromEntries(Object.keys(workSwitches).map(key => [key,
      runtime[key] ?? state.config?.memoryV2?.work?.[key] ?? key !== 'enabled']));
    configBase.maxRunMs = runtime.maxRunMs ?? state.config?.memoryV2?.work?.maxRunMs ?? 120000;
    for (const key of Object.keys(workSwitches)) configForm.elements[key].checked = configBase[key];
    configForm.elements.maxRunMs.value = configBase.maxRunMs;
    panel.querySelector('[data-work-status]').textContent = `${runtime.active ? '工作运行中' : '工作已停用或受父模块限制'} · schema ${runtime.schemaVersion ?? '未初始化'} · 等待 ${runtime.pending ?? 0} · 待核对 ${runtime.needsReconcile ?? 0}`;
    const resources = statusData.resources;
    budgetBase = {};
    const cliQuota = resources?.textBudgetAuthority?.antigravityCli === 'upstream'
      ? '<p>AGY / Codex CLI 的 Token 额度由各自上游控制，本地预留仅供记录，不拦截 CLI 调用。以下本地上限用于 API 文本与向量调用；超时、并发及工具权限限制仍生效。</p>' : '';
    panel.querySelector('[data-work-usage]').innerHTML = `<h4>全局六类用量（只读统计）</h4><p>UTC ${workText(resources?.day || '日期未知')}。缓存输入包含在总输入中；未知用量保留预留，不视为零。上方仅编辑工作模块的两类预算。</p>${cliQuota}`
      + Object.entries(memoryUsageTiers).map(([tier, label]) => {
        const workload = resources?.workloads?.find(item => item.tier === tier);
        const cap = workload?.capPerProviderModel;
        if (Object.hasOwn(workTiers, tier)) { budgetBase[tier] = cap; budgetForm.elements[tier].value = cap ?? ''; }
        return `<section data-work-tier="${tier}"><h4>${label}</h4><p>本地每日上限（每供应商/模型）：${workText(cap ?? '未知')}</p>${workload ? (workload.buckets || []).map(bucket => `<p>${workText(bucket.provider)} / ${workText(bucket.model)} · 输入 ${workText(bucket.input)}（缓存 ${workText(bucket.cached)}） · 输出 ${workText(bucket.output)} · 向量调用 ${workText(bucket.embeddings)} · 预留 ${workText(bucket.reserved)} · 未结算 ${workText(bucket.unsettled)} · 调用 ${workText(bucket.calls)}</p>`).join('') || '<p>今日暂无用量</p>' : '<p>用量状态不可用，请刷新；不可用不等于零用量。</p>'}</section>`;
      }).join('');
    retrievalBase = Object.fromEntries(Object.keys(retrievalSwitches).map(key => [key, state.config?.memoryV2?.retrieval?.[key] ?? key !== 'vectorsEnabled']));
    for (const key of Object.keys(retrievalSwitches)) retrievalForm.elements[key].checked = retrievalBase[key];
    panel.querySelector('[data-work-retrieval-status]').textContent = `父记忆模块${statusData.enabled ? '已启用' : '已停用'} · FTS ${statusData.retrieval?.fts ? '可用' : '未启用或不可用'} · 向量 ${statusData.retrieval?.vectors ? '能力已接入' : '未启用或无宿主适配器'}${statusData.retrieval?.errorCode ? ` · ${statusData.retrieval.errorCode}` : ''}`;
  }
  function render() {
    const steps = data.steps || [], runs = data.runs || [];
    records.innerHTML = `<h4>当前范围任务</h4>${(data.tasks || []).map(task => `<article class="memory-v2-record" data-work-task="${workText(task.task_id)}">
      <strong>${workText(task.title || task.task_id)}</strong><p>${workText(task.task_id)} · ${workStatus(task.status)} · ${workText(task.mode)} · 修订 ${workText(task.revision)}</p>
      <p>结果投递范围：${workText(task.delivery_scope)}</p>
      ${workButton('cancel', '取消任务', '', ['canceled', 'completed', 'expired'].includes(task.status))}
      ${runs.filter(run => run.task_id === task.task_id).map(run => `<div data-work-run="${workText(run.run_id)}"><p>实例 ${workText(run.run_id)} · ${workStatus(run.status)} · 尝试 ${workText(run.attempt_count)}</p>
        <div class="memory-v2-controls">${workButton('run', '运行此实例', '', !runtime.active || !['pending', 'running', 'waiting_user'].includes(run.status))}
          ${workButton('result', '查看核验结果')}</div>
        ${steps.filter(step => step.run_id === run.run_id).map(step => `<div data-work-step="${workText(step.step_id)}"><p>步骤 ${workText(step.step_key)} · ${workText(step.tool)} · ${workText(step.risk)} · ${workStatus(step.status)}</p>
          ${step.status === 'needs_reconcile' ? `<p>逐项核验。没有回执不能证明未发送；对账不会在本页面自动重跑。</p>
            <label>核实回执 ID<input data-work-receipt maxlength="160" aria-label="核实回执 ID"></label>
            <label>核实说明<input data-work-receipt-summary maxlength="400" aria-label="核实说明"></label>
            <label><input type="checkbox" data-work-verified>已由管理员核实外部结果及回执（测试仅填合成回执）</label>
            <div class="memory-v2-controls">${workButton('sent', '确认已发送')}${workButton('not_sent', '确认未发送，L2 必须重新批准')}${workButton('unknown', '仍未知，保持停止')}</div>` : ''}</div>`).join('')}
        ${(data.approvals || []).filter(step => step.run_id === run.run_id).map(step => `<div data-work-approval="${workText(step.step_id)}"><p>待批准步骤 ${workText(step.step_key)} · 指纹 ${workText(step.fingerprint)}</p>
          <details><summary>查看最终动作、接收范围与资源版本</summary>${workJson(step.spec)}</details>${workButton('approve', '申请单次批准', '', !runtime.active)}</div>`).join('')}
        </div>`).join('')}</article>`).join('') || '<p>暂无任务。停用不删除已有记录。</p>'}
      <h4>项目与当前决策</h4>${(data.projects || []).map(project => `<article class="memory-v2-record" data-work-project="${workText(project.project_id)}"><strong>${workText(project.title)}</strong>
        <p>${workText(project.project_id)} · ${workStatus(project.status)} · 修订 ${workText(project.revision)}</p><p>目标：${workText(project.goal)}</p><p>进度：${workText(project.progress_summary)}</p>
        ${workButton('project', '查看当前决策与待办')}<div data-work-project-detail></div></article>`).join('') || '<p>暂无活跃项目</p>'}
      <h4>前瞻</h4>${(data.prospectives || []).map(pm => `<article class="memory-v2-record" data-work-prospective="${workText(pm.pm_id)}"><strong>${workText(pm.intent)}</strong>
        <p>${workText(pm.pm_id)} · ${workText(pm.trigger_type)} → ${workText(pm.action_mode)} · ${workStatus(pm.status)} · 修订 ${workText(pm.revision)}</p>
        <details><summary>触发条件</summary>${workJson(pm.triggerSpec)}</details>
        <div class="memory-v2-controls">${workButton('pause', '暂停前瞻', '', pm.status !== 'active')}${workButton('resume', '恢复前瞻', '', !runtime.active || pm.status !== 'paused')}</div></article>`).join('') || '<p>暂无前瞻</p>'}`;
  }
  async function load() {
    ++version;
    const request = capture(); data = {}; result.textContent = ''; feedback.textContent = '';
    const selectedIdentity = JSON.stringify(request.selected);
    if (loadedIdentity !== selectedIdentity) { operationForm.elements.input.value = '{}'; resultForm.elements.runId.value = ''; loadedIdentity = selectedIdentity; }
    records.textContent = '正在读取工作记录';
    if (!request.selected.scopeId || !request.selected.actorId) { records.textContent = '选择会话与用户后查看工作记录'; return; }
    try {
      const [response, latestStatus] = await Promise.all([request.post('records'), api('/api/memory-v2/status')]);
      if (!request.valid()) return;
      status(latestStatus); data = response.work || {}; render();
    } catch (error) { if (request.valid()) records.textContent = `工作读取失败：${error.message}`; }
  }
  // Config submissions only persist fields actually changed in this feature.
  async function save(form, budget, retrieval = false) {
    const request = capture(), base = retrieval ? retrievalBase : budget ? budgetBase : configBase;
    if (!base) return;
    if (budget && Object.values(base).some(value => !Number.isSafeInteger(value))) {
      feedback.textContent = '预算状态不可用，请刷新后再保存。'; return;
    }
    const patch = {};
    for (const key of Object.keys(base)) {
      const value = !budget && key !== 'maxRunMs' ? form.elements[key].checked : Number(form.elements[key].value);
      if (value !== base[key]) patch[key] = value;
    }
    if (!Object.keys(patch).length) { feedback.textContent = '设置没有变化'; return; }
    if (!await askForConfirmation(retrieval ? '保存检索运行开关？仅修改 retrieval 字段；自动联想可能使用回忆预算，向量还需宿主适配器。父记忆开关保持当前状态。'
      : budget ? '保存工作预算？按 UTC 日、供应商和模型分别计费；未知用量继续保留预留。'
      : '保存工作开关与运行上限？启用后可能消费现有任务；停用保留数据与未知外发。') || !request.valid()) return;
    const button = form.querySelector('button[type="submit"]'); button.disabled = true;
    try {
      const response = await api('/api/config', { method: 'POST', body: JSON.stringify({ memoryV2: retrieval ? { retrieval: patch } : budget ? { maintenance: { dailyCaps: patch } } : { work: patch } }) });
      if (!request.valid()) return;
      state.config = response.config || state.config;
      await refresh();
    } catch (error) { if (request.valid()) feedback.textContent = `设置未确认保存：${error.message}。请刷新核对，不会自动重试。`; }
    finally { button.disabled = false; }
  }
  configForm.addEventListener('submit', event => { event.preventDefault(); void save(configForm, false); });
  budgetForm.addEventListener('submit', event => { event.preventDefault(); void save(budgetForm, true); });
  retrievalForm.addEventListener('submit', event => { event.preventDefault(); void save(retrievalForm, false, true); });
  panel.querySelector('[data-work-refresh]').addEventListener('click', refresh);
  resultForm.addEventListener('submit', async event => {
    event.preventDefault(); const request = capture(), runId = resultForm.elements.runId.value.trim();
    if (!runId || !request.selected.scopeId || !request.selected.actorId) return;
    const button = resultForm.querySelector('button'); button.disabled = true;
    try {
      const response = await operate(request, 'task.result', { runId });
      if (request.valid()) result.textContent = JSON.stringify(response.result, null, 2);
    } catch (error) { if (request.valid()) feedback.textContent = `结果读取失败：${error.message}。请选择原投递会话与用户；后端仍核验权限与版本。`; }
    finally { button.disabled = false; }
  });
  operationForm.addEventListener('submit', async event => {
    event.preventDefault(); const request = capture(), action = operationForm.elements.action.value;
    const button = operationForm.querySelector('button');
    try {
      if (!workActions.includes(action)) throw new Error('不支持的操作');
      const input = JSON.parse(operationForm.elements.input.value);
      if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('参数必须为 JSON 对象');
      if (!await askForConfirmation(`向 ${request.selected.scopeId} / ${request.selected.actorId} 提交 ${action}？委托/前瞻可能导致后续外发；L2 仍需单次批准。\n${JSON.stringify(input)}`) || !request.valid()) return;
      button.disabled = true; await operate(request, action, input);
      if (request.valid()) await refresh();
    } catch (error) { if (request.valid()) feedback.textContent = `工作操作未确认完成：${error.message}。请刷新核对，不会自动重试。`; }
    finally { button.disabled = false; }
  });
  records.addEventListener('click', async event => {
    const button = event.target.closest('[data-work-action]'); if (!button || button.disabled) return;
    const request = capture(), action = button.dataset.workAction;
    const taskId = button.closest('[data-work-task]')?.dataset.workTask;
    const runId = button.closest('[data-work-run]')?.dataset.workRun;
    const stepId = button.closest('[data-work-step]')?.dataset.workStep;
    const pm = (data.prospectives || []).find(item => item.pm_id === button.closest('[data-work-prospective]')?.dataset.workProspective);
    const approval = (data.approvals || []).find(item => item.step_id === button.closest('[data-work-approval]')?.dataset.workApproval);
    const projectId = button.closest('[data-work-project]')?.dataset.workProject;
    let operation, input, message;
    if (action === 'run') { operation = 'task.run'; input = { runId }; message = '运行此实例？可能调用模型、工具或外发。未知步骤必须先逐项对账；L2 仍需有效单次批准。'; }
    if (action === 'cancel') { operation = 'task.cancel'; input = { taskId }; message = '取消此任务？取消不是撤回；在途外发可能已发生，仍须逐项核对。'; }
    if (action === 'approve' && approval) { operation = 'task.approve'; input = { runId, stepKey: approval.step_key, fingerprint: approval.fingerprint };
      message = `申请此最终动作的单次批准？请在另一窗口的 Antigravity CLI 工具审批队列核对并决定。\n指纹 ${approval.fingerprint}\n${JSON.stringify(approval.spec)}`; }
    if (['sent', 'not_sent', 'unknown'].includes(action)) {
      operation = 'task.reconcile'; input = { stepId, outcome: action };
      const row = button.closest('[data-work-step]');
      if (action === 'sent') {
        const id = row.querySelector('[data-work-receipt]').value.trim(), summary = row.querySelector('[data-work-receipt-summary]').value.trim();
        if (!id || !row.querySelector('[data-work-verified]').checked) { feedback.textContent = '确认已发送必须填写真实核实的回执 ID，并勾选管理员核实；本地测试仅用合成回执。'; return; }
        input.receipt = { id, summary, artifacts: [] };
      }
      message = action === 'sent' ? `已核实步骤 ${stepId} 已发送，且回执 ${input.receipt.id} 属于此动作？`
        : action === 'not_sent' ? `已从外部核实步骤 ${stepId} 确实未发送？缺回执不是证据。L2 必须申请全新单次批准；调度器可能恢复其他已获准任务，本页面不额外重跑。`
          : '保持未知并停止重试？不会尝试重新外发。';
    }
    if (['pause', 'resume'].includes(action) && pm) { operation = 'prospective.status'; input = { pmId: pm.pm_id, expectedRevision: pm.revision, status: action === 'pause' ? 'paused' : 'active' };
      message = action === 'pause' ? '暂停此前瞻？已有在途外发仍须核对。' : '恢复此前瞻？后续命中可能执行已委托动作。'; }
    if (action === 'result') { operation = 'task.result'; input = { runId }; }
    if (action === 'project') { operation = 'project.get'; input = { projectId }; }
    if (!operation) return;
    button.disabled = true;
    try {
      if (message && (!await askForConfirmation(`${request.selected.scopeId} / ${request.selected.actorId}\n${message}`) || !request.valid())) return;
      if (!request.valid()) return;
      if (action === 'approve') feedback.textContent = '已申请：请在另一窗口「设置 → Antigravity CLI → 工具审批」刷新待批并核对指纹；等待决定中。';
      const response = await operate(request, operation, input);
      if (!request.valid()) return;
      if (action === 'project') {
        const project = response.result;
        button.closest('[data-work-project]').querySelector('[data-work-project-detail]').innerHTML = `<p>当前决策（项目修订 ${workText(project.revision)}）</p>`
          + (project.decisions || []).map(decision => `<p>${workText(decision.decision_key)} · 版本 ${workText(decision.version)}：${workText(decision.text)}<br>${workText(decision.rationale)}</p>`).join('')
          + '<p>待办</p>' + (project.items || []).map(item => `<p>${workText(item.title)} · ${workStatus(item.status)}</p>`).join('');
      } else if (action === 'result') result.textContent = JSON.stringify(response.result, null, 2);
      else {
        const loading = load(), updated = capture();
        await loading;
        if (updated.valid()) feedback.textContent = action === 'approve'
          ? (response.result?.approved ? '队列已批准；后端可恢复执行，也可运行实例，有效期受后端限制。' : '队列未批准或已过期；未授权外发。')
          : '操作已返回。请核对最新状态；本页面未发起额外运行请求。';
      }
    } catch (error) { if (request.valid()) feedback.textContent = `工作操作未确认完成：${error.message}。请刷新核对，不会自动重试。`; }
    finally { button.disabled = false; }
  });
  return { status, load };
}

export { bindMemoryV2WorkPanel };
