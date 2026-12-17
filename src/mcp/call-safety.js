// MCP owns call identity; persistence/reconciliation belongs to the injected EffectLedger.
import { createHash } from 'node:crypto';

export const MCP_EFFECT_KIND = 'mcp-tool-call';

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function mcpToolSafety(tool) {
  if (tool?.annotations?.readOnlyHint === true) return 'read-only';
  if (tool?.annotations?.idempotentHint === true) return 'idempotent-write';
  return 'write'; // Missing hints are the MCP destructive/non-idempotent default.
}

export function snapshotMcpCall(server, tool, args) {
  // Snapshot the exact JSON value sent so later caller mutation cannot change the guarded call.
  const argumentsValue = JSON.parse(JSON.stringify(args));
  if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    throw new Error('MCP arguments 必须是 JSON 对象');
  }
  const key = createHash('sha256').update(canonical([String(server), String(tool), argumentsValue])).digest('hex');
  return { key, args: argumentsValue };
}
