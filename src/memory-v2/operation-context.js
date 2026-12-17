// This is prompt selection, never tool authorization. Inspect only the current
// verified source and (for a short continuation) its router-validated topic.
// In particular, do not infer requests from learned data, quotes or attachments.
const environment = '(?:容器|工作区|工作目录|沙箱|终端|命令行|linux_shell|shell)';
const artifact = '(?:附件|压缩包|文件|脚本|代码|项目|目录|\\b(?:zip|tar|gz|tgz|7z|rar)\\b)';
const action = '(?:解压|打开|查看|检查|读取|处理|分析|执行|运行|列出|下载|上传|安装|写入|修改|编辑|创建|删除|复制|移动|测试|构建)';
const request = '(?:(?:请|麻烦|帮我|替我|给我|我要你|我想让你|能不能|能否|可以)(?:你)?\\s*)?';
const chineseTask = new RegExp('^' + request + '(?:'
  + '(?:(?:在|用|使用|进入)\\s*(?:你的|这个|该)?' + environment + ')[^，,。；;\\n]{0,32}' + action
  + '|' + action + '[^，,。；;\\n]{0,80}(?:' + environment + '|' + artifact + ')'
  + '|把[^，,。；;\\n]{0,40}' + artifact + '[^，,。；;\\n]{0,20}' + action
  + ')', 'iu');
const englishTask = /^(?:(?:please|can you|could you|would you)\s+)?(?:open|unzip|extract|inspect|read|process|execute|run|list|download|upload|install|edit|create|delete|copy|move|test|build)\b[^,;.\n]{0,100}\b(?:container|workspace|working directory|sandbox|terminal|shell|attachment|file|script|code|project|directory|zip|tar|gz|tgz|7z|rar)\b/iu;
const followup = /^(?:(?:请|你|帮我|那就|那|再|继续)\s*)?(?:打开|解压|看看?|查看|检查|运行|执行|处理|继续)(?:一下|了)?(?:吗|没有)?[啊呀嘛吧啦呢哦。！!？?\s]*$/u;
const installFollowup = /^(?:(?:那就|直接|可以|请)?用\s*)?(?:apt(?:-get)?|apk|dnf|yum|pip3?|npm|pnpm|yarn)\s+(?:install|add)(?:\s+[\p{L}\p{N}@/_.:+-]+)*(?:就行|即可|就好|吧|啊)?[。！!？?\s]*$/iu;

function explicitTask(text) {
  // File markers are verified transport metadata, but their names are supplied
  // by the uploader and cannot turn an attachment-only message into a request.
  const requestText = String(text || '').split('\n')
    .filter(line => !/^\[文件[\s\S]*\]$/u.test(line.trim())).join('\n');
  return requestText.normalize('NFKC').split(/[，,。；;\n]/u)
    .some(clause => chineseTask.test(clause.trim()) || englishTask.test(clause.trim()));
}

export function isOperationalContinuation(text, history, actorId) {
  const current = String(text || '').trim();
  if (current.length > 80 || !(followup.test(current) || isInstallationContinuation(current))) return false;
  return history.some(entry => !entry.self && String(entry.senderId) === String(actorId) && explicitTask(entry.text));
}

export function isInstallationContinuation(text) {
  const current = String(text || '').trim();
  return current.length <= 80 && installFollowup.test(current);
}

export function isOperationalContext(turn, context) {
  const sourceId = turn.topicRoute?.sourceId;
  if (!sourceId) return false;
  const current = context.triggerEntries?.find(entry => entry.id === sourceId
    && !entry.self && String(entry.senderId) === turn.ctx.actorId);
  if (!current) return false;
  if (explicitTask(current.text)) return true;
  if (!turn.topicRoute.slotId) return false;
  const history = (context.topicStore || context.store).recent(`${turn.ctx.kind}:${turn.ctx.peerId}`, { limit: 12 });
  return isOperationalContinuation(current.text,
    [...history, ...context.triggerEntries].filter(entry => entry.id !== sourceId), turn.ctx.actorId);
}
