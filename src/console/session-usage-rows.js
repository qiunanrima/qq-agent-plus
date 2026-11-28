import { shanghaiDayStart, todayKey } from '../core/util.js';
import { cachedTokensOfUsage } from '../llm/llm.js';
import { modelLabel, UNKNOWN_VENDOR } from '../pricing/model-prices.js';

/**
 * 解析时间范围参数。
 *   'today' → 今天 00:00 起
 *   '24h'   → 最近 24 小时（滚动窗口，可能跨天）
 *   '3'|'7'|'14'|'30' → 最近 N 个自然日
 */
export function resolveRange(raw) {
  const s = String(raw || '7').trim().toLowerCase();
  const now = Date.now();
  if (s === 'today') {
    return { mode: 'today', start: shanghaiDayStart(now), end: now, label: '今天' };
  }
  if (s === '24h') {
    return { mode: '24h', start: now - 24 * 60 * 60 * 1000, end: now, label: '最近 24 小时' };
  }
  if (s === 'all') {
    // 「全部」档：从最早记录算起（start=0 让文件预筛收下所有记录）。UI 的「全部」按钮
    // 此前落进下面的 Number('all')||7，标签和数据都变成"最近 7 天"（2026-10-12 审查）。
    return { mode: 'all', start: 0, end: now, label: '全部' };
  }
  const n = Math.min(30, Math.max(1, Number(s) || 7));
  // 按上海自然日：从 N-1 天前的 00:00 算起。
  return {
    mode: 'days',
    start: shanghaiDayStart(now) - (n - 1) * 24 * 60 * 60 * 1000,
    end: now,
    label: `最近 ${n} 天`
  };
}

/** 上海时区的 YYYY-MM-DD（用于按天分桶）。 */
export function dayKeyOf(ts) {
  return todayKey(ts);
}

/** 把一个 Session 展开为与用量页完全相同的逐调用计价行。 */
export function usageRowsForSession(s) {
  const started = Number(s?.startedAt) || 0;
  if (!started) return [];
  const base = {
    vendor: String(s.vendor || '').trim() || UNKNOWN_VENDOR,
    chatKey: String(s.chatKey || '(未知)'),
    sessionId: s.id
  };
  const calls = [];
  for (const m of (s.messages || [])) {
    const raw = m?.raw;
    if (!raw || typeof raw !== 'object') continue;
    const ru = raw.usage || {};
    const promptTokens = Number(ru.prompt_tokens) || 0;
    const completionTokens = Number(ru.completion_tokens) || 0;
    if (!promptTokens && !completionTokens) continue;
    calls.push({
      ...base,
      promptTokens,
      completionTokens,
      cachedTokens: cachedTokensOfUsage(ru),
      at: Number(raw.created) ? Number(raw.created) * 1000 : started,
      model: String(raw.model || s.model || '') || '(未知)',
      exact: true
    });
  }
  const rows = calls.length ? calls : (() => {
    const usage = s.usage || {};
    const promptTokens = Number(usage.promptTokens) || 0;
    const completionTokens = Number(usage.completionTokens) || 0;
    if (!promptTokens && !completionTokens) return [];
    return [{
      ...base,
      promptTokens,
      completionTokens,
      cachedTokens: Number(usage.cachedTokens) || 0,
      at: started,
      model: String(s.model || '') || '(未知)',
      exact: false
    }];
  })();
  return rows.map((row) => ({
    ...row,
    modelKey: modelLabel(row.vendor, row.model)
  }));
}
