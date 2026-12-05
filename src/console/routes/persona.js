// 人设模板（内置 + 自定义）。
// （从 console/app.js 拆出，2026-10-31 结构整治 M3）。
// PERSONAS / normalizeBehaviorProfile 用动态 import：人设模块较大，只在打开设置页时才加载。
export function registerPersonaRoutes(router, deps = {}) {
  const json = deps.json;
  const readBody = deps.readBody;
  const getConfig = deps.getConfig;
  const updateConfig = deps.updateConfig;
   if (!router || !json || !readBody || !getConfig || !updateConfig) {

    throw new Error('registerPersonaRoutes 依赖不完整');
  }

  router.add('GET', '/api/persona-templates', async (req, res) => {
    const { PERSONAS } = await import('../../personas.js');
    const builtins = Object.entries(PERSONAS).map(([id, p]) => ({
      id, name: p.name, text: p.text, behaviorProfile: p.behaviorProfile || 'legacy', builtin: true
    }));
    const customs = (getConfig().customPersonas || []).map((p, i) => ({
      id: `custom_${i}`,
      name: p.name,
      text: p.text,
      customRules: p.customRules || '',
      behaviorProfile: p.behaviorProfile || 'legacy',
      builtin: false
    }));
    return json(res, 200, { templates: [...builtins, ...customs] });
  });
  router.add('POST', '/api/persona-templates', async (req, res) => {
    const body = await readBody(req).catch(() => ({}));
    const name = String(body.name ?? '').trim().slice(0, 50);
    const text = String(body.text ?? '').trim();
    if (!name || !text) return json(res, 400, { ok: false, error: '人设名称和角色设定都不能为空' });
    const { normalizeBehaviorProfile } = await import('../../personas.js');
    let behaviorProfile;
    try {
      behaviorProfile = normalizeBehaviorProfile(body.behaviorProfile);
    } catch (error) {
      return json(res, 400, { ok: false, error: error.message });
    }
    // customRules 允许为空
    const entry = { name, text, behaviorProfile };
    if (String(body.customRules ?? '').trim()) entry.customRules = String(body.customRules).trim();
    const next = [...(getConfig().customPersonas || []), entry];
    updateConfig({ customPersonas: next });
    return json(res, 200, { ok: true, templates: next });
  });
}
