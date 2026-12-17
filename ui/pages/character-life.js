import { api } from '../core/api.js';
import { $, esc } from '../core/dom.js';
import { state } from '../core/state.js';
import { askForConfirmation, syncGraduatedFeatureNavigation } from '../core/dom-util.js';
import { switchTab } from '../app.js';

function renderLifeExperiment(c) {
  const config = c.characterLife || {};
  return `<div class="experiment-card" id="experiment-character-life">
    <div class="experiment-card-main"><strong>角色生命系统</strong>
      <p>观察真实互动产生的情绪与每日节律。</p>
      <small>${config.enabled ? '已启用' : '已停用'} · ${config.graduated ? '已固化' : '实验中'}</small></div>
    <div class="experiment-card-side"><label class="checkbox-row"><input type="checkbox" id="life-experiment-enabled" ${config.enabled ? 'checked' : ''}>启用</label>
      <button type="button" class="btn btn-small" id="life-open">查看生命状态</button>
      <button type="button" class="btn btn-small" id="life-graduate">${config.graduated ? '取消固化' : '固化上线'}</button></div>
  </div>`;
}

async function patchLifeConfig(patch) {
  const response = await api('/api/config', { method: 'POST', body: JSON.stringify({ characterLife: patch }) });
  state.config = response.config || state.config;
  syncGraduatedFeatureNavigation(state.config);
}

function bindLifeExperiment() {
  const redrawCard = () => {
    const card = $('#experiment-character-life');
    if (card) card.outerHTML = renderLifeExperiment(state.config || {});
    bindLifeExperiment();
  };
  // 生命周期开关即时保存，不让设置页把它误判为未保存的草稿；其他控件照常追踪。
  $('#life-experiment-enabled')?.addEventListener('input', (event) => event.stopPropagation());
  $('#life-experiment-enabled')?.addEventListener('change', async (event) => {
    event.stopPropagation();
    const toggle = event.currentTarget;
    toggle.disabled = true;
    try { await patchLifeConfig({ enabled: toggle.checked }); redrawCard(); }
    catch (error) {
      toggle.checked = !toggle.checked;
      const status = $('#experiment-launch-result');
      if (status) status.textContent = `保存失败：${error.message}`;
    } finally { toggle.disabled = false; }
  });
  $('#life-open')?.addEventListener('click', () => switchTab('character-life'));
  $('#life-graduate')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const graduated = state.config?.characterLife?.graduated === true;
    if (!await askForConfirmation(graduated
      ? '取消固化角色生命系统？将停用生命系统、隐藏导航，已保存的数据保留。'
      : '固化上线角色生命系统？将启用生命状态并显示独立导航入口。')) return;
    button.disabled = true;
    try {
      await patchLifeConfig({ enabled: !graduated, graduated: !graduated });
      redrawCard();
    } catch (error) {
      const status = $('#experiment-launch-result');
      if (status) status.textContent = `操作失败：${error.message}`;
    } finally { button.disabled = false; }
  });
}

function renderLiveProfiles(container, data) {
  const expanded = new Set([...container.querySelectorAll('details[open]')].map(item => item.dataset.lifeDisclosure));
  const meter = (name, value) => `<div class="life-meter">
    <span>${esc(name)}</span><div class="life-meter-track" role="meter" aria-label="${esc(name)}" aria-valuemin="0"
      aria-valuemax="100" aria-valuenow="${Number(value)}"><span style="width:${Number(value)}%"></span></div>
    <b>${Number(value)}</b></div>`;
  container.innerHTML = data.profiles.map(profile => `<article class="life-profile">
    <h4>${esc(profile.name || profile.role)}</h4>
    <div class="life-emotion-grid">${Object.entries(profile.dimensions).map(([name, value]) => meter(name, value)).join('')}</div>
    ${profile.activity ? `<p>虚拟日常 · ${esc(profile.activity)}${Number.isFinite(profile.currentWillingness)
      ? ` · 当前聊天意愿 ${profile.currentWillingness}/100` : ''}</p>` : ''}
    <details class="life-interactions" data-life-disclosure="${esc(profile.role)}:events"${expanded.has(profile.role + ':events') ? ' open' : ''}>
      <summary>近期互动（${profile.events.length}）</summary>
      ${profile.events.map(event => `<div>${esc(new Date(event.at).toLocaleString())} · ${esc(event.kind)} · ${esc(event.chat)}</div>`).join('') || '<p>暂无互动记录</p>'}
    </details>
  </article>`).join('') || '<p>暂无角色数据</p>';
}

