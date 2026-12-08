// Synthetic audit snapshots shared by DOM and real-browser tests. No backend,
// account, configuration or model request is needed to construct these records.
export const topicHistoryText = 'SYNTHETIC_TOPIC_HISTORY：甲说周六去公园，乙问几点，甲答上午九点。';
export const continuationText = 'SYNTHETIC_LIFECYCLE_HISTORY：上一生命周期已确认集合地点。';
export const privateTexts = ['SYNTHETIC_PRIVATE_TOPIC', 'SYNTHETIC_PRIVATE_CONTINUATION', 'SYNTHETIC_PRIVATE_REASONING'];

export function sessionHistoryFixtures() {
  const base = {
    status: 'done', conversationMode: 'lifecycle', threadState: 'closed',
    model: 'synthetic-audit-model', rounds: 1,
    startedAt: Date.UTC(2026, 11, 8, 1), endedAt: Date.UTC(2026, 11, 8, 1, 1),
    inputRound: 1, inputTools: [], messages: [], sent: [],
    usage: { calls: 1, promptTokens: 100, completionTokens: 10, totalTokens: 110 }
  };
  const topic = {
    ...base, id: 'history-topic', chatKey: 'group:91001', trigger: '合成话题历史',
    promptHistoryCount: 3, pastStateCount: 7, injectedMessages: [],
    inputMessages: [{ role: 'system', content: '合成系统提示' }, { role: 'user', content: topicHistoryText }]
  };
  const continuation = {
    ...base, id: 'history-continuation', chatKey: 'group:91002', trigger: '合成生命周期续接',
    promptHistoryCount: 3, pastStateCount: 7,
    injectedMessages: [{ role: 'user', content: continuationText }, { role: 'assistant', content: '合成上一轮回复' }],
    inputMessages: [{ role: 'system', content: '合成系统提示' },
      { role: 'user', content: continuationText }, { role: 'assistant', content: '合成上一轮回复' },
      { role: 'user', content: topicHistoryText }]
  };
  const legacy = {
    ...base, id: 'history-legacy', chatKey: 'group:91003', trigger: '合成旧会话',
    pastStateCount: 9, injectedMessages: [],
    inputMessages: [{ role: 'user', content: topicHistoryText }]
  };
  const privateSession = {
    ...base, id: 'history-private', chatKey: 'private:91004', trigger: '合成私有会话',
    privateContext: true, promptHistoryCount: 5, pastStateCount: 8,
    // Deliberately provide body sentinels to exercise the inspector's hiding
    // branch even if an older/synthetic API supplies unredacted audit fields.
    injectedMessages: [{ role: 'user', content: privateTexts[1] }],
    inputMessages: [{ role: 'user', content: privateTexts[0] }],
    messages: [{ role: 'assistant', reasoning_content: privateTexts[2] }]
  };
  return { topic, continuation, legacy, privateSession };
}
