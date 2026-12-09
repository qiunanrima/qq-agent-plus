import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';
import { state } from '../core/state.js';
import { askForConfirmation, syncGraduatedFeatureNavigation } from '../core/dom-util.js';
import { switchTab } from '../app.js';
import { bindMemoryV2WorkPanel } from './memory-v2-work.js';

function renderMemoryV2Experiment(c) {
  const config = c.memoryV2 || {};
  return `<div class="experiment-card" id="experiment-memory-v2">
    <div class="experiment-card-main"><strong>记忆与提醒 v2</strong><p>按会话保存明确规则、固定记忆与可靠提醒。向量服务在记忆管理页配置。</p>
      <small>${config.enabled ? '已启用' : '已停用'} · ${config.graduated ? '已固化' : '实验中'}</small></div>
    <div class="experiment-card-side"><label class="checkbox-row"><input type="checkbox" id="memory-v2-enabled" ${config.enabled ? 'checked' : ''}>启用</label>
      <button type="button" class="btn btn-small" id="memory-v2-open">打开记忆管理</button>
      <button type="button" class="btn btn-small" id="memory-v2-graduate">${config.graduated ? '取消固化' : '固化上线'}</button></div></div>`;
}

async function patchMemoryV2(patch) {
  const response = await api('/api/config', { method: 'POST', body: JSON.stringify({ memoryV2: patch }) });
  state.config = response.config || state.config;
  syncGraduatedFeatureNavigation(state.config);
  return state.config;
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
    const button = event.currentTarget;
    const graduated = state.config?.memoryV2?.graduated === true;
    if (!await askForConfirmation(graduated ? '取消固化并隐藏记忆管理导航？运行开关和数据保留。'
      : '固化记忆与提醒 v2 并显示独立导航？运行开关保持当前状态。')) return;
    button.disabled = true;
    try { await patchMemoryV2({ graduated: !graduated }); redraw(); }
    catch (error) { feedback(error); }
    finally { button.disabled = false; }
  });
}

// A tab can be left and reopened while a settings POST is in flight.
const dedupWrites = new WeakMap();

function bindDedupPanel(box, visible) {
  const toggle = box.querySelector('#memory-v2-semantic-dedup');
  const backend = box.querySelector('#memory-v2-semantic-backend');
  const output = box.querySelector('#memory-v2-dedup-status');
  let saved = null, saving = false, version = 0;
  function render(config) {
    const maintenance = config.memoryV2?.maintenance || {};
    saved = { semanticDeduplication: maintenance.semanticDeduplication === true,
      semanticDedupBackend: maintenance.semanticDedupBackend || 'api' };
    toggle.checked = saved.semanticDeduplication;
    backend.value = saved.semanticDedupBackend;
    for (const option of backend.options) {
      const cli = option.value === 'codex' ? config.codexCli : config.antigravityCli;
      const isApi = option.value === 'api';
      const model = isApi ? config.api?.model : cli?.model;
      const name = isApi ? 'API' : option.value === 'codex' ? 'Codex CLI' : 'AGY CLI';
      option.textContent = `${name} · ${model || '当前配置模型'}${!isApi && !cli?.enabled ? '（未启用）' : ''}`;
      option.disabled = !isApi && cli?.enabled !== true;
    }
    toggle.disabled = backend.disabled = false;
  }
  async function refresh() {
    const ticket = ++version;
    const inflight = dedupWrites.get(box);
    if (inflight) await inflight.catch(() => {});
    if (!visible() || saving || ticket !== version) return;
    try {
      // Read persisted settings even when the memory worker is stopped.
      const config = await api('/api/config');
      if (visible() && ticket === version && !saving) render(config);
    } catch (error) {
      if (visible() && ticket === version && !saved) output.textContent = `读取设置失败：${error.message}`;
    }
  }
  async function save(key, value) {
    if (!visible() || !saved || saving) return;
    saving = true; ++version;
    toggle.disabled = backend.disabled = true;
    output.textContent = '正在保存…';
    // The config endpoint deep-merges leaves. Never replay another editor's settings.
    const operation = patchMemoryV2({ maintenance: { [key]: value } });
    dedupWrites.set(box, operation);
    try {
      const config = await operation;
      if (!visible()) return;
      render(config);
      output.textContent = key === 'semanticDedupBackend' ? '去重模型后端已更新。'
        : value ? '已启用语义去重。' : '已关闭语义去重，仍保留本地精确去重。';
    } catch (error) {
      if (!visible()) return;
      toggle.checked = saved.semanticDeduplication;
      backend.value = saved.semanticDedupBackend;
      output.textContent = `设置未保存：${error.message}`;
    } finally {
      if (dedupWrites.get(box) === operation) dedupWrites.delete(box);
      saving = false;
      if (visible()) toggle.disabled = backend.disabled = false;
    }
  }
  toggle.addEventListener('change', () => void save('semanticDeduplication', toggle.checked));
  backend.addEventListener('change', () => void save('semanticDedupBackend', backend.value));
  return { refresh };
}

