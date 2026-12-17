import { getConfig } from './config.js';
import { isAtMe } from '../llm/prompt.js';

/**
 * 记忆整理的结果能不能采纳（纯函数，便于单测）。
 *
 * 规则（整理模式只在"合并/删减/按事实改写"的范围内可信）：
 *   - 新建模式：条数不受限（本来就是从零提炼）；
 *   - 条数减少或持平：采纳；
 *   - 比原来多 1 条、且总字数没有明显变多（≤20% 或 80 字内）：采纳 —— 这是"把一条混着两件事的印象拆开"
 *     的正常改写。以前一律按"条数变多 = 疑似幻觉"拒绝，好改写会被旧文本顶回去
 *     （实测：模型想把"扬言改人设"那条改干净，拆成 4 条就被拦下）；
 *   - 条数多出 2 条以上、或总字数明显膨胀：拒绝（那才像在编内容）。
 *
 * @returns {string} 拒绝原因；可以采纳时返回空串。
 */
/**
 * finish 的同批屏障（issue #58）：finish 可以与其它工具同批，但
 *  - 同批前面已有工具失败时，finish 不许提交（否则模型以为答完了，实际消息没发出去）；
 *  - finish 成功之后，同批后面的工具不再执行（不能再产生副作用）。
 * 返回空串 = 放行；返回非空串 = 这条工具要返回的拒绝原因。
 */
export function finishBarrierBlock(name, {
  finished = false,
  priorFailure = false,
  unsentDeliveryFailure = false
} = {}) {
  if (finished) return '未执行：finish 已形成本轮终止边界，之后的工具不能再产生副作用。';
  if (name === 'finish' && unsentDeliveryFailure) {
    return 'finish 未执行：本轮尝试发送内容但尚未成功送达。请立即改用 send_message 发送文字回复；不要重试表情，也不要只结束本轮。';
  }
  if (name === 'finish' && priorFailure) {
    return 'finish 未执行：本轮前置工具有失败项，需要先查看错误并重新决定。CLI 中若仅为已知只读失败、已如实回复且无未知写入，可传 errorAcknowledged:true 和事实 summary 再结束；此参数不能跳过发送失败或未知写入。不要用命令读取工具 schema。';
  }
  return '';
}

export function consolidationRejectionReason({ isNew = false, existing = [], next = [] } = {}) {
  // 形状护栏先于 isNew：新建模式同样不能收坏结构 —— 否则对象条目会被 String() 成
  // "[object Object]" 落进记忆（isNew 以前直接短路掉这两道检查，2026-10-10 审查 A1）。
  // 结果必须是数组：`{"result":[…]}` 这类坏结构以前会被就地当成 [] 处理，
  // 于是"模型答歪了"和"模型明说没有可保留的"长得一模一样 —— 前者会把印象全清空。
  if (!Array.isArray(next)) return '结果不是 impressions 数组（疑似坏结构）';
  // 非字符串条目（弱模型偶尔返回对象/数字）会把无意义的 `[object Object]` 写进记忆，
  // 而按 String() 计数的字数护栏又看不见它（对象只算 15 个字符），直接拒绝。
  if (next.some((item) => typeof item !== 'string')) return '结果里有非字符串条目（疑似坏结构）';
  if (isNew) return '';
  const prev = Array.isArray(existing) ? existing : [];
  const list = next;
  const prevChars = prev.reduce((n, e) => n + String(e?.content ?? '').length, 0);
  const nextChars = list.reduce((n, e) => n + String(e ?? '').length, 0);
  const grew = nextChars - prevChars;
  if (list.length <= prev.length) {
    // 条数没变多，但字数翻倍地涨 = 在往里塞新内容（每条上限 120 字、最多 5 条，
    // 正常改写不会涨这么多），也拒绝
    if (prevChars > 0 && nextChars > prevChars * 2 + 80) {
      return `结果字数暴涨（${prevChars}→${nextChars} 字），疑似幻觉`;
    }
    return '';
  }
  if (list.length === prev.length + 1 && grew <= Math.max(80, Math.round(prevChars * 0.2))) {
    return '';
  }
  return `结果变多（${prev.length}→${list.length} 条、${prevChars}→${nextChars} 字），疑似幻觉`;
}

