// No transport or host credentials here. Hosts may inject a local or remote
// implementation; merely importing/enabling memory never invokes a provider.
const fail = code => { throw Object.assign(new Error(`memory-v2: ${code}`), { code }); };
export function validateVector(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length !== dimensions || vector.some(x => typeof x !== 'number' || !Number.isFinite(x))) fail('INVALID_EMBEDDING');
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm <= 0) fail('INVALID_EMBEDDING');
  return vector.map(x => x / norm);
}

export function createEmbeddingAdapter({ modelVersion, dimensions, provider = 'local', embed } = {}) {
  if (![modelVersion, provider].every(x => typeof x === 'string' && /^[\w./:@+-]{1,160}$/u.test(x))
    || !Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 4096 || typeof embed !== 'function') fail('INVALID_EMBEDDING_ADAPTER');
  return Object.freeze({ modelVersion, dimensions, provider,
    async encode(texts, context) {
      if (!Array.isArray(texts) || !texts.length || texts.length > 64
        || texts.some(x => typeof x !== 'string' || !x.trim() || x.length > 16000)) fail('INVALID_EMBEDDING_INPUT');
      context.signal?.throwIfAborted();
      let response;
      try { response = await embed({ ...context, texts: texts.slice(), modelVersion, dimensions }); }
      catch { fail('EMBEDDING_UNAVAILABLE'); }
      if (!response || !Array.isArray(response.vectors) || response.vectors.length !== texts.length) fail('INVALID_EMBEDDING');
      return { vectors: response.vectors.map(vector => validateVector(vector, dimensions)), usage: response.usage };
    } });
}
