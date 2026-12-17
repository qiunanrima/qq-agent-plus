// All credentials are synthetic; the config route runs in-process and audio uses fake fetch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const tempBase = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode') : os.tmpdir();
fs.mkdirSync(tempBase, { recursive: true });
const root = fs.mkdtempSync(path.join(tempBase, 'tts-custom-key-host-'));
process.env.QQ_AGENT_DATA_DIR = root;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Real network is forbidden in this test'); };
after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(root, { recursive: true, force: true });
});

const { updateConfig, getConfig } = await import('../src/core/config.js');
const { registerConfigRoutes } = await import('../src/console/routes/config.js');
const { synthesizeSpeech } = await import('../src/llm/tts.js');
const { ttsKeyFor, ttsKeyServices, ttsEndpointHost } = await import('../src/llm/tts-presets.js');
const { sanitizeConfigSecrets } = await import('../src/core/secret-keys.js');

const A = 'https://gateway-a.example/v1';
const B = 'https://gateway-b.example/v1';
const KEY_A = 'synthetic-tts-key-A';
const KEY_B = 'synthetic-tts-key-B';
const baseConfig = { enabled: true, provider: 'openai', baseUrl: A, model: 'fake-tts', voice: 'alloy' };
const noop = () => {};
const handlers = new Map();
registerConfigRoutes({ add: (method, route, handler) => handlers.set(`${method} ${route}`, handler) }, {
  json: (_res, status, body) => ({ status, body }), readBody: async (req) => structuredClone(req.body),
  getConfig, updateConfig, auditWrite: noop, emit: noop, log: noop,
  store: { listChats: () => [], setMaxPerChat: noop, setSynchronous: noop },
  orchestrator: {}, sessions: { setPersistIntervalMs: noop, setStoragePolicy: noop },
  mcpManager: {}, pluginRegistry: {}, dailyMoments: {}, lifeFeed: {}, qzoneInteractions: {},
  groupDigest: {}, adminBriefing: {}, safeConfigWithAsrStatus: sanitizeConfigSecrets,
  syncIncidentPilot: noop, syncIdentityPilot: noop, syncSlangPilot: noop,
  getConfigConflict: () => null, getBoundServerHost: () => '127.0.0.1', dataDir: root,
  configLog: noop, mcpLog: noop, stableJson: JSON.stringify
});

function seed(tts) {
  updateConfig({ tts: { __replace__: { ...baseConfig, ...tts } } });
}

async function save(tts, replace = false) {
  const result = await handlers.get('POST /api/config')({
    url: '/api/config', body: { tts: replace ? { __replace__: tts } : tts }
  }, {});
  assert.equal(result.status, 200);
  assert.equal(JSON.stringify(result.body).includes(KEY_A), false);
  assert.equal(JSON.stringify(result.body).includes(KEY_B), false);
  return getConfig().tts;
}

