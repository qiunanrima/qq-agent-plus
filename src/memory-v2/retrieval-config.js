export const RETRIEVAL_DEFAULTS = Object.freeze({ automaticEnabled: true, ftsEnabled: true, vectorsEnabled: false,
  batchSize: 16, maxBatchChars: 24000, timeoutMs: 5000, cacheTtlMs: 60000 });
const ranges = { batchSize: [1, 64], maxBatchChars: [16000, 100000], timeoutMs: [10, 60000], cacheTtlMs: [0, 300000] };

export function normalizeRetrievalConfig(raw = {}) {
  const fail = () => { throw Object.assign(new Error('Invalid memory-v2 retrieval configuration'),
    { code: 'INVALID_CONFIG', httpStatus: 400 }); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  for (const [key, value] of Object.entries(raw)) {
    if (['automaticEnabled', 'ftsEnabled', 'vectorsEnabled'].includes(key)) { if (typeof value !== 'boolean') fail(); }
    else if (!Object.hasOwn(ranges, key) || !Number.isSafeInteger(value) || value < ranges[key][0] || value > ranges[key][1]) fail();
  }
  return { ...RETRIEVAL_DEFAULTS, ...raw };
}
