// WAL 下 synchronous=NORMAL 仍然保证崩溃一致性，只是掉电可能丢最近几条提交；
// 默认 FULL 保持原口径，磁盘 IOPS 紧张时由 store.sqliteSynchronous 切到 NORMAL（Issue #45）。
export function normalizeSynchronous(value) {
  return String(value || '').toUpperCase() === 'NORMAL' ? 'NORMAL' : 'FULL';
}

export function initializeSchema(db, synchronous) {
  db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=${normalizeSynchronous(synchronous)};
      CREATE TABLE IF NOT EXISTS chats (chat_key TEXT PRIMARY KEY, next_id INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS messages (
        chat_key TEXT NOT NULL, id INTEGER NOT NULL, mid TEXT, ts INTEGER NOT NULL,
        sender_id TEXT, sender_name TEXT, text TEXT NOT NULL, self INTEGER NOT NULL DEFAULT 0,
        reply TEXT, media TEXT NOT NULL DEFAULT '[]',
        mentions_self INTEGER NOT NULL DEFAULT 0,
        target_user_id TEXT NOT NULL DEFAULT '',
        event_kind TEXT NOT NULL DEFAULT 'message',
        state TEXT NOT NULL DEFAULT 'pending', lease_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL DEFAULT 0, error TEXT,
        deferred_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_key, id), UNIQUE (chat_key, mid)
      );
      CREATE INDEX IF NOT EXISTS messages_pending ON messages(chat_key, state, available_at, id);
      -- getChatMeta 在每条入站消息和 5 秒 tick 上都会跑；failed/held 用更窄的 partial
      -- 索引，避免每次计数都扫整段会话历史。
      CREATE INDEX IF NOT EXISTS messages_failed ON messages(chat_key) WHERE state='failed';
      CREATE INDEX IF NOT EXISTS messages_held ON messages(chat_key) WHERE state='held';
      -- getChatMeta 取"最新一条"按 ts 排序（历史导入的 ts 可能乱序）；没有这个索引
      -- 时 SQLite 要对整个会话做临时排序。
      CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_key, ts DESC, id DESC);
      -- 成员表/@昵称解析按 sender 取最新一条；没有它会在会话历史里反复求 MAX(id)。
      CREATE INDEX IF NOT EXISTS messages_member_latest ON messages(chat_key, sender_id, id DESC) WHERE self=0;
      -- 群聊/私聊共用上下文按 ts 跨会话取最新 N 条；不加这条会每次唤醒全表扫描 + 排序
      -- （messages_chat_ts 以 chat_key 开头，跨会话的 ORDER BY ts 用不上）。
      CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts DESC, id DESC);
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, chat_key TEXT NOT NULL, state TEXT NOT NULL,
        expires_at INTEGER NOT NULL, error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_lease_per_chat ON runs(chat_key) WHERE state='leased';
      -- 5 秒一次的 recoverExpired 全表扫（state='leased' AND expires_at<=?）：没有这个索引
      -- 时随 runs 行数线性变慢，而 runs 是全仓唯一没有回收纪律的账本（2026-10-07 复审）。
      CREATE INDEX IF NOT EXISTS runs_leased_expiry ON runs(state, expires_at);
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, run_id TEXT, chat_key TEXT NOT NULL,
        state TEXT NOT NULL, payload TEXT NOT NULL, message_id TEXT, error TEXT,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      -- getChatMeta 每 5 秒扫 outbox(chat_key,state)；没有索引会随历史行线性变慢。
      CREATE INDEX IF NOT EXISTS outbox_chat_state ON outbox(chat_key, state);
      -- held 自动释放按 run_id 查这批外发是否已终结；没有它每个 held 批次都扫全表。
      CREATE INDEX IF NOT EXISTS outbox_run_state ON outbox(run_id, state);
      -- 全局 state 统计/年龄查询用；outbox_chat_state 以 chat_key 开头用不上。
      CREATE INDEX IF NOT EXISTS outbox_state_created ON outbox(state, created_at);
      CREATE TABLE IF NOT EXISTS conversation_threads (
        chat_key TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'threaded', state TEXT NOT NULL,
        disposition TEXT NOT NULL DEFAULT 'active',
        topic TEXT NOT NULL DEFAULT '', participant_ids TEXT NOT NULL DEFAULT '[]',
        opened_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_human_at INTEGER NOT NULL DEFAULT 0, last_agent_at INTEGER NOT NULL DEFAULT 0,
        engaged_until INTEGER NOT NULL DEFAULT 0, idle_deadline INTEGER NOT NULL DEFAULT 0,
        hard_deadline INTEGER NOT NULL DEFAULT 0, resume_armed_until INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL DEFAULT 0,
        last_message_id INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
        prompt_hash TEXT NOT NULL DEFAULT '', transcript_chars INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        close_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS conversation_threads_expiry
        ON conversation_threads(state, expires_at);
      CREATE TABLE IF NOT EXISTS thread_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL,
        chat_key TEXT NOT NULL, run_id TEXT, version INTEGER NOT NULL,
        state_json TEXT NOT NULL, source_message_ids TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS thread_checkpoints_lookup
        ON thread_checkpoints(chat_key, thread_id, version DESC);
      CREATE TABLE IF NOT EXISTS thread_turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL,
        chat_key TEXT NOT NULL, run_id TEXT, sequence INTEGER NOT NULL,
        message_json TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(thread_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS thread_turns_lookup
        ON thread_turns(thread_id, sequence);
      CREATE TABLE IF NOT EXISTS chat_decisions (
        id INTEGER PRIMARY KEY, chat_key TEXT NOT NULL, decision_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_decisions_recent ON chat_decisions(chat_key, id DESC);
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
      -- 出站副作用账本（docs/EFFECT-LEDGER.md）：所有"对外做了一件事"的操作
      -- 在执行前 planned、结果确定后结算；unknown 是终态，绝不自动重试。
      -- 与 outbox 的区别：outbox 只覆盖走发送队列的消息，账本覆盖日报/提醒/游戏终局等
      -- 业务动作，幂等键由业务给（如 digest:<群>:<日期>）。
      CREATE TABLE IF NOT EXISTS effects (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        chat_key TEXT NOT NULL DEFAULT '',
        idem_key TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        settled_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS effects_kind_idem ON effects(kind, idem_key);
      CREATE INDEX IF NOT EXISTS effects_state_created ON effects(state, created_at);
    `);
}