async function actualAuth(cfg = getConfig().tts) {
  const calls = [];
  await synthesizeSpeech({
    cfg, text: 'synthetic test',
    fetchFn: async (url, req) => {
      calls.push({ url, auth: req.headers.authorization });
      return new Response(Buffer.from('ID3fake'), { status: 200 });
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${cfg.baseUrl.replace(/\/+$/, '')}/audio/speech`);
  return calls[0].auth;
}

for (const replace of [false, true]) {
  for (const mask of ['', '******']) {
    test(`legacy custom map stays with A when switching to B (replace=${replace}, mask=${Boolean(mask)})`, async () => {
      seed({ keys: { custom: KEY_A }, apiKey: KEY_A, apiKeyService: 'custom' });
      assert.equal(await actualAuth(), `Bearer ${KEY_A}`, 'existing legacy setup still works');
      const next = await save({ ...baseConfig, baseUrl: B, service: 'custom', apiKeyInput: mask,
        apiKey: mask, customKeyHost: 'gateway-b.example', apiKeyHost: 'gateway-b.example',
        keys: { custom: KEY_B } }, replace);
      assert.equal(next.customKeyHost, 'gateway-a.example');
      assert.equal(next.apiKeyHost, 'gateway-a.example');
      assert.equal(next.keys.custom, KEY_A, 'client cannot replace the stored key map');
      assert.equal(ttsKeyFor(next), '');
      assert.equal(ttsKeyServices(next).includes('custom'), false);
      assert.equal(await actualAuth(), undefined, 'B receives no Authorization');
      await save({ baseUrl: A, apiKeyInput: '******' });
      assert.equal(await actualAuth(), `Bearer ${KEY_A}`, 'returning to A preserves its key');
    });
  }
}

test('legacy single custom key is pinned before changing host, including without service hint', async () => {
  seed({ apiKey: KEY_A, keys: {} });
  await save({ baseUrl: B, apiKey: '******' });
  assert.equal(getConfig().tts.apiKeyHost, 'gateway-a.example');
  assert.equal(await actualAuth(), undefined);
  await save({ baseUrl: A });
  assert.equal(await actualAuth(), `Bearer ${KEY_A}`);
});

test('legacy map-only custom keys migrate and remain usable on the original host', async () => {
  seed({ keys: { custom: KEY_A }, apiKey: '' });
  assert.equal(await actualAuth(), `Bearer ${KEY_A}`);
  await save({ baseUrl: B, apiKeyInput: '' });
  assert.equal(await actualAuth(), undefined);
  await save({ baseUrl: A, apiKeyInput: '******' });
  assert.equal(await actualAuth(), `Bearer ${KEY_A}`);
});

test('same host path edits and normalized default port preserve custom keys; different ports do not', async () => {
  seed({ keys: { custom: KEY_A }, apiKey: KEY_A });
  await save({ baseUrl: 'https://GATEWAY-A.example:443/another/api/', apiKeyInput: '******' });
  assert.equal(await actualAuth(), `Bearer ${KEY_A}`);
  assert.equal(ttsEndpointHost('https://GATEWAY-A.example:443/another/api/'), 'gateway-a.example');
  assert.equal(await actualAuth({ ...getConfig().tts, baseUrl: 'https://gateway-a.example:8443/v1' }), undefined);
  assert.equal(await actualAuth({ ...getConfig().tts, baseUrl: B }), undefined,
    'runtime resolution also checks host independently of save');
});

for (const field of ['apiKeyInput', 'apiKey']) {
  test(`explicit ${field} can bind a new key to B`, async () => {
    seed({ keys: { custom: KEY_A }, apiKey: KEY_A });
    const next = await save({ baseUrl: B, [field]: KEY_B, customKeyHost: 'forged.example', apiKeyHost: 'forged.example' });
    assert.equal(next.customKeyHost, 'gateway-b.example');
    assert.equal(next.apiKeyHost, 'gateway-b.example');
    assert.equal(next.apiKeyService, 'custom');
    assert.equal(next.keys.custom, KEY_B);
    assert.equal(await actualAuth(), `Bearer ${KEY_B}`);
    assert.equal(await actualAuth({ ...next, baseUrl: A }), undefined);
  });
}

test('an inactive legacy custom map has unknown host and cannot be claimed by switching to B', async () => {
  seed({ baseUrl: 'https://api.openai.com/v1', keys: { custom: KEY_A }, apiKey: '', apiKeyService: '' });
  await save({ baseUrl: B, service: 'custom', apiKeyInput: '******' });
  assert.equal(getConfig().tts.customKeyHost, '');
  assert.equal(await actualAuth(), undefined);
  await save({ baseUrl: A });
  assert.equal(await actualAuth(), undefined, 'unknown ownership remains unknown after another save');
});

test('legacy custom single key is archived under its old host when switching to a preset with a new key', async () => {
  seed({ apiKey: KEY_A, keys: {} });
  await save({ baseUrl: 'https://api.openai.com/v1', service: 'openai', apiKeyInput: KEY_B });
  assert.equal(getConfig().tts.keys.custom, KEY_A);
  assert.equal(await actualAuth(), `Bearer ${KEY_B}`);
  await save({ baseUrl: B, service: 'custom', apiKeyInput: '' });
  assert.equal(await actualAuth(), undefined);
  await save({ baseUrl: A, service: 'custom', apiKeyInput: '' });
  assert.equal(await actualAuth(), `Bearer ${KEY_A}`);
});

test('keys entered with an empty base URL stay stored but cannot acquire a host from a later blank save', async () => {
  seed({ keys: {}, apiKey: '' });
  await save({ baseUrl: '', service: 'custom', apiKeyInput: KEY_A });
  assert.equal(getConfig().tts.keys.custom, KEY_A);
  await save({ baseUrl: B, service: 'custom', apiKeyInput: '' });
  assert.equal(await actualAuth(), undefined);
});
