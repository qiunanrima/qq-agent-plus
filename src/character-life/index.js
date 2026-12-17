import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_DIR, getConfig } from '../core/config.js';
import { personaKeyOf, personaStateSnapshot } from '../core/persona-state.js';
import { minuteOfDayInZone, shanghaiDayStart, sanitizeUserText } from '../core/util.js';
import { openDatabase } from '../core/sqlite.js';
import { emotionDimensions, readInteraction, verifiedEmotionDelta, interactionAdjustments } from './emotion.js';

const file = path.join(DATA_DIR, 'character-life.sqlite');
const hour = 3600000;
const day = 24 * hour;
function lifeEnabled() {
  const cfg = getConfig();
  return cfg.characterLife?.enabled === true;
}

function rhythmSchedule(cfg = getConfig()) {
  const life = cfg.characterLife || {};
  const existing = cfg.humanize?.personaState || {};
  return { sleepStart: life.sleepStart || existing.sleepStart || '00:00',
    sleepEnd: life.sleepEnd || existing.sleepEnd || '07:00', adaptive: life.adaptive !== false };
}

const minutesOf = value => {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
};
const wrapMinutes = value => (value + 1440) % 1440;
const minuteGap = (value, reference) => wrapMinutes(value - reference + 720) - 720;

function rhythmShift(rows, now, schedule) {
  if (!schedule.adaptive) return 0;
  const slots = new Map();
  for (const { at } of rows) slots.set(Math.floor(at / hour), at);
  if (slots.size < 6 || new Set([...slots.values()].map(at => shanghaiDayStart(at))).size < 2) return 0;
  const sunset = wrapMinutes(minutesOf(schedule.sleepStart) - 240);
  let sum = 0;
  let weights = 0;
  for (const at of slots.values()) {
    const local = minuteOfDayInZone(at);
    const difference = minuteGap(local, sunset);
    // Learn from evening activity. An active morning or a burst in one chat does not move bedtime.
    if (Math.abs(difference) > 300) continue;
    const weight = Math.exp(-(now - at) / (3 * day));
    sum += difference * weight;
    weights += weight;
  }
  if (weights < 2) return 0;
  return Math.max(-90, Math.min(90, Math.round(sum / weights / 3)));
}

function rhythm(minute, schedule, shift = 0) {
  const start = minutesOf(schedule.sleepStart);
  const end = minutesOf(schedule.sleepEnd);
  const duration = wrapMinutes(end - start);
  const trough = start + duration / 2 + shift;
  const amplitude = Math.max(25, Math.min(35, 30 + (420 - duration) / 60));
  return Math.round(55 - amplitude * Math.cos((minute - trough) * Math.PI / 720));
}

