import { normalizeMid } from './result-sanitize.js';
import { displayNameOf } from '../core/display-name.js';

export const modelVisible = (m) => Boolean(m) && m.eventKind !== 'game-secret';

// 找不到消息 id 时，把当前会话真实可见的 id 告诉模型，避免它继续瞎猜。
export function midHint(ctx) {
  const mids = ctx.store.recent(ctx.chatKey, { limit: 60 })
    .filter(modelVisible)
    .map((m) => m.mid)
    .filter((v) => v !== null && v !== undefined && String(v) !== '');
  const uniq = [...new Set(mids.map(String))].slice(-8);
  return uniq.length
    ? `消息 id 只能用聊天记录里每条消息前的 #数字（最近可见：${uniq.join(' ')}），不要自己编`
    : '聊天记录里还没有带 #id 的消息';
}

// 群公告/群简介里带的是 HTML 片段（实测 &nbsp; 一堆）：换行/空白还原成可读文本。
export function cleanHtmlText(value) {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// 从聊天记录里反查一个 QQ 号的最近昵称（表情回应用户列表等场景；查不到就回号码本身）。
export function recentNameOf(ctx, userId) {
  try {
    const rows = ctx.store?.recent?.(ctx.chatKey, { limit: 500 }) || [];
    const hit = rows.find((m) => String(m.senderId) === String(userId) && String(m.senderName || ''));
    // 显示名口径统一走 displayNameOf（备注优先）；拿不到近期发言就退回 QQ 号
    return displayNameOf(userId, hit ? String(hit.senderName) : '');
  } catch {
    return String(userId);
  }
}

// 需要数字 QQ 号但模型传了名字时，把当前会话真实可见的成员列出来，让它选一个。
export function memberHint(ctx) {
  const members = ctx.store.activeMembers(ctx.chatKey, 8);
  if (!members.length) return '当前没有可用的成员列表，请先等有群友发言后再试';
  // 昵称入库时未清洗（ingest 只清洗 text），工具结果会回传给模型 —— 显示名口径统一走
  // displayNameOf（备注优先 + 段头弱化）
  const lines = members.map((m) => `- ${displayNameOf(m.userId, m.name)}：${m.userId}`).join('\n');
  return `请从当前会话成员里选一个 QQ 号填进去：\n${lines}`;
}

export function hasParticipant(ctx, userId) {
  if (typeof ctx.store?.hasParticipant === 'function') {
    return ctx.store.hasParticipant(ctx.chatKey, userId);
  }
  return (ctx.store?.activeMembers?.(ctx.chatKey, 1000) || [])
    .some((member) => String(member.userId) === String(userId));
}

export function messageTargetError(ctx, { replyToMessageId, atUserId }) {
  const reply = normalizeMid(replyToMessageId);
  const at = normalizeMid(atUserId);
  if (reply && at) return 'replyToMessageId 和 atUserId 只能选择一个';
  if (reply) {
    if (!/^-?[1-9]\d*$/.test(reply)) {
      return `replyToMessageId 必须是聊天记录中的消息 id。${midHint(ctx)}`;
    }
    if (!modelVisible(ctx.store?.findByMid?.(ctx.chatKey, reply))) {
      return `当前会话找不到要引用的消息 ${reply}。${midHint(ctx)}`;
    }
  }
  if (at) {
    if (ctx.kind !== 'group') return '私聊不需要 atUserId';
    if (!/^\d{1,15}$/.test(at)) {
      return `atUserId 必须是当前群成员的数字 QQ 号。${memberHint(ctx)}`;
    }
    if (!hasParticipant(ctx, at)) {
      const looksLikeMessageId = modelVisible(ctx.store?.findByMid?.(ctx.chatKey, at));
      return `${at} 不是当前群中已出现的成员 QQ 号`
        + `${looksLikeMessageId ? '，它是消息 id；如需引用请改用 replyToMessageId' : ''}。${memberHint(ctx)}`;
    }
  }
  return '';
}

/**
 * send_message 的降级版目标解析：正文永远优先，非法引用/@ 只丢掉目标，不丢整条回复。
 * 同时给引用和 @ 时保留引用（引用更能表达"回的是哪条"），@ 目标不在历史发言者里时
 * 仍按数字 QQ 号发送 —— 比让模型整条重写更接近真实用户的行为。
 */
export function resolveMessageTarget(ctx, { replyToMessageId, atUserId } = {}) {
  const notes = [];
  let reply = normalizeMid(replyToMessageId);
  let at = normalizeMid(atUserId);
  if (reply && at) {
    at = null;
    notes.push('同时给了引用和 @，已保留引用、忽略 @');
  }
  if (reply) {
    const valid = /^-?[1-9]\d*$/.test(reply) && modelVisible(ctx.store?.findByMid?.(ctx.chatKey, reply));
    if (!valid) {
      reply = null;
      notes.push('引用目标无效，已按普通消息发送');
    }
  }
  if (at) {
    if (ctx.kind !== 'group') {
      at = null;
      notes.push('私聊不需要 @，已忽略');
    } else if (!/^\d{1,15}$/.test(at)) {
      at = null;
      notes.push('@ 目标不是 QQ 号，已忽略');
    } else if (!hasParticipant(ctx, at)) {
      const looksLikeMessageId = modelVisible(ctx.store?.findByMid?.(ctx.chatKey, at));
      if (looksLikeMessageId) {
        at = null;
        notes.push('@ 目标像消息 id，已忽略；如需引用请用 replyToMessageId');
      } else {
        notes.push('@ 目标不在最近发言者里，仍按 QQ 号发送');
      }
    }
  }
  return { replyToMessageId: reply, atUserId: at, note: notes.join('；') };
}
