import { createHash, randomUUID } from 'node:crypto';
import { memoryError } from './store.js';
import { redactText } from '../core/redact.js';
import { redactSecretFields } from '../core/secret-keys.js';

export const fail = code => { throw memoryError(code); };
export const id = () => randomUUID();
export function object(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) fail('INVALID_INPUT');
  return value;
}
export function text(value, max = 1000, empty = false) {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max
    || /[\u0000-\u0008]/u.test(value)) fail('INVALID_INPUT');
  if (/\b(?:Bearer\s+\S+|sk-[a-z0-9_-]{12,}|(?:api[_ -]?key|password|access[_ -]?token|authorization)\s*[:=]\s*\S+)/iu.test(value)) fail('SENSITIVE_CONTENT');
  if (redactText(value, value.length) !== value.trim()) fail('SENSITIVE_CONTENT');
  return value.trim();
}
export const identifier = value => text(value, 160);
export function integer(value, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) fail('INVALID_INPUT');
  return value;
}
export function sync(value) { if (value?.then) fail('ASYNC_ADAPTER'); return value; }
export function json(value, max = 8000) {
  const encoded = JSON.stringify(value, (_key, item) => {
    if (typeof item === 'string') text(item, max, true);
    return item;
  });
  if (typeof encoded !== 'string' || encoded.length > max) fail('INVALID_INPUT');
  // Structured task/decision keys are identifiers. Apply the shared field
  // policy before serialization so the log redactor's broad "key" rule cannot
  // mistake every step key for a credential.
  if (JSON.stringify(redactSecretFields(value)) !== encoded) fail('SENSITIVE_CONTENT');
  return encoded;
}
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const parsed = value => JSON.parse(value);
export const terminal = status => ['completed', 'failed', 'canceled', 'expired'].includes(status);
export function receipt(value) {
  object(value, ['id', 'summary', 'artifacts']);
  if (value.artifacts !== undefined && (!Array.isArray(value.artifacts) || value.artifacts.length > 10)) fail('INVALID_RECEIPT');
  return { id: identifier(value.id), summary: text(value.summary || '', 2000, true),
    artifacts: (value.artifacts || []).map(item => {
      object(item, ['ref', 'revision']);
      return { ref: identifier(item.ref), revision: identifier(item.revision) };
    }) };
}
