// Owned by memory-v2. No config, filesystem or runtime imports here.
import { normalizeMaintenanceConfig } from './maintenance-config.js';
import { normalizeWorkConfig } from './work-config.js';
import { normalizeRetrievalConfig } from './retrieval-config.js';
import { normalizeEmbeddingConfig } from './embedding-config.js';
export const MEMORY_V2_DEFAULTS = Object.freeze({ enabled: false, graduated: false });
export const EVOLUTION_HOST_DEFAULTS = Object.freeze({ enabled: false, crossScopeEnabled: false,
  proceduresEnabled: false, maxContextChars: 800 });

export function normalizeEvolutionHostConfig(raw = {}) {
  const invalid = !raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !Object.hasOwn(EVOLUTION_HOST_DEFAULTS, key))
    || ['enabled', 'crossScopeEnabled', 'proceduresEnabled'].some(key => Object.hasOwn(raw, key) && typeof raw[key] !== 'boolean')
    || (Object.hasOwn(raw, 'maxContextChars') && (!Number.isSafeInteger(raw.maxContextChars)
      || raw.maxContextChars < 0 || raw.maxContextChars > 1600));
  if (invalid) throw Object.assign(new Error('Invalid memoryV2 evolution configuration'), { code: 'INVALID_CONFIG', httpStatus: 400 });
  return { ...EVOLUTION_HOST_DEFAULTS, ...raw };
}

export function normalizeMemoryV2Config(raw, { strict = false } = {}) {
  if (strict && (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['enabled', 'graduated', 'evolution', 'maintenance', 'work', 'retrieval', 'embedding'].includes(key))
    || ['enabled', 'graduated'].some(key => Object.hasOwn(raw, key) && typeof raw[key] !== 'boolean'))) {
    throw Object.assign(new Error('memoryV2 only accepts boolean enabled/graduated'), { httpStatus: 400 });
  }
  return { enabled: raw?.enabled === true, graduated: raw?.graduated === true,
    ...(Object.hasOwn(raw || {}, 'evolution') ? { evolution: normalizeEvolutionHostConfig(raw.evolution) } : {}),
    ...(Object.hasOwn(raw || {}, 'maintenance') ? { maintenance: normalizeMaintenanceConfig(raw.maintenance) } : {}),
    ...(Object.hasOwn(raw || {}, 'work') ? { work: normalizeWorkConfig(raw.work) } : {}),
    ...(Object.hasOwn(raw || {}, 'retrieval') ? { retrieval: normalizeRetrievalConfig(raw.retrieval) } : {}),
    ...(Object.hasOwn(raw || {}, 'embedding') ? { embedding: normalizeEmbeddingConfig(raw.embedding) } : {}) };
}
