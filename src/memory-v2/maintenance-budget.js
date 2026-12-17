import { ResourceLedger, usageTiers } from './resource-ledger.js';
import { normalizeMaintenanceConfig } from './maintenance-config.js';
import { memoryError } from './store.js';

const identifier = value => typeof value === 'string' && /^[\w./:@+-]{1,160}$/u.test(value) ? value : 'unknown';
const cliOrigins = { 'antigravity-cli:': 'antigravityCli', 'codex-cli:': 'codexCli' };
const cliDefaultModels = { antigravityCli: 'antigravity-default', codexCli: 'codex-default' };
const textBudgetAuthority = Object.freeze({ antigravityCli: 'upstream', codexCli: 'upstream', default: 'local' });
export function resourceBucket({ originBaseUrl, baseUrl, provider, model } = {}) {
  let endpoint = '';
  try {
    const url = new URL(originBaseUrl || baseUrl);
    endpoint = cliOrigins[url.protocol] || url.host;
  } catch { /* No endpoint was reported. */ }
  const selectedProvider = identifier(endpoint || provider);
  return { provider: selectedProvider, model: identifier(model || cliDefaultModels[selectedProvider]) };
}

export function textTokenCap(request, localCap) {
  return Object.hasOwn(cliDefaultModels, resourceBucket(request).provider) ? null : localCap;
}

// Estimates are admission reservations only. Missing/invalid provider usage
// remains reserved (including after timeout/crash), never reported as zero use.
export function providerUsage(response) {
  const usage = response?.usage;
  if (!usage || response.usageUnavailable || response.usage_unavailable || response.raw?.usageUnavailable || response.raw?.usage_unavailable) return null;
  const normalized = usage.input !== undefined;
  const input = normalized ? usage.input : usage.prompt_tokens;
  const output = normalized ? usage.output : usage.completion_tokens;
  const cached = normalized ? usage.cached ?? 0
    : usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? 0;
  if (![input, output, cached].every(n => Number.isSafeInteger(n) && n >= 0) || cached > input) return null;
  if (usage.embeddings !== undefined && (!Number.isSafeInteger(usage.embeddings) || usage.embeddings < 0)) return null;
  return { input, output, cached, ...(usage.embeddings === undefined ? {} : { embeddings: usage.embeddings }) };
}

export function resourceStatus(config = {}, now = Date.now(), buckets = []) {
  const day = new Date(now).toISOString().slice(0, 10);
  const caps = normalizeMaintenanceConfig(config).dailyCaps;
  return { day, cachedInputIsSubset: true, unknownUsage: 'retained-reservation', textBudgetAuthority,
    workloads: usageTiers.map(tier => ({ tier, capPerProviderModel: caps[tier],
      buckets: buckets.filter(bucket => bucket.tier === tier) })) };
}

export class MaintenanceBudget {
  constructor(store, { config = () => ({}), now = store.now } = {}) {
    this.ledger = new ResourceLedger(store.db); this.config = config; this.now = now;
    this.lastError = '';
  }
  async runModel(request, complete) {
    const { tier, messages = [], tools = null, maxTokens = 4096 } = request;
    if (!usageTiers.includes(tier)) throw memoryError('INVALID_WORKLOAD');
    const settings = normalizeMaintenanceConfig(this.config());
    const bucket = resourceBucket(request);
    const tokens = Buffer.byteLength(JSON.stringify({ messages, tools }), 'utf8') + (maxTokens || 4096) + 256;
    let id;
    // CLI subscriptions own their token quota and may never report usage (ACP).
    // Retain unknown reservations, including existing ones, without using them
    // to block CLI work. API text and all embedding calls keep local admission.
    const cap = textTokenCap(request, settings.dailyCaps[tier]);
    try { id = this.ledger.reserve({ ...bucket, tier, tokens, cap, now: this.now() }); }
    catch { this.lastError = 'ACCOUNTING_UNAVAILABLE'; throw memoryError(this.lastError); }
    if (!id) throw memoryError('BUDGET_EXHAUSTED');
    // The promise continues to account a late response even if its consumer has
    // timed out or been disabled. No content is retained in the ledger.
    const response = await complete();
    const actual = providerUsage(response);
    if (actual) {
      // An already-incurred request must not be retried because settlement
      // failed. Its durable reservation remains outstanding for reconciliation.
      try {
        this.ledger.settle(id, { ...actual, ...resourceBucket({ ...bucket, ...response, model: response.model || bucket.model }) });
        this.lastError = '';
      } catch { this.lastError = 'ACCOUNTING_UNAVAILABLE'; }
    }
    return response;
  }
  async runEmbedding({ tier, provider, model, texts }, complete) {
    if (!['recall', 'consolidate'].includes(tier) || !Array.isArray(texts)) throw memoryError('INVALID_WORKLOAD');
    const bucket = resourceBucket({ provider, model }), settings = normalizeMaintenanceConfig(this.config());
    let id;
    try { id = this.ledger.reserve({ ...bucket, tier, tokens: Buffer.byteLength(JSON.stringify(texts), 'utf8') + 256,
      cap: settings.dailyCaps[tier], now: this.now() }); }
    catch { this.lastError = 'ACCOUNTING_UNAVAILABLE'; throw memoryError(this.lastError); }
    if (!id) throw memoryError('BUDGET_EXHAUSTED');
    // Unknown/failed/late calls retain their admission reservation. Count calls
    // separately from tokens and account late usage without retrying the call.
    try { this.ledger.embeddingAttempt(id); }
    catch { this.lastError = 'ACCOUNTING_UNAVAILABLE'; throw memoryError(this.lastError); }
    const response = await complete();
    const input = response?.usage?.prompt_tokens ?? response?.usage?.total_tokens;
    if (Number.isSafeInteger(input) && input >= 0) {
      try { this.ledger.settle(id, { input, output: 0, embeddings: 1 }); this.lastError = ''; }
      catch { this.lastError = 'ACCOUNTING_UNAVAILABLE'; }
    }
    return response;
  }
  operation(tier) {
    if (!usageTiers.includes(tier)) throw memoryError('INVALID_WORKLOAD');
    // Deterministic work (especially deletion/reminders) never needs model quota.
    try {
      const id = this.ledger.reserve({ tier, provider: 'local', model: 'none', tokens: 0,
        cap: Number.MAX_SAFE_INTEGER, now: this.now() });
      this.ledger.settle(id, { input: 0, output: 0 });
    } catch { this.lastError = 'ACCOUNTING_UNAVAILABLE'; }
  }
  status() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    return { ...resourceStatus(this.config(), this.now(), this.ledger.totals(day)), errorCode: this.lastError };
  }
}
