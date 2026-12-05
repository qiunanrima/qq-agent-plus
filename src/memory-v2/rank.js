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

export function rankAuthorized(rows, query, mode, limit, now) {
  const tokens = cues(query);
  if (!tokens.length) return [];
  const channels = [[],[],[]];
  for (const row of rows) {
    const content = row.normalized_content;
    const phrase = content.includes(query);
    const matched = tokens.filter(term => content.includes(term)).length;
    const coverage = matched / tokens.length;
    const key = row.fact_key.toLowerCase() === query;
    if (!phrase && !key && (matched < 2 || coverage < (mode === 'automatic' ? 0.75 : 0.5))) continue;
    const candidate = { row, phrase, key, coverage };
    if (phrase) channels[0].push([candidate, query.length / Math.max(query.length, content.length)]);
    if (key) channels[1].push([candidate,1]);
    if (matched) channels[2].push([candidate,coverage]);
  }
  const scores = new Map();
  for (const channel of channels) {
    channel.sort((a,b) => b[1]-a[1] || b[0].row.source_sequence-a[0].row.source_sequence);
    let rank = 0, last;
    channel.forEach(([item,strength],i) => {
      if (strength !== last) rank = i+1;
      last = strength;
      scores.set(item,(scores.get(item) ?? 0) + 1/(60+rank));
    });
  }
  const clusters = new Map();
  for (const [item,score] of scores) {
    const r = item.row;
    const elapsed = Math.max(0,now-(r.reinforced_at ?? r.valid_from))/86400000;
    const retention = mode === 'automatic' && r.decay_policy !== 'none' ? Math.exp(-elapsed/r.stability_days) : 1;
    const weighted = score*(0.65+0.35*retention);
    const group = r.cluster_id ?? r.memory_id;
    if (!clusters.has(group) || clusters.get(group).weighted < weighted) clusters.set(group,{item,weighted});
  }
  const ranked = [...clusters.values()].sort((a,b)=>b.weighted-a.weighted || b.item.row.source_sequence-a.item.row.source_sequence);
  if (mode === 'automatic' && ranked.length > 1 && ranked[1].weighted >= 0.95*ranked[0].weighted) return [];
  return ranked.slice(0,mode === 'automatic' ? Math.min(2,limit) : limit).map(({item})=>({...item.row}));
}
