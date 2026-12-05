// Owned by memory-v2. No config, filesystem or runtime imports here.
export const MEMORY_V2_DEFAULTS = Object.freeze({ enabled: false, graduated: false });

export function normalizeMemoryV2Config(raw, { strict = false } = {}) {
  if (strict && (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['enabled', 'graduated'].includes(key))
    || Object.values(raw).some(value => typeof value !== 'boolean'))) {
    throw Object.assign(new Error('memoryV2 only accepts boolean enabled/graduated'), { httpStatus: 400 });
  }
  return { enabled: raw?.enabled === true, graduated: raw?.graduated === true };
}
