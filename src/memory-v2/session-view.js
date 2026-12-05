// Private tool results and their generated text stay in the live turn only.
// Use a whitelist so new transcript fields cannot silently escape to archives.
export function memorySessionView(session) {
  if (!session?.privateContext) return session;
  const view = {};
  for (const key of ['id', 'chatKey', 'startedAt', 'endedAt', 'status', 'waitUntil',
    'model', 'vendor', 'rounds', 'promptChars', 'usage', 'webSearchCount',
    'contextTier', 'contextLimit', 'conversationMode']) {
    if (session[key] !== undefined) view[key] = session[key];
  }
  return { ...view, privateContext: true, trigger: [], triggerSummary: '私有上下文',
    activity: session.status === 'running' ? '正在处理私有上下文' : '',
    messages: [], inputMessages: [], injectedMessages: [], systemPrompt: '', userPrompt: '',
    sent: (session.sent || []).map(() => ({ privateContext: true })),
    finishReason: '正文仅在本轮使用', error: session.error ? 'PRIVATE_CONTEXT_ERROR' : null };
}
