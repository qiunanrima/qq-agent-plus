import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';
import { state } from '../core/state.js';
import { askForConfirmation, syncGraduatedFeatureNavigation } from '../core/dom-util.js';
import { switchTab } from '../app.js';

function renderMemoryV2Experiment(c) {
  const config = c.memoryV2 || {};
  return `<div class="experiment-card" id="experiment-memory-v2">
    <div class="experiment-card-main"><strong>记忆与提醒 v2</strong><p>按会话保存明确规则、固定记忆与可靠提醒。</p>
      <small>${config.enabled ? '已启用' : '已停用'} · ${config.graduated ? '已固化' : '实验中'}</small></div>
    <div class="experiment-card-side"><label class="checkbox-row"><input type="checkbox" id="memory-v2-enabled" ${config.enabled ? 'checked' : ''}>启用</label>
      <button type="button" class="btn btn-small" id="memory-v2-open">打开记忆管理</button>
      <button type="button" class="btn btn-small" id="memory-v2-graduate">${config.graduated ? '取消固化' : '固化上线'}</button></div></div>`;
}

async function patchMemoryV2(patch) {
  const response = await api('/api/config', { method: 'POST', body: JSON.stringify({ memoryV2: patch }) });
  state.config = response.config || state.config;
  syncGraduatedFeatureNavigation(state.config);
}

function bindMemoryV2Experiment() {
  const redraw = () => {
    const card = $('#experiment-memory-v2');
    if (card) card.outerHTML = renderMemoryV2Experiment(state.config || {});
    bindMemoryV2Experiment();
  };
  const feedback = error => { const box = $('#experiment-launch-result'); if (box) box.textContent = `保存失败：${error.message}`; };
  $('#memory-v2-enabled')?.addEventListener('input', event => event.stopPropagation());
  $('#memory-v2-enabled')?.addEventListener('change', async event => {
    event.stopPropagation(); const toggle = event.currentTarget; toggle.disabled = true;
    try { await patchMemoryV2({ enabled: toggle.checked }); redraw(); }
    catch (error) { toggle.checked = !toggle.checked; feedback(error); }
    finally { toggle.disabled = false; }
  });
  $('#memory-v2-open')?.addEventListener('click', () => switchTab('memory-v2'));
  $('#memory-v2-graduate')?.addEventListener('click', async event => {
    const graduated = state.config?.memoryV2?.graduated === true;
    if (!await askForConfirmation(graduated ? '取消固化并隐藏记忆管理导航？运行开关和数据保留。'
      : '固化记忆与提醒 v2 并显示独立导航？运行开关保持当前状态。')) return;
    const button = event.currentTarget; button.disabled = true;
    try { await patchMemoryV2({ graduated: !graduated }); redraw(); }
    catch (error) { feedback(error); }
    finally { button.disabled = false; }
  });
}

const memoryLoads = new WeakMap();
const reminderStatus = { pending: '等待调度', scheduled: '已安排', completed: '已送达', canceled: '已取消',
  expired: '已过期', failed: '已停止重试', needs_reconcile: '送达未知，待核对', paused_by_forget: '删除预览已暂停' };

