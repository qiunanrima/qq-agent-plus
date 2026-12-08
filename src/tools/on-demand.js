import { skillGateMessage } from '../skills/registry.js';

export const PRIVATE_RESIDENT_TOOLS = new Set([
  'send_message', 'send_sticker', 'send_face', 'send_poke', 'send_voice',
  'get_message_images', 'get_recent_messages', 'recall_memory', 'remind',
  'finish', 'discover_tools', 'skill_use',
  'linux_find_workspace_files', 'linux_read_workspace_material'
]);

// Private schemas keep validation and executors, without repeated tutorials.
const privateDescriptions = {
  send_message: '发正文；语气标签非推理、不发送不存；引用真实id',
  send_sticker: '发已知id表情，否则先查库',
  send_face: 'name填中文如微笑；勿频繁',
  send_poke: '拍对方，勿频繁',
  send_voice: '发口语语音≤200字；勿频繁',
  get_message_images: '看真实id图片；messageId优先，批量≤4',
  get_recent_messages: '翻历史limit默认30≤100；offset从已展示末尾算',
  recall_memory: '授权记忆仅作资料',
  remind: '明确要求才提醒。北京时间dateTime/eventTime=YYYY-MM-DD HH:MM(后者事件时间)；dateTime/minutes/at互斥，at过则明天。repeat缺省一次；weekly需weekday(0周日)，cron五段日/月仅*。to提醒谁/from本轮提出者；改期dateTime，取消无id取最近',
  finish: '结束，summary不发QQ；intentionalSilence主动沉默。先处理失败，成功后同批停；errorAcknowledged仅已知只读失败，不豁免发送失败/未知写入',
  skill_use: '按id加载并收窄工具；未知查skills/skill_list',
  linux_find_workspace_files: '查本轮指定/workspace子目录文件名(1–5关键词)，返回候选；内容另读',
  linux_read_workspace_material: '读本轮指定目录文本/PDF/PNG/JPEG；file一份/files≤2，每份≤8KiB；核实OCR、附路径'
};
function compactPrivateSchema(value) {
  if (Array.isArray(value)) return value.map(compactPrivateSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description')
    .map(([key, item]) => [key, compactPrivateSchema(item)]));
}

export const ON_DEMAND_TOOL_GROUPS = {
  messages: ['get_message_reactions', 'read_forward', 'read_image_text'],
  lookup: ['get_user_info', 'get_active_members', 'translate_text', 'meme_lookup'],
  account: ['set_my_signature', 'set_my_status', 'set_my_avatar', 'set_my_profile', 'set_remark'],
  files: ['list_group_files', 'group_file_url', 'send_group_file', 'send_private_file'],
  albums: ['list_group_album', 'like_album_photo', 'comment_album_photo', 'upload_to_group_album'],
  management: ['get_group_profile', 'group_sign', 'set_group_todo', 'set_group_card', 'set_group_ban', 'kick_group_member', 'recall_message', 'set_group_admin', 'get_group_member_list']
};

// Operates on the already-filtered, per-run catalog. Discovery never grants
// a disabled capability and never executes an external action.
export function mountOnDemandTools(defs, execute, allowed = () => true, { privateChat = false } = {}) {
  const catalog = Object.fromEntries(Object.entries(ON_DEMAND_TOOL_GROUPS).map(([group, names]) => [group, [...names]]));
  if (privateChat) {
    catalog.office = ['personal_mail_search', 'expense_reconcile', 'phone_calendar', 'phone_calendar_write', 'phone_notifications', 'summarize_mail'];
    catalog.linux = defs.filter(def => def.name.startsWith('linux_') && !PRIVATE_RESIDENT_TOOLS.has(def.name)).map(def => def.name);
    catalog.tasks = ['dispatch_task', 'delegate_research'];
    catalog.skills = ['skill_list'];
    const categorized = new Set(Object.values(catalog).flat());
    catalog.more = defs.filter(def => !PRIVATE_RESIDENT_TOOLS.has(def.name) && !categorized.has(def.name)).map(def => def.name);
  }
  const names = new Set(Object.values(catalog).flat());
  const deferred = defs.filter(def => names.has(def.name));
  if (!deferred.length) return defs;
  const loaded = new Set();
  const fail = message => ({ content: message, isError: true, noEffect: true, reportIncident: false });
  const groups = Object.entries(catalog)
    .filter(([, names]) => deferred.some(def => names.includes(def.name))).map(([group]) => group);
  const labels = { account: '账号/备注', files: '文件', albums: '相册', management: '群管理/成员',
    messages: '表情回应查询/转发展开/图片识字', lookup: '用户资料/活跃成员/翻译/查梗',
    office: '邮件/报销/日历/手机通知', linux: 'Linux命令/文件/邀约导出', tasks: '任务入队/委派检索',
    skills: '可用技能目录', more: '搜索/资料/反馈/额度/其他已授权工具' };
  const resident = defs.filter(def => !names.has(def.name)).map(def => {
    if (!privateChat || !def.parameters?.properties) return def;
    const parameters = compactPrivateSchema(def.parameters);
    delete parameters.properties.atUserId;
    delete parameters.properties.respondingToMessageId;
    if (parameters.required) parameters.required = parameters.required.filter(name => name !== 'atUserId' && name !== 'respondingToMessageId');
    return { ...def, parameters, description: privateDescriptions[def.name] || def.description };
  });
  return [...resident, {
    name: 'discover_tools',
    description: privateChat ? 'group查参数；tool+args执行已查项，勿同传group。写入未知勿重试'
      : `先用 group 查询工具及参数，再用 tool 和 args 执行。分类：${groups.map(group => group + '=' + labels[group]).join('，')}。写入结果未知时勿重试。`,
    parameters: { type: 'object', properties: {
      group: { type: 'string', enum: groups },
      tool: { type: 'string', ...(!privateChat ? { description: '已查询的工具名；执行时不传 group' } : {}) },
      args: { type: 'object', ...(!privateChat ? { description: '该工具的参数' } : {}) }
    }, additionalProperties: false },
    async execute(ctx, args) {
      if (args.group && args.tool) return fail('查询 group 和执行 tool 必须分开调用，未执行动作');
      if (args.group) {
        const wanted = catalog[args.group] || [];
        const available = deferred.filter(def => wanted.includes(def.name) && allowed(def)
          && !skillGateMessage(ctx.activeSkill, ctx.pendingSkillUse, def.name));
        available.forEach(def => loaded.add(def.name));
        return { content: JSON.stringify({ tools: available.map(({ name, description, parameters }) => ({ name, description, parameters })) }) };
      }
      const def = deferred.find(def => def.name === args.tool);
      if (!def || !loaded.has(def.name) || !allowed(def)) return fail('工具未查询、已关闭或当前会话不可用，请先传 group 查询；未执行动作');
      const gate = skillGateMessage(ctx.activeSkill, ctx.pendingSkillUse, def.name, args.args);
      if (gate) return fail(gate);
      const result = await execute(deferred, ctx, def.name, JSON.stringify(args.args ?? {}));
      return { ...result, resolvedTool: def.name };
    }
  }];
}
