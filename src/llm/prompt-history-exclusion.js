// Presentation-only, one private chat. Never edits archives or tool permissions.
import { formatQuoteRef } from '../core/util.js';

const instant = value => typeof value === 'number' && Number.isFinite(value) ? value
  : typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;

export function normalizePromptHistoryExclusion(raw) {
  const chatKey = String(raw?.chatKey || '');
  const ranges = (Array.isArray(raw?.ranges) ? raw.ranges : []).slice(0, 50).flatMap(range => {
    const from = instant(range?.from), to = instant(range?.to);
    return Number.isFinite(from) && Number.isFinite(to) && from <= to ? [{ from, to }] : [];
  });
  return { enabled: raw?.enabled === true && /^private:\d+$/.test(chatKey) && ranges.length > 0,
    chatKey: /^private:\d+$/.test(chatKey) ? chatKey : '', ranges };
}

export function promptHistoryExclusion(config, chatKey) {
  const setting = normalizePromptHistoryExclusion(config?.conversation?.promptHistoryExclusion);
  return setting.enabled && setting.chatKey === chatKey ? setting.ranges : [];
}

export function filterPromptHistory(entries, config, chatKey, findByMid = () => null) {
  const ranges = promptHistoryExclusion(config, chatKey);
  if (!ranges.length) return entries;
  const excluded = ts => ranges.some(range => Number.isFinite(ts) && ts >= range.from && ts <= range.to);
  const removed = new Set(entries.filter(entry => excluded(entry.ts))
    .flatMap(entry => [entry.id, entry.mid].filter(id => id != null).map(String)));
  return entries.filter(entry => !excluded(entry.ts)).map(entry => {
    const reply = entry.reply;
    if (reply && (excluded(reply.ts) || [reply.id, reply.mid, reply.messageId].some(id => id != null
      && (removed.has(String(id)) || excluded(findByMid(id)?.ts))))) {
      // Ingest normally embeds the rendered quote in text as well as reply.
      const prefixes = [formatQuoteRef(reply), formatQuoteRef({ ...reply, messageId: null, self: false })];
      const prefix = prefixes.find(prefix => prefix && String(entry.text || '').startsWith(prefix));
      return { ...entry, ...(prefix ? { text: entry.text.slice(prefix.length).trimStart() } : {}), reply: null };
    }
    return entry;
  });
}
