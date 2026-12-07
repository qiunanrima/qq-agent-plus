// Feature-owned schema. No network, filesystem or credential discovery.
export const EMBEDDING_DEFAULTS = Object.freeze({ endpoint: '', apiKey: '', apiKeyEndpoint: '',
  model: '', modelVersion: '', dimensions: 0, allowPrivate: false, sendDimensions: false });
const fail = () => { throw Object.assign(new Error('Invalid memory-v2 embedding configuration'),
  { code: 'INVALID_CONFIG', httpStatus: 400 }); };

export function embeddingEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\p{C}]/u.test(value)) fail();
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { fail(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) fail();
  url.pathname = url.pathname.replace(/\/+$/u, '');
  if (!url.pathname.endsWith('/embeddings')) url.pathname += '/embeddings';
  return url.toString();
}

export function normalizeEmbeddingConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  const config = { ...EMBEDDING_DEFAULTS };
  for (const [key, value] of Object.entries(raw)) {
    if (['hasApiKey', 'hasApiKeyEndpoint'].includes(key) && typeof value === 'boolean') continue;
    if (!Object.hasOwn(config, key)) fail();
    if (['allowPrivate', 'sendDimensions'].includes(key)) { if (typeof value !== 'boolean') fail(); }
    else if (key === 'dimensions') { if (!Number.isSafeInteger(value) || value < 0 || value > 4096) fail(); }
    else if (key === 'endpoint' || key === 'apiKeyEndpoint') { config[key] = embeddingEndpoint(value); continue; }
    else if (key === 'apiKey') { if (typeof value !== 'string' || value.length > 4096 || /[\s\p{C}]/u.test(value)) fail(); }
    else if (typeof value !== 'string' || value && !/^[\w./:@+-]{1,160}$/u.test(value)) fail();
    config[key] = value;
  }
  return config;
}

export function embeddingConfigured(config) {
  return Boolean(config.endpoint && config.model && config.dimensions > 0);
}

// Every write path (including console __replace__) binds a newly entered key
// to the exact endpoint. Empty/masked inputs preserve it; clearing is explicit.
export function prepareEmbeddingPatch(body, previous = {}) {
  if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'embedding')) return;
  const raw = body.embedding;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  const replacement = Object.hasOwn(raw, '__replace__');
  const submitted = replacement ? raw.__replace__ : raw;
  if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) fail();
  const patch = { ...submitted }, old = normalizeEmbeddingConfig(previous);
  const clear = patch.clearApiKey === true;
  if (Object.hasOwn(patch, 'clearApiKey') && typeof patch.clearApiKey !== 'boolean') fail();
  delete patch.clearApiKey; delete patch.apiKeyEndpoint;
  delete patch.hasApiKey; delete patch.hasApiKeyEndpoint;
  const endpoint = embeddingEndpoint(patch.endpoint ?? (replacement ? '' : old.endpoint));
  const key = patch.apiKey;
  if (key !== undefined && typeof key !== 'string') fail();
  const entered = key && key !== '******';
  patch.apiKey = clear ? '' : entered ? key : endpoint === old.apiKeyEndpoint ? old.apiKey : '';
  patch.apiKeyEndpoint = patch.apiKey ? endpoint : '';
  const next = normalizeEmbeddingConfig({ ...(replacement ? {} : old), ...patch, endpoint });
  body.embedding = replacement ? { __replace__: next } : next;
}

export function embeddingServiceStatus(raw, { enabled = false, vectorsEnabled = false, errorCode = '' } = {}) {
  const config = normalizeEmbeddingConfig(raw);
  const configured = embeddingConfigured(config);
  return { configured, vectorsEnabled: vectorsEnabled === true,
    state: !configured ? 'unconfigured' : !enabled || !vectorsEnabled ? 'disabled' : errorCode ? 'unavailable' : 'configured',
    endpoint: config.endpoint, model: config.model, modelVersion: config.modelVersion || config.model,
    dimensions: config.dimensions, hasApiKey: Boolean(config.apiKey && config.apiKeyEndpoint === config.endpoint), errorCode };
}
