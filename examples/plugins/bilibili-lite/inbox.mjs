import { allowsUid } from './message-policy.mjs';
import { randomUUID } from 'node:crypto';

const HISTORY_PAGE_SIZE = 50;
const MAX_HISTORY_PAGES = 20;

export function createInbox({ callHost, httpJson, navIdentity, getSettings, now = () => Date.now() }) {
  let busy = false;
  let lastPollAt = null;
  let peerOffset = 0;
  let proposed = null;
  const validSeq = value => (typeof value !== 'number' || Number.isSafeInteger(value))
    && /^[0-9]{1,25}$/.test(String(value ?? ''));
  async function unreadMessages(mid, cursor) {
    const messages = new Map();
    let end = null;
    let expectedMore = false;
    for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
      // begin_seqno/end_seqno 均为开区间；接口返回最新的一页，必须向前回翻完再按序投递。
      const query = new URLSearchParams({ talker_id: mid, session_type: '1', size: String(HISTORY_PAGE_SIZE),
        mobi_app: 'web', begin_seqno: String(cursor) });
      if (end !== null) query.set('end_seqno', String(end));
      const result = await httpJson(`https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs?${query}`, { auth: true });
      const data = result?.data;
      if (!data || !Object.hasOwn(data, 'messages') || data.messages != null && !Array.isArray(data.messages)) throw new Error('自动收信历史响应不完整');
      const rows = data.messages || [];
      if (rows.length > HISTORY_PAGE_SIZE || rows.some(m => !validSeq(m?.msg_seqno))) throw new Error('自动收信历史序号无效');
      if (data.has_more != null && ![0, 1, false, true, '0', '1'].includes(data.has_more)) throw new Error('自动收信分页状态无效');
      const hasMore = data.has_more == null ? rows.length === HISTORY_PAGE_SIZE : Number(data.has_more) === 1;
      if (!rows.length) {
        if (hasMore || expectedMore) throw new Error('自动收信分页没有进展');
        break;
      }
      const seqs = rows.map(m => BigInt(m.msg_seqno));
      const oldest = seqs.reduce((a, b) => a < b ? a : b);
      // 兼容页边界重复一条；整页重放或倒退方向错误时不能跳过尚未取到的消息。
      if (end !== null && (oldest >= end || seqs.some(seq => seq > end))) throw new Error('自动收信分页没有进展');
      for (const m of rows) {
        const seq = BigInt(m.msg_seqno);
        if (seq > cursor && !messages.has(String(seq))) messages.set(String(seq), m);
      }
      if (oldest <= cursor || !hasMore) break;
      if (page === MAX_HISTORY_PAGES - 1) throw new Error('自动收信历史分页达到上限，游标保持不变');
      end = oldest;
      expectedMore = data.has_more != null && hasMore;
    }
    return [...messages.values()].sort((a, b) => BigInt(a.msg_seqno) < BigInt(b.msg_seqno) ? -1 : 1);
  }
  return {
    async poll() {
      if (busy || getSettings().receiveEnabled !== true) return { events: [] };
      const interval = Math.max(1, Math.min(60, Math.floor(Number(getSettings().pollIntervalMinutes) || 1))) * 60000;
      if (lastPollAt !== null && now() - lastPollAt < interval) return { events: [] };
      lastPollAt = now();
      busy = true;
      try {
        const who = await navIdentity();
        if (!who.isLogin || !/^[1-9]\d{0,24}$/.test(who.mid)) throw new Error('自动收信需要有效登录');
        const key = `inbox_${who.mid}`;
        const saved = (await callHost('cap.storage.get', { key })).value;
        const cursors = saved?.cursors && typeof saved.cursors === 'object' ? { ...saved.cursors } : {};
        const list = await httpJson('https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&size=50&mobi_app=web', { auth: true });
        if (!list?.data || list.data.session_list != null && !Array.isArray(list.data.session_list)) throw new Error('自动收信会话响应不完整');
        const peers = (list.data.session_list || []).filter(p => Number(p.session_type) === 1 && !p.system_msg_type
          && allowsUid(getSettings(), 'receive', String(p.talker_id)));
        if (!saved?.initialized) {
          for (const p of peers) if (validSeq(p.last_msg?.msg_seqno)) cursors[String(p.talker_id)] = String(p.last_msg.msg_seqno);
          await callHost('cap.storage.set', { key, value: { initialized: true, cursors } });
          return { account: who.mid, events: [], initialized: true };
        }
        const events = [];
        const changed = peers.filter(p => validSeq(p.last_msg?.msg_seqno)
          && (!validSeq(cursors[String(p.talker_id)]) || BigInt(p.last_msg.msg_seqno) > BigInt(cursors[String(p.talker_id)])));
        const selected = Array.from({ length: Math.min(changed.length, 10) }, (_, i) => changed[(peerOffset + i) % changed.length]);
        peerOffset = changed.length ? (peerOffset + selected.length) % changed.length : 0;
        for (const p of selected) {
          const mid = String(p.talker_id);
          if (!validSeq(p.last_msg?.msg_seqno) || validSeq(cursors[mid]) && BigInt(p.last_msg.msg_seqno) <= BigInt(cursors[mid])) continue;
          let cursor = validSeq(cursors[mid]) ? BigInt(cursors[mid]) : 0n;
          const messages = await unreadMessages(mid, cursor);
          for (const m of messages) {
            if (BigInt(m.msg_seqno) <= cursor) continue;
            if (events.length >= 20) break;
            cursor = BigInt(m.msg_seqno);
            if (String(m.sender_uid) !== mid || Number(m.msg_type) !== 1 || Number(m.msg_status) === 1) continue;
            const ts = Number(m.timestamp) * 1000;
            if (!Number.isFinite(ts) || ts > now() + 60000 || ts < now() - Math.max(600000, interval + 120000)) continue;
            let text;
            try { text = JSON.parse(m.content).content; } catch { continue; }
            if (typeof text !== 'string' || !text.trim()) continue;
            events.push({ mid, seqno: String(m.msg_seqno), ts, text: text.slice(0, 2000) });
          }
          cursors[mid] = String(cursor);
          if (events.length >= 20) break;
        }
        // ACK 仅能提交本进程刚产生的游标；宿主落库后才调用，失败时下轮重投并由消息 ID 去重。
        proposed = { token: randomUUID(), key, cursors: Object.fromEntries(Object.entries(cursors).slice(-300)) };
        return { account: who.mid, events, checkpoint: proposed.token };
      } finally { busy = false; }
    },
    async ack(token) {
      if (!proposed || token !== proposed.token) throw new Error('无效的收信确认');
      const pending = proposed;
      await callHost('cap.storage.set', { key: pending.key, value: { initialized: true, cursors: pending.cursors } });
      if (proposed === pending) proposed = null;
      return { ok: true };
    }
  };
}
