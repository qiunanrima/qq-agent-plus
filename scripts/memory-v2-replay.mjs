// Local deterministic retrieval replay. No host config, live conversations or network.
import { performance } from 'node:perf_hooks';
import { MemoryV2Store } from '../src/memory-v2/store.js';

const facts = ['论文提交前需要备份','考试当天带准考证','绘画时用群青做底色','散步时在海边捡到蓝石头'];
const explicit = [['论文 备份',0],['考试 准考证',1],['群青',2],['蓝石头',3],['绘画 底色',2],['海边 蓝石头',3]];
const unrelated = ['今天好累','晚安','刚吃过饭','窗外有风','我到家了','周末天气'];
const store = new MemoryV2Store({filename:':memory:',now:()=>1900000000000});
try {
  const identity = (kind,peerId) => store.context({botId:'B',kind,peerId,actorId:'U'});
  const home = identity('private','U'), group = identity('group','A');
  const seed = (ctx,content,i) => {
    const source = store.recordEvent(ctx,{platformId:String(i),content,occurredAt:1890000000000+i,kind:'user'});
    return store.reviseMemory(ctx,{sourceId:source.event_id,content,factKey:'fact-'+i}).memory_id;
  };
  const ids = facts.map((content,i)=>seed(home,content,i));
  seed(group,'论文 备份 绝不能串台',0);
  const rows = [];
  for (const config of ['disabled','keyword','hybrid']) {
    const elapsed = [];
    let hits=0, falseInjections=0, privacyLeaks=0;
    const retrieve = (query,mode) => {
      if (config === 'disabled') return [];
      if (config === 'keyword') return store.retrieve(home,{query,mode:'current'});
      return store.retrieve(home,{query,mode});
    };
    for (let pass=0;pass<25;pass++) {
      for (const [query,target] of [...explicit,...unrelated.map(q=>[q,null])]) {
        const start = performance.now();
        const result = retrieve(query,target===null?'automatic':'explicit');
        elapsed.push(performance.now()-start);
        if (!pass) {
          if (target!==null && result[0]?.memory_id===ids[target]) hits++;
          if (target===null && result.length) falseInjections++;
          privacyLeaks += result.filter(x=>x.disclosure_scope!==home.scopeId).length;
        }
      }
    }
    elapsed.sort((a,b)=>a-b);
    const percentile = p => Number(elapsed[Math.ceil(elapsed.length*p)-1].toFixed(3));
    rows.push({config,top1Hits:hits,explicitQueries:explicit.length,falseInjections,unrelatedQueries:unrelated.length,
      privacyLeaks,samples:elapsed.length,p50Ms:percentile(.5),p95Ms:percentile(.95)});
  }
  console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,
    sqlite:store.db.prepare('select sqlite_version() AS version').get().version,model:null,modelCalls:0,rows},null,2));
  if (rows.some(r=>r.privacyLeaks) || rows[2].top1Hits !== explicit.length || rows[2].falseInjections) process.exitCode=1;
} finally { store.close(); }
