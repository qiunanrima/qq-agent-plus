import { fail } from './work-common.js';

export const WORK_DEFAULTS = Object.freeze({ enabled: false, projectsEnabled: true,
  triggersEnabled: true, executorEnabled: true, maxRunMs: 120000 });

export function normalizeWorkConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !Object.hasOwn(WORK_DEFAULTS, key))) fail('INVALID_CONFIG');
  for (const key of ['enabled', 'projectsEnabled', 'triggersEnabled', 'executorEnabled']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') fail('INVALID_CONFIG');
  }
  if (raw.maxRunMs !== undefined && (!Number.isSafeInteger(raw.maxRunMs) || raw.maxRunMs < 1000 || raw.maxRunMs > 600000)) fail('INVALID_CONFIG');
  return { ...WORK_DEFAULTS, ...raw };
}
