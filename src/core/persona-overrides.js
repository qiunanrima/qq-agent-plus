const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const PERSONA_CHAT_KEY_RE = /^(?:group|private):\d+$/;
const PERSONA_OVERRIDE_TEXT_CAP = 20000;
const PERSONA_OVERRIDE_RULE_CAP = 4000;
const PERSONA_OVERRIDE_NAME_CAP = 40;
const PERSONA_OVERRIDE_CARD_CAP = 64;

/**
 * 按群人设的 fail-closed 归一化：只认规范 chatKey 与白名单字段。
 * 不在这里填卡正文 —— 内置卡正文以 roles/*.md 为唯一来源，运行时按 templateId 解析
 *（见 personas.resolvePersona）；自定义卡由控制台把正文写进 roleText。
 */
export function normalizePersonaPerChat(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  // 字符串字段只认字符串：手改成对象/数组时 String() 会写出 "[object Object]" 进提示词，
  // 与"坏值直接丢"的 fail-closed 约定相反（2026-10-19 发版前审查）。
  const text = (value, cap) => (typeof value === 'string' ? value.trim().slice(0, cap) : '');
  for (const [key, value] of Object.entries(raw)) {
    if (!PERSONA_CHAT_KEY_RE.test(key) || !isPlainObject(value)) continue;
    const entry = {};
    if (/^[0-9a-f]{24}$/.test(value.memoryKey || '')) entry.memoryKey = value.memoryKey;
    const card = text(value.templateId, PERSONA_OVERRIDE_CARD_CAP);
    if (card) entry.templateId = card;
    const roleText = text(value.roleText, PERSONA_OVERRIDE_TEXT_CAP);
    if (roleText) entry.roleText = roleText;
    const botName = text(value.botName, PERSONA_OVERRIDE_NAME_CAP);
    if (botName) entry.botName = botName;
    const selfNickname = text(value.selfNickname, PERSONA_OVERRIDE_NAME_CAP);
    if (selfNickname) entry.selfNickname = selfNickname;
    if (['legacy', 'grounded', 'card'].includes(value.behaviorProfile)) entry.behaviorProfile = value.behaviorProfile;
    if (['low', 'medium', 'high'].includes(value.participation)) entry.participation = value.participation;
    const customRules = text(value.customRules, PERSONA_OVERRIDE_RULE_CAP);
    if (customRules) entry.customRules = customRules;
    // 内部字段：这张覆盖最后一次改变的时间（控制台保存时写，用于"刚换过人设"的提醒）
    // 只接受过去的时间（客户端/手改塞一个未来值会让"刚换过人设"的提醒永远挂着）
    const changedAt = Number(value.changedAt);
    if (Number.isFinite(changedAt) && changedAt > 0) entry.changedAt = Math.min(Math.floor(changedAt), Date.now());
    if (Object.keys(entry).length) out[key] = entry;
  }
  return out;
}