const memoryLoads = new WeakMap();
const reminderStatus = { pending: '等待调度', scheduled: '已安排', completed: '已送达', canceled: '已取消',
  expired: '已过期', failed: '已停止重试', needs_reconcile: '送达未知，待核对', paused_by_forget: '删除预览已暂停' };
const memoryStatus = { active: '当前有效', superseded: '历史修订', revoked: '已撤销', dormant: '休眠' };
const mentionStatus = { allow: '允许提及', no_proactive: '不主动提及', no_disclosure: '禁止披露' };
const mailRuleText = { ignore_advertisements: '整理邮件时忽略广告', include_advertisements: '整理邮件时保留广告' };

async function loadMemoryV2() {
  const box = $('#memory-v2-page');
  if (!box) return;
  memoryLoads.get(box)?.abort();
  const controller = new AbortController(); memoryLoads.set(box, controller);
  const visible = () => !controller.signal.aborted && state.tab === 'memory-v2';
  box.innerHTML = `<div class="memory-v2-page">
    <header class="memory-v2-page-head"><h2>记忆与提醒 v2</h2><p>私聊与各群独立。邮件规则仅在获准的邮件整理中使用。</p></header>
     <div class="memory-v2-top-grid">
      <section class="settings-card memory-v2-status-card"><h3>运行概况</h3>
        <div class="memory-v2-controls"><label class="checkbox-row"><input id="memory-v2-runtime" type="checkbox">启用运行</label>
          <button class="btn btn-small" id="memory-v2-refresh" type="button">刷新</button><span id="memory-v2-status" role="status">正在读取</span></div>
        <p id="memory-v2-capabilities"></p></section>
       <section id="memory-v2-embedding" class="settings-card"></section>
     </div>
     <section class="settings-card memory-v2-dedup-card"><h3>重复记忆判断</h3>
       <label class="checkbox-row"><input id="memory-v2-semantic-dedup" type="checkbox" disabled>启用语义去重</label>
       <div class="memory-v2-controls"><label for="memory-v2-semantic-backend">去重模型后端
         <select id="memory-v2-semantic-backend" disabled><option value="api">API（当前 API 模型）</option>
           <option value="codex">Codex CLI（已配置模型）</option><option value="agy">AGY CLI（已配置模型）</option></select></label></div>
       <p>模型后端独立于记忆提取和聊天模型；选择 API、Codex CLI 或 AGY CLI 后使用该后端当前配置的模型。默认关闭，关闭时仍保留本地精确去重。开启后，判断重复时会把候选事实与同一用户、同一会话内可比较的已有记忆发送给所选后端，并产生相应模型用量。</p>
       <p id="memory-v2-dedup-status" role="status"></p></section>
     <section class="settings-card memory-v2-scope-card"><h3>查看范围</h3><div class="memory-v2-controls">
      <label>会话 <select id="memory-v2-scope" aria-label="记忆会话"></select></label>
      <label>用户 <select id="memory-v2-actor" aria-label="记忆用户"></select></label></div>
      <p id="memory-v2-feedback" role="status"></p></section>
    <section class="settings-card memory-v2-records-card"><h3>记忆与提醒记录</h3><div id="memory-v2-records"></div></section>
    <section class="settings-card memory-v2-simulate-card"><h3>只读检索模拟</h3><p>模拟不同检索模式，不会修改记忆。</p>
      <form id="memory-v2-simulate" class="memory-v2-controls"><label>检索内容 <input name="query" maxlength="500" required></label>
        <label>模式 <select name="mode"><option value="explicit">明确追忆</option><option value="current">当前事实</option>
          <option value="history">历史版本</option><option value="automatic">自动联想</option></select></label>
        <button class="btn btn-small" type="submit">模拟检索</button></form><pre id="memory-v2-result"></pre></section>
    <section id="memory-v2-evolution" class="settings-card"></section>
    <section id="memory-v2-work" class="settings-card"></section>
    </div>`;
  const dedupPanel = bindDedupPanel(box, visible);
  const scopeSelect = box.querySelector('#memory-v2-scope');
  const actorSelect = box.querySelector('#memory-v2-actor');
  const feedback = box.querySelector('#memory-v2-feedback');
  const recordsBox = box.querySelector('#memory-v2-records');
  const resultBox = box.querySelector('#memory-v2-result');
  let scopes = []; let records = null; let revision = 0; let refreshVersion = 0;
  const scope = () => scopes.find(item => item.scope_id === scopeSelect.value);
  const identity = () => ({ scopeId: scopeSelect.value, actorId: actorSelect.value });
  const post = (action, body = {}) => api(`/api/memory-v2/${action}`, { method: 'POST', body: JSON.stringify({ ...identity(), ...body }) });
  const evolutionPanel = bindEvolutionPanel(box.querySelector('#memory-v2-evolution'), {
    identity, visible, refresh, feedback: text => { feedback.textContent = text; }
  });
  const workPanel = bindMemoryV2WorkPanel(box.querySelector('#memory-v2-work'), { identity, visible, refresh });
  const embeddingPanel = bindEmbeddingPanel(box.querySelector('#memory-v2-embedding'), { visible, refresh });

  async function loadRecords() {
    const ticket = ++revision;
    records = null;
    recordsBox.textContent = '正在读取'; resultBox.textContent = '';
    if (!scopeSelect.value || !actorSelect.value) { recordsBox.textContent = '暂无记录。可在启用后发送明确的记忆或提醒指令。'; void evolutionPanel.load(); void workPanel.load(); return; }
    try {
      const [data] = await Promise.all([post('records'), evolutionPanel.load(), workPanel.load()]);
      if (!visible() || ticket !== revision) return;
      records = data;
      recordsBox.innerHTML = `<div class="memory-v2-controls"><button class="btn btn-small" type="button" data-memory-action="no-store">
        ${data.noStore ? '恢复保存新内容' : '停止保存新内容'}</button>${scope()?.frozen ? '<button class="btn btn-small" type="button" data-memory-action="resume">取消删除预览并解除暂停</button>' : ''}</div>
        <h4>记忆与修订</h4>${data.memories.map(memory => {
          const pin = data.pins.find(item => item.target_id === memory.memory_id);
          return `<article class="memory-v2-record"><p>${esc(memory.condition_key === 'mail_summary' ? mailRuleText[memory.content] || memory.content : memory.content)}</p><small>${esc(memory.memory_id)} · 修订 ${Number(memory.revision)} · ${esc(memoryStatus[memory.status] || memory.status)} · ${esc(mentionStatus[memory.mention_policy] || memory.mention_policy)}</small>
            <div class="memory-v2-controls">${[['source', '来源'], [pin ? 'unpin' : 'pin', pin ? '解除固定' : '固定'],
              ['silence', '禁止主动提及'], ['disclose', '禁止披露'], ['allow', '恢复提及'], ['forget', '删除预览']]
              .map(([action, label]) => `<button type="button" class="btn btn-small" data-memory-action="${action}" data-memory-id="${esc(memory.memory_id)}">${label}</button>`).join('')}</div></article>`;
        }).join('') || '<p>暂无记忆</p>'}<h4>提醒投递</h4>${data.reminders.map(item => `<article class="memory-v2-record"><p>${esc(item.schedulerId || item.id)} · ${esc(reminderStatus[item.status] || item.status)}</p>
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
    const ticket = ++refreshVersion;
    void dedupPanel.refresh();
    try {
      const [status, response] = await Promise.all([api('/api/memory-v2/status'), api('/api/memory-v2/scopes')]);
      if (!visible() || ticket !== refreshVersion) return;
      box.querySelector('#memory-v2-runtime').checked = status.enabled;
      evolutionPanel.status(status.evolution);
      workPanel.status(status);
      embeddingPanel.status(status);
      box.querySelector('#memory-v2-status').textContent = status.errorCode || `${status.active ? '运行中' : '已停用'} · ${Number(status.storage?.memories || 0)} 条记忆`;
      box.querySelector('#memory-v2-capabilities').textContent = status.capabilities?.mailAdapter
        ? '邮件读取适配器已接入。未知投递须人工核对，只有确认未送达才允许重试。'
        : '尚未接入邮件读取，邮件整理会被拒绝。提醒沿用现有调度器，未知投递须人工核对。';
      const previous = scopeSelect.value; scopes = response.scopes;
      scopeSelect.innerHTML = scopes.map(item => `<option value="${esc(item.scope_id)}">${esc(item.bot_id)} · ${item.kind === 'private' ? '私聊' : '群'} ${esc(item.peer_id)}${item.frozen ? ' · 已暂停' : ''}</option>`).join('');
      if (scopes.some(item => item.scope_id === previous)) scopeSelect.value = previous;
      selectActors();
    } catch (error) { if (visible() && ticket === refreshVersion) box.querySelector('#memory-v2-status').textContent = `读取失败：${error.message}`; }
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
    const selected = identity(); const selectedIdentity = JSON.stringify(selected); const ticket = revision;
    const stillSelected = () => visible() && selectedIdentity === JSON.stringify(identity()) && ticket === revision;
    const selectedPost = (name, body) => api(`/api/memory-v2/${name}`, { method: 'POST', body: JSON.stringify({ ...selected, ...body }) });
    button.disabled = true;
    try {
      if (action === 'source') {
        const data = await selectedPost('source', base);
        if (stillSelected()) resultBox.textContent = JSON.stringify(data.sources, null, 2);
        return;
      }
      if (!await askForConfirmation(action === 'forget' ? '预览删除影响并暂停本会话的记忆读取与提醒？'
        : action === 'not_sent' ? '已核实这次提醒没有送达？确认后允许按原投递实例重试，可能立即发送。'
          : action === 'sent' ? '已核实这次提醒已经送达？确认后结束本次投递。' : '确认修改当前会话中所选用户的记忆或提醒？')) return;
      if (!stillSelected()) return;
      if (action === 'forget') {
        const { plan } = await selectedPost('forget/plan', base);
        const accepted = stillSelected() && await askForConfirmation(`将删除 ${plan.targetCount} 项来源与派生记录，并取消 ${plan.reminders.length} 个关联提醒。已送达内容与旧备份无法在此删除。确认清理？`);
        if (accepted && stillSelected()) await selectedPost('forget/commit', { ...base, epoch: plan.epoch, taskAction: 'cancel' });
        else await selectedPost('forget/cancel', { confirm: true, epoch: plan.epoch });
      } else if (action === 'resume') await post('forget/cancel', { confirm: true, epoch: scope().cache_epoch });
      else if (action === 'no-store') await post('no-store', { confirm: true, enabled: !records.noStore });
      else if (action === 'pin') await post('pin', base);
      else if (action === 'unpin') await post('unpin', { confirm: true, pinId: records.pins.find(item => item.target_id === memory.memory_id)?.pin_id });
      else if (['silence', 'disclose', 'allow'].includes(action)) await post('mention-policy', { ...base, policy: { silence: 'no_proactive', disclose: 'no_disclosure', allow: 'allow' }[action] });
      else if (action === 'cancel') await post('reminders/cancel', { confirm: true, schedulerId: button.dataset.reminderId });
      else if (['sent', 'not_sent'].includes(action)) await post('reminders/reconcile', { confirm: true, schedulerId: button.dataset.reminderId, outcome: action });
      if (stillSelected()) { feedback.textContent = '已完成'; await refresh(); }
    } catch (error) { if (stillSelected()) { feedback.textContent = `操作未确认完成：${error.message}`; await refresh(); } }
    finally { button.disabled = false; }
  });
  box.querySelector('#memory-v2-simulate').addEventListener('submit', async event => {
    event.preventDefault(); const form = event.currentTarget; const ticket = revision;
    try {
      const data = await post('simulate', { query: form.elements.query.value, mode: form.elements.mode.value });
      if (visible() && ticket === revision) resultBox.textContent = JSON.stringify(data.memories, null, 2);
    } catch (error) { if (visible() && ticket === revision) resultBox.textContent = `检索失败：${error.message}`; }
  });
  await refresh();
}