/**
 * 裸名字要独立成词：左边不能紧贴名字字符，否则「小鲸」会吃掉「小鲸鱼」。
 * 右边分两档：中文没有空格，3 字及以上的名字允许直接接正文（「小鲸鱼在吗」）；
 * 2 字以内的短名仍要求右边界，否则「小鲸」会在「小鲸鱼」里误命中。
 * 紧跟在 @ 后面的出现交给 isAtMe（它要求名字右侧有边界）。
 */
function containsStandaloneName(text, name) {
  const isNameChar = (char) => Boolean(char) && /[\w\u3400-\u9fff]/.test(char);
  let index = text.indexOf(name);
  while (index !== -1) {
    const before = text[index - 1];
    if (before !== '@' && !isNameChar(before)) {
      const after = text[index + name.length];
      if (!isNameChar(after) || name.length >= 3) return true;
    }
    index = text.indexOf(name, index + 1);
  }
  return false;
}

/** 拍一拍命中的是机器人自己（群拍 target_id / 私聊拍自己都会落到 targetUserId）。 */
function isPokeAtBot(message, selfId) {
  if (getConfig().conversation?.pokeReplyEnabled === false) return false;
  return message?.eventKind === 'poke'
    && String(message?.targetUserId || '') === String(selfId || '');
}

/** 引用机器人自己的发言：和 @/拍一拍 一样属于直接互动。 */
function isReplyToBot(message, selfId) {
  const reply = message?.reply;
  return Boolean(reply && selfId && String(reply.senderId || '') === String(selfId));
}

/** 拍一拍/引用也算"被直接点名"：档位、自主节奏、降级闸门与回复纠正共用这一口径。 */
export function mentionsOrPokesBot(message, selfId) {
  return message?.mentionsSelf === true || isPokeAtBot(message, selfId) || isReplyToBot(message, selfId);
}


/**
 * 这条消息是不是"明确在问机器人"：私聊、被 @、引用/回复它、文本里提到它在该群的名字。
 * 只用于"该回却没发"的补救判定 —— 不参与是否唤醒（档位那边有自己的判定）。
 */
export function isDirectedAtBot({ kind, triggerEntries = [], persona = {}, selfId = '', accountNickname = '' } = {}) {
  if (kind === 'private') return true;
  if (triggerEntries.some((message) => isPokeAtBot(message, selfId))) return true;
  const names = [persona.selfNickname, persona.botName, accountNickname]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  const lowered = names.map((name) => name.toLowerCase());
  const nameSet = new Set(lowered);
  return (Array.isArray(triggerEntries) ? triggerEntries : []).some((message) => {
    if (message?.mentionsSelf === true) return true;
    const reply = message?.reply;
    if (reply) {
      if (selfId && String(reply.senderId || '') === String(selfId)) return true;
      const repliedName = String(reply.sender || '').trim().toLowerCase();
      if (repliedName && nameSet.has(repliedName)) return true;
    }
    // 引用的原文、展开的合并转发、卡片聊天记录都是"转述"，里面出现名字不等于在叫它
    //（2026-10-18 审查：B 引用 A 的话、而 A 的话里有机器人名字时曾被误判为"在问它"）
    const raw = String(message?.text || '');
    if (/^\[(?:合并转发|卡片聊天记录)/.test(raw)) return false;
    const body = raw.replace(/^\[引用[^\]]*\]/, '');
    // @昵称 / @QQ号 / CQ:at 与提示词同口径。字符串上报时 mentionsSelf 恒为 false，
    // 只能靠这里兜住（2026-10-19 发版前审查：此前会漏掉 CQ 码形态的 @）。
    if (isAtMe(body, { selfNickname: persona.selfNickname, botName: persona.botName, selfId })) {
      return true;
    }
    const lowerBody = body.toLowerCase();
    return lowered.some((name) => containsStandaloneName(lowerBody, name));
  });
}
