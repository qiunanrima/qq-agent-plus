// Lexical channels operate exclusively on rows already selected by the scope,
// disclosure, temporal and condition predicates in MemoryV2Store.retrieve.
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;
export function cues(query) {
  const result = new Set(query.match(/[\p{Script=Latin}\p{N}_-]+/gu) || []);
  for (const [run] of query.matchAll(cjk)) {
    const chars = [...run];
    if (chars.length === 1) result.add(run);
    for (let i = 0; i + 1 < chars.length; i++) result.add(chars.slice(i,i+2).join(''));
  }
  return [...result].filter(Boolean);
}

export const clusterKey = row => row.cluster_id ? `cluster:${row.cluster_id}` : `memory:${row.memory_id}`;

// Every supplied row/channel has already passed the same authorized SQL gates.
// Rank *clusters* within each channel so repeated fragments cannot displace an
// independent event or accumulate extra votes. Raw similarity/BM25 never mix.
export function rankAuthorized(rows, query, mode, limit, now, { channels = {}, trace = {}, focus = 'neutral' } = {}) {
  const tokens = cues(query);
  if (!tokens.length) return [];
  const candidates = new Map();
  const lexical = [];
  for (const row of rows) {
    const content = row.normalized_content;
    const phrase = content.includes(query);
    const matched = tokens.filter(term => content.includes(term)).length;
    const coverage = matched / tokens.length;
    const key = row.fact_key.toLowerCase() === query;
    candidates.set(row.memory_id, row);
    if (phrase || key || (matched >= 2 && coverage >= (mode === 'automatic' ? 0.75 : 0.5))) {
      lexical.push({ id: row.memory_id, strength: key ? 3 : phrase ? 2 + query.length / Math.max(query.length, content.length) : coverage });
    }
  }
  const clusters = new Map();
  if (trace.channels) trace.channels.lexical = lexical.length;
  const qualified = new Set(lexical.map(hit => hit.id));
  for (const name of ['alias', 'tag', ...(mode === 'automatic' ? [] : ['vector'])]) for (const hit of channels[name] || []) qualified.add(hit.id);
  for (const [name, hits] of Object.entries({ lexical, ...channels })) {
    const groups = new Map();
    for (const hit of hits) {
      const row = candidates.get(hit.id);
      if (!row || !qualified.has(hit.id) || !Number.isFinite(hit.strength)) continue;
      const key = clusterKey(row), previous = groups.get(key);
      if (!previous || hit.strength > previous.strength || hit.strength === previous.strength && row.source_sequence > previous.row.source_sequence) groups.set(key, { ...hit, row });
    }
    const ordered = [...groups.entries()].sort((a, b) => b[1].strength - a[1].strength);
    let rank = 0, last;
    ordered.forEach(([key, hit], i) => {
      if (hit.strength !== last) rank = i + 1;
      last = hit.strength;
      const score = (name === 'alias' ? 1.1 : 1) / (60 + rank);
      const group = clusters.get(key) || { row: hit.row, best: 0, total: 0, representative: -1 };
      group.best = Math.max(group.best, score); group.total += score;
      // Exact aliases and lexical evidence are preferable representatives to a
      // coincidentally similar fragment in the same event.
      const quality = (name === 'lexical' ? 4 : name === 'alias' ? 3 : name === 'tag' ? 2 : 1) + score;
      if (quality > group.representative) { group.row = hit.row; group.representative = quality; }
      clusters.set(key, group);
    });
  }
  const ranked = [...clusters.values()].map(group => {
    const r = group.row;
    const elapsed = Math.max(0, now - (r.reinforced_at ?? r.valid_from)) / 86400000;
    const retention = mode === 'automatic' && r.decay_policy !== 'none' ? Math.exp(-elapsed / r.stability_days) : 1;
    return { ...group, weighted: (group.best + Math.min(group.best * 0.25, (group.total - group.best) * 0.1)) * (0.65 + 0.35 * retention) };
  }).sort((a, b) => b.weighted - a.weighted || b.row.source_sequence - a.row.source_sequence);
  trace.clusters = ranked.length;
  trace.suppressed = '';
  if (mode === 'automatic' && (focus !== 'neutral' || /(?:报错|堆栈|异常|好累|很难过|想哭)/u.test(query))) trace.suppressed = 'focus';
  if (mode === 'automatic' && ranked.length > 1 && ranked[1].weighted >= 0.95 * ranked[0].weighted) trace.suppressed = 'ambiguity';
  if (trace.suppressed) return [];
  return ranked.slice(0, mode === 'automatic' ? Math.min(2, limit) : limit).map(({ row }) => ({ ...row }));
}
