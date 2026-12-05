import { cachedTokensOfUsage } from '../llm/llm.js';
import { modelLabel, UNKNOWN_VENDOR } from '../pricing/model-prices.js';

/** Session 详情与用量页使用同一个计价函数。 */
export function buildSessionMetrics(s, priceRows) {
  const usage = s?.usage || {};
  const calls = Array.isArray(s?.callUsage) ? s.callUsage : [];
  const promptTokens = Number(usage.promptTokens) || 0;
  const completionTokens = Number(usage.completionTokens) || 0;
  const cachedTokens = Math.min(promptTokens, Number(usage.cachedTokens) || 0);
  const first = calls[0] || {};
  const firstPromptTokens = Number(first.promptTokens) || 0;
  const firstCachedTokens = Math.min(
    firstPromptTokens,
    Number(first.cachedTokens) || 0
  );
  const priced = priceRows(usageRowsForSession(s));
  return {
    modelCalls: Number(usage.calls) || calls.length,
    firstCallCacheHitRate: firstPromptTokens ? firstCachedTokens / firstPromptTokens : 0,
    cacheHitRate: promptTokens ? cachedTokens / promptTokens : 0,
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: Number(usage.totalTokens) || promptTokens + completionTokens,
    toolCalls: (s?.messages || []).filter((message) => message?.toolCall).length,
    webSearchCount: Number(s?.webSearchCount) || 0,
    estimatedCost: priced.cost,
    costBreakdown: priced.breakdown,
    exactCostCalls: priced.exactCalls,
    unpricedCalls: priced.unpricedCalls || 0,
    // 包月/本地也要带给会话上下文面板：只有 unpriced 会漏掉"这次是按月付/不计费"
    flatCalls: priced.flatCalls || 0,
    localCalls: priced.localCalls || 0
  };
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
