// A tone label is transient tool metadata, never conversation or audit data.
// Sanitize before retaining assistant calls, raw provider output or parsed args.
import { parseInlineToolCalls } from './inline-tools.js';

export function stripTransientToolLabels(value) {
  return cleanLabels(value, true);
}

function cleanLabels(value, serialized = false) {
  if (typeof value === 'string') {
    if (serialized) {
      try {
        const parsed = JSON.parse(value);
        const clean = cleanLabels(parsed);
        return clean === parsed ? value : JSON.stringify(clean);
      } catch { /* Inline protocols are parsed below; malformed args never echo. */ }
    }
    const inline = parseInlineToolCalls(value);
    const cleaned = inline.map(call => ({ ...call, args: cleanLabels(call.args) }));
    if (cleaned.some((call, index) => call.args !== inline[index].args)) {
      return cleaned.map(call => `<tool_call>${JSON.stringify({ name: call.name, arguments: call.args })}</tool_call>`).join('\n');
    }
    return serialized && /^\s*[\[{]/.test(value) ? '[invalid transient tool arguments omitted]' : value;
  }
  if (Array.isArray(value)) {
    const clean = value.map(item => cleanLabels(item));
    return clean.every((item, index) => item === value[index]) ? value : clean;
  }
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value).filter(([key]) => key !== 'inner_thought')
    .map(([key, item]) => [key, cleanLabels(item, ['arguments', 'Arguments', 'raw'].includes(key))]);
  return entries.length === Object.keys(value).length && entries.every(([key, item]) => item === value[key])
    ? value : Object.fromEntries(entries);
}