export { renderMemoryV2Experiment, bindMemoryV2Experiment, loadMemoryV2 };

function bindEmbeddingPanel(panel, { visible, refresh }) {
  panel.innerHTML = `<h3>向量检索服务</h3>
    <p>默认关闭。填写已运行的 OpenAI 兼容服务；保存不会下载模型、启动服务或测试连接。启用后，查询与获准记忆正文会发送到此地址。停用保留配置和索引。</p>
    <form data-embedding-config><div class="memory-v2-controls">
      <label><input name="vectorsEnabled" type="checkbox">启用向量检索</label>
      <label><input name="allowPrivate" type="checkbox">允许此服务访问本机 / 内网</label></div>
      <div class="memory-v2-controls"><label>服务地址 <input name="endpoint" type="url" maxlength="2048" placeholder="http://127.0.0.1:8080/v1" aria-label="向量服务地址"></label>
      <label>模型 <input name="model" maxlength="160" placeholder="服务中的模型名" aria-label="向量模型"></label>
      <label>索引模型版本 <input name="modelVersion" maxlength="160" placeholder="留空沿用模型名" aria-label="向量模型版本"></label>
      <label>维度 <input name="dimensions" type="number" min="0" max="4096" step="1" required aria-label="向量维度"></label></div>
      <div class="memory-v2-controls"><label>API Key（本地免 Key 可留空）<input name="apiKey" type="password" autocomplete="new-password" maxlength="4096" placeholder="留空保留当前地址的密钥" aria-label="向量 API Key"></label>
      <label><input name="clearApiKey" type="checkbox">清除已存 Key</label>
      <label><input name="sendDimensions" type="checkbox">请求中传 dimensions（需服务支持）</label>
      <button class="btn btn-small" type="submit">保存向量服务</button></div></form>
    <p>地址可填基础路径或完整 /embeddings。更换地址需重新填写 Key。同名模型更换权重时请更新索引模型版本；新版本按批次重建，旧索引不会混用。</p>
    <p data-embedding-status role="status"></p><p data-embedding-feedback role="status"></p>`;
  const form = panel.querySelector('form'), output = panel.querySelector('[data-embedding-feedback]');
  let initialized = false, edits = 0;
  form.addEventListener('input', () => { edits++; initialized = true; });
  function status(runtime) {
    const config = runtime.embedding || state.config?.memoryV2?.embedding || {}, retrieval = state.config?.memoryV2?.retrieval || {};
    if (!initialized) {
      for (const key of ['endpoint', 'model', 'modelVersion']) form.elements[key].value = config[key] || '';
      form.elements.dimensions.value = config.dimensions || 0;
      for (const key of ['allowPrivate', 'sendDimensions']) form.elements[key].checked = config[key] === true;
      form.elements.vectorsEnabled.checked = runtime.embeddingService?.vectorsEnabled ?? retrieval.vectorsEnabled === true;
      form.elements.apiKey.value = ''; form.elements.clearApiKey.checked = false;
      initialized = true;
    }
    const service = runtime.embeddingService;
    panel.querySelector('[data-embedding-status]').textContent = !service?.configured
      ? '尚未配置：填写地址、模型与实际输出维度。没有安装或部署模型服务。'
      : `${service.state === 'disabled' ? '已配置，运行已停用' : service.state === 'unavailable' ? '服务请求失败，已退到关键词检索' : '配置就绪，连接以实际检索请求结果为准'} · ${service.model} · ${Number(service.dimensions)} 维 · ${service.hasApiKey ? '已存 Key' : '免 Key'}${service.errorCode ? ` · ${service.errorCode}` : ''}`;
  }
  form.addEventListener('submit', async event => {
    event.preventDefault(); const ticket = edits, button = form.querySelector('button');
    const embedding = Object.fromEntries(['endpoint', 'model', 'modelVersion'].map(key => [key, form.elements[key].value.trim()]));
    embedding.dimensions = Number(form.elements.dimensions.value);
    for (const key of ['allowPrivate', 'sendDimensions', 'clearApiKey']) embedding[key] = form.elements[key].checked;
    const key = form.elements.apiKey.value.trim(); if (key) embedding.apiKey = key;
    const vectorsEnabled = form.elements.vectorsEnabled.checked;
    if (vectorsEnabled && (!embedding.endpoint || !embedding.model || !embedding.dimensions)) {
      output.textContent = '启用向量检索需要地址、模型和大于 0 的实际输出维度。'; return;
    }
    button.disabled = true; output.textContent = '正在保存向量配置…';
    try {
      await patchMemoryV2({ embedding, retrieval: { vectorsEnabled } });
      if (visible() && edits === ticket) { initialized = false; output.textContent = '配置已保存；保存未发送模型请求。'; await refresh(); }
    } catch (error) { if (visible() && edits === ticket) output.textContent = `向量配置未保存：${error.message}`; }
    finally { button.disabled = false; }
  });
  return { status };
}