async function loadMemoryV2() {
  const box = $('#memory-v2-page');
  if (!box) return;
  memoryLoads.get(box)?.abort();
  const controller = new AbortController(); memoryLoads.set(box, controller);
  const visible = () => !controller.signal.aborted && state.tab === 'memory-v2';
  box.innerHTML = `<h2>记忆与提醒 v2</h2><p>私聊与各群独立。邮件规则仅在获准的邮件整理中使用。</p>
    <div class="memory-v2-controls"><label class="checkbox-row"><input id="memory-v2-runtime" type="checkbox">启用运行</label>
      <button class="btn btn-small" id="memory-v2-refresh" type="button">刷新</button><span id="memory-v2-status" role="status">正在读取</span></div>
    <p id="memory-v2-capabilities"></p><div class="memory-v2-controls">
      <label>会话 <select id="memory-v2-scope" aria-label="记忆会话"></select></label>
      <label>用户 <select id="memory-v2-actor" aria-label="记忆用户"></select></label></div>
    <p id="memory-v2-feedback" role="status"></p><div id="memory-v2-records"></div>
    <form id="memory-v2-simulate" class="memory-v2-controls"><label>只读检索 <input name="query" maxlength="500" required></label>
      <label>模式 <select name="mode"><option value="explicit">明确追忆</option><option value="current">当前事实</option>
        <option value="history">历史版本</option><option value="automatic">自动联想</option></select></label>
      <button class="btn btn-small" type="submit">模拟检索</button></form><pre id="memory-v2-result"></pre>`;
  const scopeSelect = box.querySelector('#memory-v2-scope');
  const actorSelect = box.querySelector('#memory-v2-actor');
  const feedback = box.querySelector('#memory-v2-feedback');
  const recordsBox = box.querySelector('#memory-v2-records');
  const resultBox = box.querySelector('#memory-v2-result');
  let scopes = []; let records = null; let revision = 0;
  const scope = () => scopes.find(item => item.scope_id === scopeSelect.value);
  const identity = () => ({ scopeId: scopeSelect.value, actorId: actorSelect.value });
  const post = (action, body = {}) => api(`/api/memory-v2/${action}`, { method: 'POST', body: JSON.stringify({ ...identity(), ...body }) });

  async function loadRecords() {
    const ticket = ++revision;
    recordsBox.textContent = '正在读取'; resultBox.textContent = '';
    if (!scopeSelect.value || !actorSelect.value) { recordsBox.textContent = '暂无记录。可在启用后发送明确的记忆或提醒指令。'; return; }
    try {
      const data = await post('records');
      if (!visible() || ticket !== revision) return;
      records = data;
      recordsBox.innerHTML = `<div class="memory-v2-controls"><button class="btn btn-small" type="button" data-memory-action="no-store">
        ${data.noStore ? '恢复保存新内容' : '停止保存新内容'}</button>${scope()?.frozen ? '<button class="btn btn-small" type="button" data-memory-action="resume">取消删除预览并解除暂停</button>' : ''}</div>
        <h3>记忆与修订</h3>${data.memories.map(memory => {
          const pin = data.pins.find(item => item.target_id === memory.memory_id);
          return `<article class="memory-v2-record"><p>${esc(memory.content)}</p><small>${esc(memory.memory_id)} · 修订 ${Number(memory.revision)} · ${esc(memory.status)} · ${esc(memory.mention_policy)}</small>
            <div class="memory-v2-controls">${[['source', '来源'], [pin ? 'unpin' : 'pin', pin ? '解除固定' : '固定'],
              ['silence', '禁止主动提及'], ['disclose', '禁止披露'], ['allow', '恢复提及'], ['forget', '删除预览']]
              .map(([action, label]) => `<button type="button" class="btn btn-small" data-memory-action="${action}" data-memory-id="${esc(memory.memory_id)}">${label}</button>`).join('')}</div></article>`;
        }).join('') || '<p>暂无记忆</p>'}<h3>提醒投递</h3>${data.reminders.map(item => `<article class="memory-v2-record"><p>${esc(item.schedulerId || item.id)} · ${esc(reminderStatus[item.status] || item.status)}</p>
          <div class="memory-v2-controls">${item.status === 'needs_reconcile' ? `<button class="btn btn-small" type="button" data-memory-action="sent" data-reminder-id="${esc(item.schedulerId)}">确认已送达</button>
            <button class="btn btn-small" type="button" data-memory-action="not_sent" data-reminder-id="${esc(item.schedulerId)}">确认未送达，允许重试</button>` : ''}
          ${['pending', 'scheduled', 'needs_reconcile'].includes(item.status) && item.schedulerId ? `<button class="btn btn-small" type="button" data-memory-action="cancel" data-reminder-id="${esc(item.schedulerId)}">取消提醒</button>` : ''}</div></article>`).join('') || '<p>暂无提醒</p>'}`;
    } catch (error) { if (visible() && ticket === revision) recordsBox.textContent = `读取失败：${error.message}`; }
  }
  function selectActors() {
    const previous = actorSelect.value;
    actorSelect.innerHTML = (scope()?.actors || []).map(actor => `<option value="${esc(actor)}">${esc(actor)}</option>`).join('');
    if ([...actorSelect.options].some(option => option.value === previous)) actorSelect.value = previous;
    void loadRecords();
  }
  async function refresh() {
    try {
      const [status, response] = await Promise.all([api('/api/memory-v2/status'), api('/api/memory-v2/scopes')]);
      if (!visible()) return;
      box.querySelector('#memory-v2-runtime').checked = status.enabled;
      box.querySelector('#memory-v2-status').textContent = status.errorCode || `${status.active ? '运行中' : '已停用'} · ${Number(status.storage?.memories || 0)} 条记忆`;
      box.querySelector('#memory-v2-capabilities').textContent = status.capabilities?.mailAdapter
        ? '邮件读取适配器已接入。未知投递须人工核对，只有确认未送达才允许重试。'
        : '尚未接入邮件读取，邮件整理会被拒绝。提醒沿用现有调度器，未知投递须人工核对。';
      const previous = scopeSelect.value; scopes = response.scopes;
      scopeSelect.innerHTML = scopes.map(item => `<option value="${esc(item.scope_id)}">${esc(item.bot_id)} · ${item.kind === 'private' ? '私聊' : '群'} ${esc(item.peer_id)}${item.frozen ? ' · 已暂停' : ''}</option>`).join('');
      if (scopes.some(item => item.scope_id === previous)) scopeSelect.value = previous;
      selectActors();
    } catch (error) { if (visible()) box.querySelector('#memory-v2-status').textContent = `读取失败：${error.message}`; }
  }
  box.querySelector('#memory-v2-refresh').addEventListener('click', refresh);
  scopeSelect.addEventListener('change', selectActors);
  actorSelect.addEventListener('change', loadRecords);
  box.querySelector('#memory-v2-runtime').addEventListener('change', async event => {
    const toggle = event.currentTarget; toggle.disabled = true;
    try { await patchMemoryV2({ enabled: toggle.checked }); await refresh(); }
    catch (error) { toggle.checked = !toggle.checked; feedback.textContent = `保存失败：${error.message}`; }
    finally { toggle.disabled = false; }
  });
  recordsBox.addEventListener('click', async event => {
    const button = event.target.closest('[data-memory-action]');
    if (!button || !records) return;
    const action = button.dataset.memoryAction;
    const memory = records.memories.find(item => item.memory_id === button.dataset.memoryId);
    const base = { memoryId: memory?.memory_id, revision: memory?.revision, confirm: true };
    const selectedIdentity = JSON.stringify(identity());
    button.disabled = true;
    try {
      if (action === 'source') { resultBox.textContent = JSON.stringify((await post('source', base)).sources, null, 2); return; }
      if (!await askForConfirmation(action === 'forget' ? '预览删除影响并暂停本会话的记忆读取与提醒？'
        : action === 'not_sent' ? '已核实这次提醒没有送达？确认后允许按原投递实例重试，可能立即发送。'
          : action === 'sent' ? '已核实这次提醒已经送达？确认后结束本次投递。' : '确认修改当前会话中所选用户的记忆或提醒？')) return;
      if (!visible() || selectedIdentity !== JSON.stringify(identity())) return;
      if (action === 'forget') {
        const { plan } = await post('forget/plan', base);
        const accepted = await askForConfirmation(`将删除 ${plan.targetCount} 项来源与派生记录，并取消 ${plan.reminders.length} 个关联提醒。已送达内容与旧备份无法在此删除。确认清理？`);
        if (accepted) await post('forget/commit', { ...base, epoch: plan.epoch, taskAction: 'cancel' });
        else await post('forget/cancel', { confirm: true, epoch: plan.epoch });
      } else if (action === 'resume') await post('forget/cancel', { confirm: true, epoch: scope().cache_epoch });
      else if (action === 'no-store') await post('no-store', { confirm: true, enabled: !records.noStore });
      else if (action === 'pin') await post('pin', base);
      else if (action === 'unpin') await post('unpin', { confirm: true, pinId: records.pins.find(item => item.target_id === memory.memory_id)?.pin_id });
      else if (['silence', 'disclose', 'allow'].includes(action)) await post('mention-policy', { ...base, policy: { silence: 'no_proactive', disclose: 'no_disclosure', allow: 'allow' }[action] });
      else if (action === 'cancel') await post('reminders/cancel', { confirm: true, schedulerId: button.dataset.reminderId });
      else if (['sent', 'not_sent'].includes(action)) await post('reminders/reconcile', { confirm: true, schedulerId: button.dataset.reminderId, outcome: action });
      feedback.textContent = '已完成'; await refresh();
    } catch (error) { feedback.textContent = `操作未确认完成：${error.message}`; await refresh(); }
    finally { button.disabled = false; }
  });
  box.querySelector('#memory-v2-simulate').addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget; const ticket = revision;
    try {
      const data = await post('simulate', { query: form.elements.query.value, mode: form.elements.mode.value });
      if (visible() && ticket === revision) resultBox.textContent = JSON.stringify(data.memories, null, 2);
    } catch (error) { if (visible()) resultBox.textContent = `检索失败：${error.message}`; }
  });
  await refresh();
}

export { renderMemoryV2Experiment, bindMemoryV2Experiment, loadMemoryV2 };
