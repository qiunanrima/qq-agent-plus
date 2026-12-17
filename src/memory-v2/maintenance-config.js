import { usageTiers } from './resource-ledger.js';

export const MAINTENANCE_DEFAULTS = Object.freeze({ intervalMs: 30000, idleMs: 300000,
  leaseMs: 30000, maxAttempts: 3, maxJobsPerTick: 2, retryBaseMs: 30000,
  maxSourceChars: 24000, maxOutputTokens: 2048, semanticDeduplication: false, semanticDedupBackend: 'api',
  dailyCaps: Object.freeze({ chat: 2000000, recall: 100000, direct: 100000,
    executor: 250000, extract: 50000, consolidate: 50000 }) });
const ranges = { intervalMs: [1000, 300000], idleMs: [0, 86400000], leaseMs: [100, 60000],
  maxAttempts: [1, 3], maxJobsPerTick: [1, 8], retryBaseMs: [1, 3600000],
  maxSourceChars: [256, 100000], maxOutputTokens: [128, 8192] };

export function normalizeMaintenanceConfig(raw = {}) {
  const fail = () => { throw Object.assign(new Error('Invalid memory-v2 maintenance configuration'),
    { code: 'INVALID_CONFIG', httpStatus: 400 }); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'semanticDeduplication') {
      if (typeof value !== 'boolean') fail();
    } else if (key === 'semanticDedupBackend') {
      if (!['api', 'codex', 'agy'].includes(value)) fail();
    } else if (key === 'dailyCaps') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
      for (const [tier, cap] of Object.entries(value)) {
        if (!usageTiers.includes(tier) || !Number.isSafeInteger(cap) || cap < 0) fail();
      }
    } else if (!Object.hasOwn(ranges, key) || !Number.isSafeInteger(value) || value < ranges[key][0] || value > ranges[key][1]) fail();
  }
  return { ...MAINTENANCE_DEFAULTS, ...raw, dailyCaps: { ...MAINTENANCE_DEFAULTS.dailyCaps, ...raw.dailyCaps } };
}