// P3 operations belong to the feature page. The experiment card remains a
// lifecycle control, and each operation captures its selected scope/version
// before an asynchronous confirmation can change the current selection.
function bindEvolutionPanel(panel, { identity, visible, refresh, feedback }) {
  panel.innerHTML = `<h3>成长与流程学习（P3）</h3><p>默认关闭。成长不会改变核心身份。交流记录只证明交流发生，不能证明消息中声称的现实行动。</p>
    <form data-evolution-config class="memory-v2-controls">
      <label><input name="enabled" type="checkbox">启用成长</label>
      <label><input name="proceduresEnabled" type="checkbox">启用个人流程</label>
      <label><input name="crossScopeEnabled" type="checkbox">允许经管理员逐条审核的跨会话经验</label>
      <label>本轮文字预算 <input name="maxContextChars" type="number" min="0" max="1600" step="1" value="800" required></label>
      <button class="btn btn-small" type="submit">保存 P3 设置</button></form>
    <p data-evolution-status role="status"></p><div data-evolution-records></div>
    <div class="memory-v2-controls"><label>已核验来源 <select data-evolution-source aria-label="P3 来源"></select></label>
      <button type="button" class="btn btn-small" data-evolution-source-view>查看原始来源</button>
      <button type="button" class="btn btn-small" data-evolution-source-forget>删除来源及历史派生</button></div>
    <details><summary>新增基线、成长观察或流程建议</summary>
      <p>管理员选择真实来源并提交有界建议。推断流程目前仅支持只读邮件整理：步骤为 mail.read；不能增加外发、删除或权限。</p>
      <form data-evolution-operation><div class="memory-v2-controls"><label>操作 <select name="action">
        <option value="defineBaseline">新增管理员基线</option><option value="recordGrowth">记录成长观察</option>
        <option value="proposeProcedure">提交邮件流程候选</option><option value="proposePublication">提交跨会话审核</option>
        <option value="recordProcedureRework">关联用户返工</option></select></label>
        <button type="button" class="btn btn-small" data-evolution-template>填入操作示例</button></div>
        <label>操作参数 JSON<br><textarea name="input" rows="9" cols="32" maxlength="16000" required aria-label="P3 操作参数"></textarea></label>
        <div class="memory-v2-controls"><button class="btn btn-small" type="submit">核对并提交建议</button></div></form></details>
    <pre data-evolution-result></pre>`;
  const configForm = panel.querySelector('[data-evolution-config]');
  const operationForm = panel.querySelector('[data-evolution-operation]');
  const records = panel.querySelector('[data-evolution-records]');
  const sourceSelect = panel.querySelector('[data-evolution-source]');
  const result = panel.querySelector('[data-evolution-result]');
  let data = { families: [], baselines: [], sources: [], pending: [] }, loadVersion = 0;
  const selectedSource = () => { const source = data.sources.find(item => `${item.type}:${item.id}` === sourceSelect.value);
    return source ? { type: source.type, id: source.id } : null; };
  const capture = () => {
    const selected = identity(), version = loadVersion;
    return { valid: () => visible() && version === loadVersion && JSON.stringify(identity()) === JSON.stringify(selected),
      post: (action, body = {}) => api(`/api/memory-v2/evolution/${action}`, { method: 'POST', body: JSON.stringify({ ...selected, ...body }) }) };
  };
  const operate = (request, action, input) => request.post('operate', { action, input, confirm: true });
  function status(runtime) {
    const config = state.config?.memoryV2?.evolution || {};
    for (const key of ['enabled', 'proceduresEnabled', 'crossScopeEnabled']) configForm.elements[key].checked = config[key] === true;
    configForm.elements.maxContextChars.value = config.maxContextChars ?? runtime?.maxContextChars ?? 800;
    panel.querySelector('[data-evolution-status]').textContent = runtime?.blocked ? '删除尚未完成，P3 读取与生成保持隔离。请完成待处理删除。'
      : runtime?.enabled ? 'P3 运行中。删除清单独立保留；每次使用与发送前重新校验。' : 'P3 已停用，已有记录保留。运行还需开启记忆与提醒 v2。';
  }
  async function load() {
    const version = ++loadVersion, request = capture();
    data = { families: [], baselines: [], sources: [], pending: [] }; sourceSelect.innerHTML = '';
    records.textContent = identity().scopeId && identity().actorId ? '正在读取 P3 记录' : '选择会话与用户后查看 P3 记录。';
    result.textContent = '';
    if (!identity().scopeId || !identity().actorId) return;
    try {
      const response = await request.post('records');
      if (!request.valid() || version !== loadVersion) return;
      data = response;
      sourceSelect.innerHTML = data.sources.map(source => `<option value="${esc(`${source.type}:${source.id}`)}">${esc(source.kind)} · ${esc(source.id)}${source.outcome ? ` · ${esc(source.outcome)}` : ''}</option>`).join('');
      records.innerHTML = data.pending.map(plan => `<p>待处理删除 ${esc(plan.id)}${plan.memoryId && !plan.recoverable ? '（请从记忆删除预览继续）' : `
        <button class="btn btn-small" type="button" data-evolution-action="forget-commit" data-plan="${esc(plan.id)}">确认继续清理</button>
        ${plan.memoryId ? '' : `<button class="btn btn-small" type="button" data-evolution-action="forget-cancel" data-plan="${esc(plan.id)}">取消尚未提交的预览</button>`}`}</p>`).join('')
        + data.families.map(family => {
          const current = family.versions.find(item => item.is_current);
          if (!current) return '';
          const review = family.kind === 'publication' && current.status === 'pending_review';
          return `<article class="memory-v2-record" data-evolution-family="${esc(family.id)}"><strong>${esc(family.name)}</strong>
            <p>${esc(family.kind)} · ${esc(family.domain)} · ${esc(current.status)} · 版本 ${Number(current.version)}</p>
            <p>${esc(current.body.text || current.body.behaviors?.join('；') || current.body.outputFormat || '')}</p>
            ${review ? `<p>逐条检查以上原文，并查看来源后确认：</p>
              <label><input type="checkbox" data-review="privacy">无私人事实</label>
              <label><input type="checkbox" data-review="generality">可通用复用</label>
              <label><input type="checkbox" data-review="narrative">无可识别事件或独特措辞</label>
              <div class="memory-v2-controls"><button class="btn btn-small" type="button" data-evolution-action="approve">批准这份原文</button>
                <button class="btn btn-small" type="button" data-evolution-action="reject">拒绝发布</button></div>` : ''}
            ${family.kind === 'growth' ? `<div class="memory-v2-controls"><label>回滚目标版本（0 为撤销全部观察）
              <input data-rollback-version type="number" min="0" max="${Number(current.version)}" step="1" value="0"></label>
              <button class="btn btn-small" type="button" data-evolution-action="rollback">追加补偿回滚</button></div>` : ''}
            ${family.kind === 'procedure' && current.body.stage === 'verified' && current.status === 'active' ? '<button class="btn btn-small" type="button" data-evolution-action="skill">转为个人 Skill</button>' : ''}
            ${family.kind === 'procedure' && current.status !== 'redacted' ? '<button class="btn btn-small" type="button" data-evolution-action="edit-procedure">编辑或复核流程</button>' : ''}
            <details><summary>来源、版本与可编辑参数</summary><pre>${esc(JSON.stringify(family, null, 2))}</pre></details></article>`;
        }).join('') || '<p>暂无成长或流程。停用时仍可查看已有记录。</p>';
    } catch (error) { if (request.valid()) records.textContent = `P3 读取失败：${error.message}`; }
  }
  configForm.addEventListener('submit', async event => {
    event.preventDefault(); const request = capture(), button = configForm.querySelector('button');
    const patch = { maxContextChars: Number(configForm.elements.maxContextChars.value) };
    for (const key of ['enabled', 'proceduresEnabled', 'crossScopeEnabled']) patch[key] = configForm.elements[key].checked;
    if (patch.crossScopeEnabled && !state.config?.memoryV2?.evolution?.crossScopeEnabled
      && !await askForConfirmation('允许逐条审核后的通用经验跨会话使用？此开关不会自动批准任何条目。')) return;
    if (!request.valid()) return;
    button.disabled = true;
    try { await patchMemoryV2({ evolution: patch }); if (request.valid()) { feedback('P3 设置已保存'); await refresh(); } }
    catch (error) { if (request.valid()) feedback(`P3 设置未保存：${error.message}`); }
    finally { button.disabled = false; }
  });
  panel.querySelector('[data-evolution-template]').addEventListener('click', () => {
    const source = selectedSource(), baselineId = data.baselines[0]?.id || '<先创建基线，再填入 ID>';
    const samples = {
      defineBaseline: { name: 'default', text: '<填写核心身份与边界，仅由管理员维护>', tendencies: {} },
      recordGrowth: { name: 'drawing', domain: 'knowledge', baselineId, source, behavior: '<填写可验证的具体行为>', expectedVersion: 0 },
      proposeProcedure: { name: 'mail-summary', domain: 'mail', source, expectedVersion: 0, spec: {
        trigger: 'mail_summary', preconditions: [], steps: ['mail.read'], outputFormat: '<填写输出格式>',
        fallback: '读取不可用时如实说明。', toolVersions: { 'mail.read': '1' }, effects: ['read'] } },
      proposePublication: { growthIds: ['<填写当前有效成长版本 ID>'], category: 'general_knowledge', text: '<填写经隐私检查的通用经验原文>' },
      recordProcedureRework: { familyId: '<流程 family ID>', expectedVersion: 0, runId: '<真实执行 ID>', source }
    };
    operationForm.elements.input.value = JSON.stringify(samples[operationForm.elements.action.value], null, 2);
  });
  operationForm.addEventListener('submit', async event => {
    event.preventDefault(); const request = capture(), action = operationForm.elements.action.value;
    const button = operationForm.querySelector('button[type="submit"]');
    try {
      const input = JSON.parse(operationForm.elements.input.value);
      if (!await askForConfirmation(`提交所选会话的 ${action} 建议？后端将核验来源与预期版本，发布仍需另行审核。`) || !request.valid()) return;
      button.disabled = true;
      await operate(request, action, input);
      if (request.valid()) { feedback('P3 建议已保存'); await refresh(); }
    } catch (error) { if (request.valid()) feedback(`P3 建议未确认完成：${error.message}`); }
    finally { button.disabled = false; }
  });
  panel.querySelector('[data-evolution-source-view]').addEventListener('click', async () => {
    const request = capture(), source = selectedSource(); if (!source) return;
    try { const response = await request.post('source', { source }); if (request.valid()) result.textContent = JSON.stringify(response.source, null, 2); }
    catch (error) { if (request.valid()) feedback(`来源读取失败：${error.message}`); }
  });
  panel.querySelector('[data-evolution-source-forget]').addEventListener('click', async () => {
    const request = capture(), source = selectedSource(); if (!source) return;
    try {
      if (!await askForConfirmation('预览删除此来源并暂停相关读取与发送？') || !request.valid()) return;
      const { plan } = await request.post('forget/plan', { sources: [source], confirm: true });
      const accepted = request.valid() && await askForConfirmation('确认删除来源及其历史成长、流程和发布内容？已送达内容、磁盘残留及旧备份需另行清理。');
      if (accepted && request.valid()) await request.post('forget/commit', { planId: plan.id, confirm: true });
      else await request.post('forget/cancel', { planId: plan.id, confirm: true });
      if (request.valid()) await refresh();
    } catch (error) { if (request.valid()) { feedback(`删除尚未确认完成：${error.message}`); await refresh(); } }
  });
  records.addEventListener('click', async event => {
    const button = event.target.closest('[data-evolution-action]'); if (!button) return;
    const request = capture(), action = button.dataset.evolutionAction;
    const article = button.closest('[data-evolution-family]');
    const family = data.families.find(item => item.id === article?.dataset.evolutionFamily);
    const current = family?.versions.find(item => item.is_current);
    if (action === 'edit-procedure' && current) {
      operationForm.elements.action.value = 'proposeProcedure';
      operationForm.elements.input.value = JSON.stringify({ familyId: family.id, expectedVersion: current.version,
        source: selectedSource(), explicitFormat: current.body.explicitFormat,
        spec: Object.fromEntries(['trigger', 'preconditions', 'steps', 'outputFormat', 'fallback', 'toolVersions', 'effects']
          .map(key => [key, current.body[key]])) }, null, 2);
      operationForm.closest('details').open = true;
      operationForm.scrollIntoView({ block: 'center' });
      return;
    }
    let operation, input;
    if (['approve', 'reject'].includes(action)) {
      const reviewed = ['privacy', 'generality', 'narrative'].every(key => article.querySelector(`[data-review="${key}"]`).checked);
      if (action === 'approve' && !reviewed) { feedback('请逐项核对私人事实、通用性及可识别叙事后再批准。'); return; }
      operation = 'reviewPublication'; input = { familyId: family.id, expectedVersion: current.version,
        decision: action, contentHash: current.body.contentHash,
        ...(action === 'approve' ? { review: { privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' } } : {}) };
    } else if (action === 'rollback') {
      operation = 'rollbackGrowth'; input = { familyId: family.id, expectedVersion: current.version,
        targetVersion: Number(article.querySelector('[data-rollback-version]').value) };
    } else if (action === 'skill') { operation = 'promoteSkill'; input = { familyId: family.id, expectedVersion: current.version }; }
    try {
      if (!await askForConfirmation(action === 'approve' ? `批准跨会话使用这份原文：\n${current.body.text}` : '确认修改所选版本或完成所选删除操作？') || !request.valid()) return;
      button.disabled = true;
      if (operation) await operate(request, operation, input);
      else await request.post(`forget/${action === 'forget-commit' ? 'commit' : 'cancel'}`, { planId: button.dataset.plan, confirm: true });
      if (request.valid()) { feedback('P3 操作已完成'); await refresh(); }
    } catch (error) { if (request.valid()) { feedback(`P3 操作未确认完成：${error.message}`); await refresh(); } }
    finally { button.disabled = false; }
  });
  return { status, load };
}