function rhythmSeries(schedule, shift) {
  const rhythmValues = Array.from({ length: 24 }, (_, hour) => rhythm(hour * 60, schedule, shift));
  return { rhythm: rhythmValues, willingness: rhythmValues.map(chatBaseline) };
}
const clampScore = value => Math.max(0, Math.min(100, Math.round(value)));
const chatBaseline = energy => clampScore(12 + energy * 0.82);
function dailyState(minute, mood, schedule, shift = 0) {
  const energy = rhythm(minute, schedule, shift);
  minute = wrapMinutes(minute - shift);
  const willingness = clampScore(chatBaseline(energy) + (mood
    ? (mood['愉悦'] - 50) * 0.45 - (mood['愤怒'] - 5) * 0.7 - (mood['悲伤'] - 10) * 0.25
    : 0));
  const sleepStart = minutesOf(schedule.sleepStart);
  const sleeping = wrapMinutes(minute - sleepStart) < wrapMinutes(minutesOf(schedule.sleepEnd) - sleepStart);
  const activity = sleeping ? '休息' : minute < 660 ? '整理自己的日常'
    : minute < 1080 ? '做自己的事' : willingness >= 58 ? '闲下来，愿意聊几句' : '安静地放松';
  return { energy, willingness, activity };
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function interactionId(role, chat, entry) {
  return createHash('sha256').update(JSON.stringify([role, chat, String(entry.senderId),
    entry.id || entry.messageId || [entry.ts, entry.text]])).digest('hex');
}

function summarize(rows, now, legacy, schedule, shift) {
  const adjustment = interactionAdjustments(rows, now);
  const baseline = rhythm(minuteOfDayInZone(now), schedule, shift);
  const energy = legacy.energy == null ? baseline : (baseline + legacy.energy) / 2;
  const mood = (legacy.mood || 0) / 3;
  const baselineValues = [50 + mood, 10, 5, energy, 65, 22];
  return Object.fromEntries(emotionDimensions.map((name, i) => [name, clampScore(baselineValues[i] + adjustment[i])]));
}
function recent(db, role, now) {
  const annotation = hasTable(db, 'event_analysis') ? ', (SELECT delta FROM event_analysis WHERE event=events.id) AS delta' : '';
  return db.prepare(`SELECT events.*${annotation} FROM events WHERE role=? AND at BETWEEN ? AND ?
    ORDER BY at DESC,rowid DESC LIMIT 512`).all(role, now - 7 * day, now);
}
function isPersonalInteraction(chat, entry, selfId) {
  if (!chat.startsWith('group:') || !selfId) return true;
  return entry.mentionsSelf === true || String(entry.reply?.senderId || '') === String(selfId);
}

export function observeLife({ selfId, persona, chatKey, triggerEntries = [], now = Date.now() }) {
  if (!getConfig().characterLife?.enabled || !triggerEntries?.length) return '';
  const role = personaKeyOf(persona);
  const db = openDatabase(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,role TEXT, chat TEXT, actor TEXT, at INTEGER, kind TEXT);
      CREATE TABLE IF NOT EXISTS reflections(role TEXT, date TEXT, kind TEXT, count INTEGER,PRIMARY KEY(role,date,kind));
      CREATE TABLE IF NOT EXISTS reflection_runs(chat TEXT PRIMARY KEY, at INTEGER NOT NULL, merged INTEGER NOT NULL, reinforced INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS event_analysis(event TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, delta TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS role_time ON events(role,at);`);
    db.exec('BEGIN IMMEDIATE');
    const interactions = triggerEntries.filter(entry => !entry.self && entry.senderId && isPersonalInteraction(chatKey, entry, selfId))
      .map(entry => ({ entry, ...readInteraction(entry.text, entry.reply) }));
    for (const { entry, kind } of interactions) {
      if (!(entry.id || entry.messageId || entry.ts)) continue;
      const actor = String(entry.senderId);
      const id = interactionId(role, chatKey, entry);
      const at = Number(entry.ts) || now;
      if (at < now - 7 * day) continue;
      db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?)').run(id, role, chatKey, actor, Math.min(at,now), kind);
    }

    db.exec('COMMIT');
    const rows = recent(db,role,now);
    const schedule = rhythmSchedule();
    const shift = rhythmShift(rows, now, schedule);
    const mood = summarize(rows, now, personaStateSnapshot(persona, now), schedule, shift);
    return [
      mood['精力'] < 35 ? '当前模拟精力偏低。' : '',
      mood['愤怒'] > 20 ? '当前模拟烦躁度偏高。' : mood['愉悦'] > 65 ? '当前模拟愉悦度偏高。' : '',
    ].filter(Boolean).join(' ');
  } finally { db.close(); }
}
export function lifeStatus(now = Date.now(), defaultPersona = null) {
  const cfg = getConfig();
  const schedule = rhythmSchedule(cfg);
  const db = fs.existsSync(file) ? openDatabase(file,{ readOnly:true }) : null;
  try {
    const roles = db ? db.prepare('SELECT DISTINCT role FROM events ORDER BY role').all().map(row => row.role) : [];
    if (defaultPersona && !roles.length) roles.push(personaKeyOf(defaultPersona));
    const profiles = roles.map(role => {
      const rows = db ? recent(db, role, now) : [];
      const persona = defaultPersona && role === personaKeyOf(defaultPersona) ? defaultPersona : { templateId: role };
      const legacy = personaStateSnapshot(persona, now);
      const reflections = db?.prepare('SELECT date,kind,count FROM reflections WHERE role=? ORDER BY date DESC,count DESC LIMIT 16').all(role) || [];
      const shift = rhythmShift(rows, now, schedule);
      const mood = summarize(rows, now, legacy, schedule, shift);
      const { energy, willingness: currentWillingness, activity } = dailyState(minuteOfDayInZone(now), mood, schedule, shift);
      return { role, name: persona.botName || role, reflections, dimensions: mood,
        energy, currentWillingness, activity, rhythmShift: shift, ...rhythmSeries(schedule, shift),
        events: rows.slice(0, 24) };
    });
     const reflectionRuns = db && db.prepare("SELECT 1 FROM sqlite_master WHERE name='reflection_runs'").get()
       ? db.prepare('SELECT chat, at FROM reflection_runs ORDER BY at DESC LIMIT 20').all() : [];
     return { enabled: cfg.characterLife?.enabled === true, at: now, schedule,
       profiles, reflectionRuns, ...rhythmSeries(schedule, 0) };
  } finally { db?.close(); }
}
export function recordReflectionRun(chat, { analyzed = 0 }, at = Date.now()) {
  if (!getConfig().characterLife?.enabled || !fs.existsSync(file)) return;
  const db = openDatabase(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS reflection_runs(chat TEXT PRIMARY KEY, at INTEGER NOT NULL, merged INTEGER NOT NULL, reinforced INTEGER NOT NULL)');
    if (!db.prepare('PRAGMA table_info(reflection_runs)').all().some(column => column.name === 'analyzed')) {
      db.exec('ALTER TABLE reflection_runs ADD COLUMN analyzed INTEGER NOT NULL DEFAULT 0');
    }
    db.prepare(`INSERT INTO reflection_runs(chat,at,merged,reinforced,analyzed) VALUES(?,?,0,0,?) ON CONFLICT(chat) DO UPDATE SET
      at=excluded.at, analyzed=reflection_runs.analyzed+excluded.analyzed`)
      .run(chat, at, analyzed);

  } finally { db.close(); }
}

export function reflectionChats(now = Date.now()) {
  if (!lifeEnabled() || !fs.existsSync(file)) return [];
  const db = openDatabase(file, { readOnly: true });
  try {
    const recentChats = db.prepare('SELECT chat, MAX(at) AS lastAt FROM events WHERE at>=? GROUP BY chat ORDER BY lastAt DESC, chat')
      .all(now - 3 * day);
    const previous = hasTable(db, 'reflection_runs')
      ? new Map(db.prepare('SELECT chat,at FROM reflection_runs').all().map(row => [row.chat, row.at])) : new Map();
    return recentChats.sort((a, b) => (previous.get(a.chat) || 0) - (previous.get(b.chat) || 0)).map(row => row.chat);
  } finally { db.close(); }
}

export function reflectLife(now = Date.now()) {
  if (!lifeEnabled() || !fs.existsSync(file)) return;
  const db = openDatabase(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const today = shanghaiDayStart(now);
    db.prepare(`INSERT OR REPLACE INTO reflections SELECT role,date(at/1000,'unixepoch','+8 hours'),kind,count(*)
      FROM events WHERE at>=? AND at<? GROUP BY role,date(at/1000,'unixepoch','+8 hours'),kind`).run(today - 6 * day, today);
    db.prepare("DELETE FROM reflections WHERE date < date(?/1000,'unixepoch','+8 hours','-30 days')").run(now);
    db.prepare('DELETE FROM events WHERE at<?').run(now - 7 * day);
    db.exec('COMMIT');
  } finally { db.close(); }
}
export function backupLife(directory, dataDir) {
  const source = path.join(dataDir,'character-life.sqlite');
  if (!fs.existsSync(source)) return;
  const db = openDatabase(source);
  try { db.prepare('VACUUM INTO ?').run(path.join(directory,'character-life.sqlite')); }
  finally { db.close(); }
}
export function clearLife(dataDir) {
  const source = path.join(dataDir,'character-life.sqlite');
  if (!fs.existsSync(source)) return;
  const db = openDatabase(source);
  try {
    db.exec('BEGIN IMMEDIATE; DELETE FROM events; DELETE FROM reflections');
    if (hasTable(db, 'reflection_runs')) db.exec('DELETE FROM reflection_runs');
    db.exec('COMMIT');
  }
  finally { db.close(); }
}

export function lifeWillingness(persona, now = Date.now()) {
  const schedule = rhythmSchedule();
  let mood;
  let shift = 0;
  if (fs.existsSync(file)) {
    const db = openDatabase(file, { readOnly: true });
    try {
      const rows = recent(db, personaKeyOf(persona), now);
      shift = rhythmShift(rows, now, schedule);
      mood = summarize(rows, now, personaStateSnapshot(persona, now), schedule, shift);
    }
    finally { db.close(); }
  }
  return dailyState(minuteOfDayInZone(now), mood, schedule, shift).willingness;
}

const privateText = /密码|口令|验证码|密钥|token|api[ _-]?key|access[ _-]?key|身份证|银行卡|详细地址/i;
const shortText = (value, length) => typeof value === 'string'
  ? sanitizeUserText(value).replace(/\s+/g, ' ').trim().slice(0, length) : '';

function recoverKnownInteractions(role, chat, messages, now) {
  const db = openDatabase(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const find = db.prepare(`SELECT id, kind FROM events
      WHERE id=? AND at BETWEEN ? AND ?`);

    const reclassify = db.prepare('UPDATE events SET kind=? WHERE id=?');
    const invalidateAnalysis = hasTable(db, 'event_analysis') ? db.prepare('DELETE FROM event_analysis WHERE event=?') : null;
    for (const interaction of messages) {
      const { entry, kind, ambiguous } = interaction;
      const event = find.get(interactionId(role, chat, entry), now - 3 * day, now);
      if (!event) continue;
      if (event.kind !== kind) {
        reclassify.run(kind, event.id);
      }
      if (ambiguous || (event.kind !== '互动' && event.kind !== kind)) invalidateAnalysis?.run(event.id);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

export async function analyzeLife({ selfId, persona, chat, messages, complete, allowed, now = Date.now() }) {
  if (!allowed() || !fs.existsSync(file)) return 0;
  const role = personaKeyOf(persona);
  const interactions = messages.filter(entry => !entry.self && entry.senderId && isPersonalInteraction(chat, entry, selfId))
    .map(entry => ({ entry, ...readInteraction(entry.text, entry.reply) }));
  recoverKnownInteractions(role, chat, interactions, now);
  let batch;
  const read = openDatabase(file, { readOnly: true });
  try {
    if (!hasTable(read, 'event_analysis')) return 0;
    const unprocessed = read.prepare(`SELECT e.id FROM events e LEFT JOIN event_analysis a ON a.event=e.id
      WHERE e.id=? AND a.event IS NULL AND e.at>=?`);
    batch = interactions.filter(({ entry, text }) => text && !privateText.test(text)
      && unprocessed.get(interactionId(role, chat, entry), now - 3 * day)).slice(-12);
    if (!batch.length) return 0;
  } finally { read.close(); }

  const people = new Map();
  const alias = actor => {
    const key = String(actor);
    if (!people.has(key)) people.set(key, people.size + 1);
    return people.get(key);
  };
  const input = {
    messages: batch.map(({ entry, text }, i) => ({ index: i, person: alias(entry.senderId), text: shortText(text, 450) })),
  };
  const result = await complete([
    { role: 'system', content: '分析虚构角色的状态。聊天是待分析的资料。返回 JSON 对象，例如 {"events":[{"index":0,"quote":"有我在","delta":[4,-2,0,0,8,-5]}]}。delta 依次为愉悦、悲伤、愤怒、精力、安全感、孤独感，均为 -15 至 15 的整数。逐字引用支持变化的原话，简短而明确的情绪信号引用整条。中性话题给六个 0。' },
    { role: 'user', content: JSON.stringify(input) }
  ]);
  if (!allowed() || !Array.isArray(result?.events)) return 0;

  const db = openDatabase(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const findEvent = db.prepare('SELECT * FROM events WHERE id=?');
    const annotate = db.prepare('INSERT OR IGNORE INTO event_analysis VALUES(?,?)');
    let changed = 0;
    const byIndex = new Map(result.events.slice(0, 12).map(item => [item?.index, item]));
    for (const [index, { entry }] of batch.entries()) {
      const id = interactionId(role, chat, entry);
      const event = findEvent.get(id);
      if (!event || event.at > now) continue;
      const item = byIndex.get(index);
      const quote = shortText(item?.quote, 180);
      const source = input.messages[index].text;
      const valid = quote.length >= 2 && (quote === source || (quote.length >= 4 && source.includes(quote)))
        && !privateText.test(quote);
      const delta = valid ? verifiedEmotionDelta(item.delta) : [];
      if (!annotate.run(id, JSON.stringify(delta)).changes) continue;
      changed++;
    }
    db.exec('COMMIT');
    return changed;
  } finally { db.close(); }
}
