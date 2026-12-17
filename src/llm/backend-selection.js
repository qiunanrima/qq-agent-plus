// Pure routing shared by completions and resource admission. A dedicated text
// model or a purpose is not permission to bypass the selected CLI backend.
export function selectCompletionBackend(config, args = {}) {
  if (args.completionBackend) {
    if (!['agy', 'codex', 'api'].includes(args.completionBackend)) throw new Error('Invalid completion backend');
    return args.completionBackend;
  }
  if (config?.codexCli?.enabled === true) return 'codex';
  if (config?.antigravityCli?.enabled === true) return 'agy';
  return 'api';
}

export function completionDescriptor(config, args = {}) {
  const backend = selectCompletionBackend(config, args);
  if (backend !== 'api') {
    const provider = backend === 'agy' ? 'antigravityCli' : 'codexCli';
    return { provider, model: config?.[provider]?.model || (backend === 'agy' ? 'antigravity-default' : 'codex-default'), baseUrl: '' };
  }
  const api = args.overrides || config?.api || {};
  return { provider: api.provider || 'api', model: api.model || '', baseUrl: api.baseUrl || '' };
}
