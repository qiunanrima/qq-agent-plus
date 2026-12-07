import { createHash } from 'node:crypto';
import { safeFetchRequest } from '../llm/safe-fetch.js';
import { createEmbeddingAdapter } from './embeddings.js';
import { embeddingConfigured, normalizeEmbeddingConfig } from './embedding-config.js';

const fail = () => { throw Object.assign(new Error('Embedding service unavailable'), { code: 'EMBEDDING_UNAVAILABLE' }); };

// Lazily resolved snapshots let retrieval invalidate caches and reject in-flight
// results when an operator changes endpoint, model, version or credentials.
export function createConfiguredEmbeddingResolver(getConfig) {
  let signature = '', adapter = null;
  return () => {
    const memory = getConfig().memoryV2 || {};
    const config = normalizeEmbeddingConfig(memory.embedding);
    const next = JSON.stringify(config);
    if (next === signature) return adapter;
    signature = next;
    adapter = null;
    if (!embeddingConfigured(config)) return null;
    // The endpoint and actual model participate in index identity even if the
    // operator reuses a human version label. Credentials never enter the index.
    const provider = 'openai-compatible:' + createHash('sha256')
      .update(JSON.stringify([config.endpoint, config.model])).digest('hex').slice(0, 32);
    adapter = createEmbeddingAdapter({ provider, modelVersion: config.modelVersion || config.model,
      dimensions: config.dimensions, embed: async ({ texts, signal }) => {
        const current = () => {
          const live = getConfig().memoryV2 || {};
          if (!live.enabled || !live.retrieval?.vectorsEnabled
            || JSON.stringify(normalizeEmbeddingConfig(live.embedding)) !== next) fail();
          signal?.throwIfAborted();
        };
        current();
        const input = { model: config.model, input: texts, encoding_format: 'float',
          ...(config.sendDimensions ? { dimensions: config.dimensions } : {}) };
        const headers = { 'content-type': 'application/json', accept: 'application/json' };
        if (config.apiKey && config.apiKeyEndpoint === config.endpoint) headers.authorization = `Bearer ${config.apiKey}`;
        const response = await safeFetchRequest(config.endpoint, { method: 'POST', body: JSON.stringify(input), headers,
          allowPrivate: config.allowPrivate, allowFakeIpDns: false, maxBytes: 8 * 1024 * 1024,
          redirect: 'manual', signal: signal || AbortSignal.timeout(5000) });
        current();
        if (response.statusCode !== 200 || response.truncated) fail();
        let data;
        try { data = JSON.parse(response.body); } catch { fail(); }
        if (!Array.isArray(data.data) || data.data.length !== texts.length) fail();
        const vectors = Array(texts.length), seen = new Set();
        for (const item of data.data) {
          if (!Number.isSafeInteger(item?.index) || item.index < 0 || item.index >= texts.length || seen.has(item.index)) fail();
          seen.add(item.index); vectors[item.index] = item.embedding;
        }
        const tokens = data.usage?.prompt_tokens;
        return { vectors, ...(Number.isSafeInteger(tokens) && tokens >= 0 ? { usage: { prompt_tokens: tokens } } : {}) };
      } });
    return adapter;
  };
}