function renderLifeRhythm(container, { profiles, rhythm, willingness }) {
  const bars = (label, values, style = '') => `<div class="life-rhythm ${style}" aria-label="${label}">
    ${(values || []).map((value, hour) => `<div title="${hour}:00 · ${Number(value)}" style="height:${Number(value)}%"></div>`).join('')}</div>`;
  const profilesWithRhythm = profiles.filter(profile => profile.rhythm?.length);
  const series = profilesWithRhythm.length ? profilesWithRhythm : [{ rhythm, willingness }];
  container.innerHTML = series.map(profile => `
    ${series.length > 1 ? `<h4>${esc(profile.name || profile.role)}</h4>` : ''}
    ${profile.rhythmShift ? `<p>近期作息比设定${profile.rhythmShift > 0 ? '晚' : '早'} ${Math.abs(profile.rhythmShift)} 分钟</p>` : ''}
    <p>精力（0–100）</p>${bars('全天精力', profile.rhythm)}
    <p>聊天意愿（0–100）</p>${bars('全天聊天意愿', profile.willingness, 'life-rhythm-willingness')}
    <div class="life-axis"><span>00:00</span><span>12:00</span><span>23:00</span></div>`).join('');
}

const lifeLoads = new WeakMap();

async function loadCharacterLife() {
  const box = $('#character-life-page');
  if (!box) return;
  lifeLoads.get(box)?.abort();
  const controller = new AbortController();
  lifeLoads.set(box, controller);
  box.innerHTML = `<h2>角色生命系统</h2>
    <section class="life-section"><div class="life-section-heading">
      <h3>实时情绪</h3><small id="life-live-status">正在读取</small><button type="button" class="btn btn-small" id="life-refresh">刷新</button></div>
      <div id="life-live"></div></section>
    <section class="life-section"><h3>24 小时节律</h3>
      <form id="life-schedule">
        <label>入睡时间 <input name="start" type="time" required></label>
        <label>起床时间 <input name="end" type="time" required></label>
        <label><input name="adaptive" type="checkbox"> 随近期互动微调</label>
        <button class="btn btn-small" type="submit">保存作息</button>
        <small id="life-schedule-status" role="status"></small>
      </form><div id="life-rhythm-data"></div></section>
    <section class="life-section"><h3>空闲整理</h3><div id="life-reflection"></div></section>`;
  const status = box.querySelector('#life-live-status');
  const scheduleForm = box.querySelector('#life-schedule');
  let snapshot;
  let updating = false;
  let timer;
  const visible = () => !controller.signal.aborted && state.tab === 'character-life';
  controller.signal.addEventListener('abort', () => clearTimeout(timer));

  async function refresh() {
    if (!visible() || updating) return;
    updating = true;
    clearTimeout(timer);
    try {
      const data = await api('/api/character-life/status');
      if (!visible()) return;
      if (!snapshot && data.schedule) {
        scheduleForm.elements.start.value = data.schedule.sleepStart;
        scheduleForm.elements.end.value = data.schedule.sleepEnd;
        scheduleForm.elements.adaptive.checked = data.schedule.adaptive;
      }
      snapshot = data;
      status.textContent = `${data.enabled ? '运行中' : '已停用'} · ${new Date(data.at || Date.now()).toLocaleTimeString()} 更新`;
      renderLiveProfiles(box.querySelector('#life-live'), data);
      renderLifeRhythm(box.querySelector('#life-rhythm-data'), data);
      const days = data.profiles.flatMap(profile => profile.reflections.map(row =>
        `<div>${esc(profile.name || profile.role)} · ${esc(row.date)} · ${esc(row.kind)} · ${Number(row.count)} 次</div>`));
      box.querySelector('#life-reflection').innerHTML = ((data.reflectionRuns || []).map(run =>
        `<p>${esc(run.chat)} · ${esc(new Date(run.at).toLocaleString())}</p>`).join('') || '<p>等待空闲整理</p>')
        + (days.length ? `<details><summary>按日汇总</summary>${days.join('')}</details>` : '');
    } catch (error) {
      if (visible()) status.textContent = '读取失败：' + error.message;
    } finally {
      updating = false;
      if (visible()) timer = setTimeout(refresh, 10000);
    }
  }

  box.querySelector('#life-refresh').addEventListener('click', refresh);
  scheduleForm.addEventListener('submit', async event => {
    event.preventDefault();
    const { start, end, adaptive } = scheduleForm.elements;
    const save = scheduleForm.querySelector('button');
    const feedback = box.querySelector('#life-schedule-status');
    if (start.value === end.value) { feedback.textContent = '入睡时间和起床时间需要不同。'; return; }
    save.disabled = true;
    try {
      await patchLifeConfig({ sleepStart: start.value, sleepEnd: end.value, adaptive: adaptive.checked });
      feedback.textContent = '已保存';
      await refresh();
    } catch (error) { feedback.textContent = '保存失败：' + error.message; }
    finally { save.disabled = false; }
  });
  await refresh();
}
export { renderLifeExperiment, bindLifeExperiment, loadCharacterLife };
