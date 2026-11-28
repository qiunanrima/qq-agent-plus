import { normalizeMid } from '../tools/result-sanitize.js';

export function handoffParticipantIds(triggerEntries) {
  return [...new Set((triggerEntries || [])
    .filter((m) => !m?.self && m?.senderId !== null && m?.senderId !== undefined)
    .map((m) => String(m.senderId).trim())
    .filter(Boolean))];
}

export function cacheReport(response, session) {
  const usage = response.usage || {};
  const raw = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
  const input = Number(usage.prompt_tokens) || 0;
  const reported = raw != null && Number.isFinite(Number(raw)) && Number(raw) >= 0;
  const cachedTokens = reported ? Math.min(input, Number(raw)) : null;
  return {
    backend: response.backend || ({ 'codex-cli://local': 'codex', 'antigravity-cli://local': 'agy' }[response.originBaseUrl]) || 'api', model: response.model || session.model,
    conversationMode: session.conversationMode, cacheLayout: session.promptLayout, cacheReported: reported, cachedTokens,
    cacheHitRate: reported && input ? cachedTokens / input : null
  };
}

export function continuationParticipantIds(session, triggerEntries, store, chatKey) {
  const ids = [];
  for (const item of session?.messages || []) {
    const call = item?.toolCall;
    if (!call || call.isError || !['send_message', 'send_sticker', 'send_poke'].includes(call.name)) continue;
    // 与 tools 层的校验/发送同口径归一化：模型会把 '#42' 这种形态传进来，
    // 直接存进 participantIds 的话后续 `participants.has(senderId)` 永远不命中
    // （该人再发言就不会触发确定性续接；2026-09-29 审查）。
    const atUserId = normalizeMid(call.args?.atUserId ?? call.args?.targetUserId ?? '');
    if (atUserId) ids.push(atUserId);
    const replyId = call.args?.replyToMessageId;
    if (replyId !== undefined && replyId !== null && String(replyId).trim()) {
      const replied = store.findByMid?.(chatKey, replyId);
      if (replied?.senderId && !replied.self) ids.push(String(replied.senderId));
    }
  }
  if (!ids.length && session?.respondedToUserId) ids.push(session.respondedToUserId);
  if (!ids.length) {
    const speakers = new Set((triggerEntries || []).filter(m => !m.self && m.senderId).map(m => String(m.senderId)));
    if (speakers.size === 1) ids.push(...speakers);
  }
  return [...new Set(ids)].slice(0, 8);
}
