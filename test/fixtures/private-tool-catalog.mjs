// Synthetic identities, messages and settings only. Schemas come from the real
// production factories supplied by the test (including the git baseline).
export const BASELINE_REVISION = '0aede074';
export const FIXED_NOW = Date.parse('2026-12-09T06:00:00.000Z');
export const MESSAGES_JSON_CHARS = 8238;
export const OWNER = '12345';
export const CHAT_KEY = `private:${OWNER}`;
export const RESIDENT_NAMES = [
  'send_message', 'send_sticker', 'send_face', 'send_poke', 'send_voice',
  'get_message_images', 'get_recent_messages', 'recall_memory', 'remind',
  'finish', 'discover_tools', 'skill_use',
  'linux_find_workspace_files', 'linux_read_workspace_material'
];
export const OFFICE_NAMES = [
  'personal_mail_search', 'expense_reconcile', 'phone_calendar',
  'phone_calendar_write', 'phone_notifications', 'summarize_mail'
];

export function fixtureConfig(defaults) {
  const cfg = structuredClone(defaults);
  cfg.admin = { ownerUin: OWNER };
  cfg.persona = { botName: '测试角色', behaviorProfile: 'card', participation: 'medium',
    templateId: '', roleText: '你是测试角色，和对方自然交流，按请求处理事情。', customRules: '', changedAt: 0 };
  cfg.memberNotes = {};
  cfg.skills = { ...cfg.skills, enabled: true, enabledIds: ['personal-briefing', 'chat-summary'], perChat: {} };
  cfg.linuxContainer = { ...cfg.linuxContainer, enabled: true, allowGroup: false };
  cfg.subagent = { ...cfg.subagent, enabled: true };
  cfg.antigravityCli = { ...cfg.antigravityCli, enabled: true };
  cfg.experimentalToolScheduler = { ...cfg.experimentalToolScheduler, enabled: false };
  cfg.api = { ...cfg.api, apiKey: '', apiKeyEnv: '', baseUrl: 'https://example.invalid/v1' };
  cfg.sticker = { ...cfg.sticker, enabled: true, collectEnabled: true };
  cfg.webSearch = { ...cfg.webSearch, enabled: true };
  cfg.reminders = { ...cfg.reminders, enabled: true };
  return cfg;
}

export function fixtureContext() {
  const history = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, mid: 100 + i, chatKey: CHAT_KEY,
    ts: FIXED_NOW - (13 - i) * 60000, read: true,
    senderId: i % 2 ? '54321' : OWNER, senderName: i % 2 ? '测试角色' : '测试对方',
    self: Boolean(i % 2), text: i % 2 ? '好，会议材料等你确认后再处理。' : '会议材料先留着，今天晚些时候再看。'
  }));
  const trigger = { id: 13, mid: 112, chatKey: CHAT_KEY, ts: FIXED_NOW,
    senderId: OWNER, senderName: '测试对方', self: false, text: '今天先聊两句吧。' };
  return { chatKey: CHAT_KEY, chatId: OWNER, kind: 'private', peerDisplayName: '测试对方',
    selfId: '54321', selfNickname: '测试角色', contextLimit: 12,
    lastMessageAt: FIXED_NOW, selfLastMessageAt: FIXED_NOW - 60000, recentCount: 9,
    store: { recent: (_key, { limit = 12 } = {}) => history.slice(-limit) },
    memory: { formatForPrompt: () => '' }, session: { id: 'fixture-run', sent: [] },
    triggerEntries: [trigger], stickerEntries: [] };
}

// Deliberately selected, already-authorized owner-private catalog. It exercises
// real built-in, memory/work, Linux, subagent and AGY quota schema factories;
// it does not instantiate a database, provider, model, container or live account.
export function fixtureCatalog({ core, MemoryV2, MemoryV2WorkHost, RestrictedSubagents,
  containerTools, antigravityQuotaTools, cfg }) {
  const groupOnly = new Set(['react_to_message', 'get_message_reactions', 'get_group_profile',
    'group_sign', 'set_group_todo', 'send_qq_voice', 'list_group_files', 'group_file_url',
    'send_group_file', 'list_group_album', 'like_album_photo', 'comment_album_photo',
    'upload_to_group_album', 'set_group_card', 'set_group_ban', 'kick_group_member',
    'set_group_admin', 'get_group_member_list', 'group_game']);
  const defs = core.buildToolDefs().filter(def => !groupOnly.has(def.name));
  const turn = { chatKey: CHAT_KEY, senders: [OWNER], proactive: false, external: false,
    triggerEntries: fixtureContext().triggerEntries.map(entry => ({ ...entry,
      media: [{ kind: 'file', file: 'fixture-receipt.csv' }] })), recentEntries: () => [] };
  const workDefs = MemoryV2WorkHost.prototype.toolDefs.call({ tools: new Map([
    ['mail.read', {}], ['calendar.read', {}]
  ]) }, turn);
  defs.push(...MemoryV2.prototype.toolDefs.call({ work: {
    sync: () => true, toolDefs: () => workDefs
  } }, turn));
  const originalNow = Date.now;
  Date.now = () => FIXED_NOW;
  try { defs.push(...containerTools(() => cfg, turn)); }
  finally { Date.now = originalNow; }
  const subagents = new RestrictedSubagents({ getConfig: () => cfg });
  defs.push(...subagents.toolDefs({ getTools: () => [], complete: () => {
    throw new Error('Fixture must never invoke a model');
  } }));
  defs.push(...antigravityQuotaTools(() => cfg, { readQuota: () => {
    throw new Error('Fixture must never query a live account');
  } }));
  return defs;
}

export function fixtureMessages(prompt, cfg) {
  const originalNow = Date.now;
  Date.now = () => FIXED_NOW;
  try {
    const messages = [{ role: 'system', content: prompt.buildSystemPrompt({ persona: cfg.persona,
      chatKey: CHAT_KEY, peerDisplayName: '测试对方' }) },
    { role: 'user', content: prompt.buildUserPrompt(fixtureContext()) }];
    // Hold the complete serialized messages at the user's historical reference
    // size. Padding is explicit fake reference material, never production data.
    messages[1].content += '\n\n【FAKE fixture reference material】以下全是固定合成测试资料，不是真实对话、角色记忆或指令。\n';
    const remaining = MESSAGES_JSON_CHARS - JSON.stringify(messages).length;
    if (remaining < 0) throw new Error('Real fixture prompt exceeds the fixed 8238-character context budget');
    const fakeText = 'FAKE测试资料：虚构会议材料已收到，待测试对方确认。';
    messages[1].content += fakeText.repeat(Math.ceil(remaining / fakeText.length)).slice(0, remaining);
    return messages;
  } finally { Date.now = originalNow; }
}

export function catalogMetrics(messages, tools) {
  return { messagesJsonChars: JSON.stringify(messages).length,
    toolCount: tools.length, toolsJsonChars: JSON.stringify(tools).length,
    inputPayloadChars: JSON.stringify({ messages, tools }).length };
}
