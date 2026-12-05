function lifecycleDeadline(thread) {
  if (!thread) return 0;
  if (thread.state === 'rollover_armed') {
    return Number(thread.resumeArmedUntil) || Number(thread.expiresAt) || 0;
  }
  const deadlines = [
    Number(thread.idleDeadline) || 0,
    Number(thread.hardDeadline) || 0,
    Number(thread.expiresAt) || 0
  ].filter((value) => value > 0);
  return deadlines.length ? Math.min(...deadlines) : 0;
}

export function sessionLifecycleView(s, store, {
  now = Date.now(),
  threadCache = new Map()
} = {}) {
  if (s?.conversationMode !== 'lifecycle') return null;
  const chatKey = String(s.chatKey || '');
  const threadId = String(s.threadId || '');
  if (!threadId) {
    return {
      threadId: '',
      state: ['waiting', 'running'].includes(s.status) ? 'starting' : 'closed',
      disposition: '',
      openedAt: Number(s.threadOpenedAt) || 0,
      idleDeadline: 0,
      hardDeadline: 0,
      resumeArmedUntil: 0,
      expiresAt: 0,
      deadline: 0,
      remainingMs: 0,
      hardRemainingMs: 0,
      closeReason: String(s.threadCloseReason || ''),
      isCurrent: false
    };
  }

  let current = null;
  if (threadCache.has(chatKey)) {
    current = threadCache.get(chatKey);
  } else {
    current = store?.getConversationThread?.(chatKey, now) || null;
    threadCache.set(chatKey, current);
  }
  const isCurrent = current?.mode === 'lifecycle'
    && String(current.threadId || '') === threadId;
  const source = isCurrent ? current : {
    threadId,
    state: 'closed',
    disposition: '',
    openedAt: Number(s.threadOpenedAt) || 0,
    idleDeadline: Number(s.threadIdleDeadline) || 0,
    hardDeadline: Number(s.threadHardDeadline) || 0,
    resumeArmedUntil: Number(s.threadResumeArmedUntil) || 0,
    expiresAt: Number(s.threadExpiresAt) || 0,
    closeReason: String(s.threadCloseReason || '')
  };
  const deadline = isCurrent ? lifecycleDeadline(source) : 0;
  return {
    threadId,
    state: String(source.state || (isCurrent ? s.threadState : 'closed') || 'closed'),
    disposition: String(source.disposition || ''),
    openedAt: Number(source.openedAt) || 0,
    idleDeadline: Number(source.idleDeadline) || 0,
    hardDeadline: Number(source.hardDeadline) || 0,
    resumeArmedUntil: Number(source.resumeArmedUntil) || 0,
    expiresAt: Number(source.expiresAt) || 0,
    deadline,
    remainingMs: deadline ? Math.max(0, deadline - now) : 0,
    hardRemainingMs: isCurrent && Number(source.hardDeadline) > 0
      ? Math.max(0, Number(source.hardDeadline) - now)
      : 0,
    closeReason: String(source.closeReason || ''),
    isCurrent
  };
}
