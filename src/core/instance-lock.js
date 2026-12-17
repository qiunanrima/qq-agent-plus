// 数据目录单实例锁（2026-10-31 复审）。
//
// 背景：两个进程共用一个 data 目录会同时写 messages.sqlite / 会话索引 / 插件目录，
// 还会让效果账本的"单进程在途"前提失效。锁必须在**打开存储之前**拿到，
// 否则第二个进程虽然最终被拒，也已经做过迁移/清理/索引重写。
//
// 原子性：
// - 锁内容先写进同目录的唯一临时文件并 fsync，再用 linkSync 原子发布到锁名
//   （目标已存在即 EEXIST）；不会出现"锁文件已创建但内容还没写"的空窗口。
// - 发布、接管、释放都先持有下述 bakery guard；绝不先移走再校验共享锁名。
//   guard 的登记名唯一且自带主机/PID，mkdir 即完整发布，不存在半写所有者窗口。
//   死登记只按 ESRCH 回收；活登记永远不超时接管，也不复用其名字（避免 ABA）。
// - 要求同一主机/PID namespace、具有一致目录可见性和原子 mkdir 的文件系统；
//   不支持多主机共享盘或各自看不到对方 PID 的容器共用数据目录。
// - 兼容旧版锁文件，但不能与仍在执行旧版接管算法的进程混跑：旧版不遵守 guard，
//   任何纯 JS 文件协议都无法阻止它 rename 活锁。升级须先停止旧版启动/重启任务。
// - 读不到内容且文件很新 → 视为"正在创建"，短暂等待后重试，不立即判陈旧。
//
// 语义：
// - 锁文件 <DATA_DIR>/.server.lock，内容 { pid, hostname, startedAt }；
// - 同机且 pid 仍存活 → 拒绝启动（E_INSTANCE_LOCKED）；
// - 同机 pid 已不存在、或锁文件损坏且已过窗口期 → 自动接管；
// - 不同主机（共享盘）→ 一律拒绝，不猜别的机器上的 pid；
// - 同进程可重入（测试/脚本会创建多个 createApp），跨进程严格互斥。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const LOCK_NAME = '.server.lock';
// 空/半写锁在这个窗口内视为"另一个进程正在创建"，不抢。
const FRESH_LOCK_GRACE_MS = 5000;
const MAX_ATTEMPTS = 55;   // ≈ FRESH_LOCK_GRACE_MS / 100ms + 余量
const activeLocks = new Map();   // resolvedFile -> { count, token, guard }
const HOST_ID = crypto.createHash('sha256').update(os.hostname()).digest('hex');

function sleep(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* 不支持时直接继续 */ }
}

function readHolder(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  try { return JSON.parse(text); } catch { return null; }
}

function removeOwnLock(file, token) {
  const holder = readHolder(file);
  if (!holder || Number(holder.pid) !== process.pid
    || String(holder.hostname || '') !== os.hostname() || holder.token !== token) return false;
  try { fs.unlinkSync(file); return true; } catch { return false; }
}

function releaseLock(file) {
  const state = activeLocks.get(file);
  if (!state) return false;
  state.count -= 1;
  if (state.count > 0) return true;
  activeLocks.delete(file);
  try { return removeOwnLock(file, state.token); }
  finally { releaseGuard(state.guard); }
}

function lockFsError(action, file, error) {
  const wrapped = new Error(
    `无法${action}：${file}（${error?.message ?? error}）。请确认数据目录存在且当前用户可写。`
  );
  wrapped.code = error?.code || 'E_INSTANCE_LOCK_ERROR';
  wrapped.cause = error;
  return wrapped;
}

function makeHandle(file, state) {
  let released = false;
  return { file, release: () => {
    if (released || activeLocks.get(file) !== state) return false;
    released = true;
    return releaseLock(file);
  } };
}

let exitHookInstalled = false;
/** 进程正常退出/未捕获异常走 exit 时兜底删锁；SIGKILL/OOM 走不到，由 self-pid 规则接管。 */
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const [file, state] of activeLocks) {
      try { removeOwnLock(file, state.token); } catch { /* 忽略 */ }
      try { releaseGuard(state.guard); } catch { /* 忽略 */ }
    }
    activeLocks.clear();
  });
}

/** 判断锁文件状态：absent / live / foreign / stale / transient。 */
function lockState(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'absent', holder: null, stat: null };
    throw error;
  }
  const holder = readHolder(file);
  if (!holder || !Number.isInteger(holder.pid) || holder.pid <= 0) {
    const age = Date.now() - Number(stat.mtimeMs || 0);
    return { state: age >= FRESH_LOCK_GRACE_MS ? 'stale' : 'transient', holder, stat };
  }
  if (holder.hostname && String(holder.hostname) !== os.hostname()) return { state: 'foreign', holder, stat };
  // 同 PID：只可能是本进程里没有登记的遗留锁（上一次容器生命周期 / 同一 PID namespace
  // 里重启，Docker + init 时 node 常见为 PID 2）。进程内正在使用的锁会在 acquire 入口
  // 走 activeLocks 重入，不会到这里。
  if (Number(holder.pid) === process.pid) return { state: 'stale', holder, stat, selfPid: true };
  try {
    process.kill(holder.pid, 0);
    return { state: 'live', holder, stat };
  } catch (error) {
    // ESRCH = 进程不存在；EPERM 等一律按"可能还活着"处理（fail-closed）。
    return { state: error?.code === 'ESRCH' ? 'stale' : 'live', holder, stat };
  }
}

/** 先写临时文件，再原子发布到锁名。返回 true=拿到，false=已存在（走状态判断）。 */
function publishLock(file, token) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify({ pid: process.pid, hostname: os.hostname(), startedAt: Date.now(), token });
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    try { fs.chmodSync(tmp, 0o600); } catch { /* 某些文件系统不支持 */ }
    const tmpStat = fs.statSync(tmp);
    try {
      fs.linkSync(tmp, file);
      // 额外检测非协议写入者；互斥由 guard 保证，不能靠事后 inode 校验建立。
      let published;
      try { published = fs.statSync(file); } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return false;
        throw error;
      }
      if (Number(published.ino) !== Number(tmpStat.ino)
        || Number(published.dev) !== Number(tmpStat.dev)) return false;
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      // 不支持硬链接的文件系统（部分 FAT/网络盘）：退回 O_EXCL 创建。
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(error?.code)) throw error;
      let lockFd;
      try {
        lockFd = fs.openSync(file, 'wx', 0o600);
      } catch (openError) {
        if (openError?.code === 'EEXIST') return false;
        throw openError;
      }
      let ownStat = null;
      let failure = null;
      try {
        ownStat = fs.fstatSync(lockFd);
        fs.writeSync(lockFd, payload);
        fs.fsyncSync(lockFd);
        const pathStat = fs.statSync(file);
        if (Number(ownStat.ino) !== Number(pathStat.ino)
          || Number(ownStat.dev) !== Number(pathStat.dev)) return false;
      } catch (error) {
        failure = error;
      } finally {
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
      }
      if (failure) {
        // fd 关掉后再清理（Windows 不允许删除打开中的文件）；只删自己创建的那个 inode。
        try {
          if (ownStat) {
            const atPath = fs.statSync(file);
            if (Number(ownStat.ino) === Number(atPath.ino) && Number(ownStat.dev) === Number(atPath.dev)) {
              fs.unlinkSync(file);
            }
          }
        } catch { /* 已被替换/已删除 */ }
        throw failure;
      }
      return true;
    }
  } finally {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* 已 link 或未创建 */ }
  }
}

function locked(file, holder = null) {
  const who = holder ? `pid ${holder.pid}${holder.hostname ? ` @ ${holder.hostname}` : ''}` : '并发启动或无法确认持有者';
  const error = new Error(`数据目录已被另一个实例占用（${who}）：${file}。同一数据目录只能跑一个实例；请先停止旧实例。`);
  error.code = 'E_INSTANCE_LOCKED';
  error.holder = holder;
  return error;
}

/** 删除的都是不可复用的私有名字；不删除公共 guard 根目录。 */
function releaseGuard(guard) {
  let names;
  try { names = fs.readdirSync(guard); }
  catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  for (const name of names) {
    try { fs.rmdirSync(path.join(guard, name)); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  try { fs.rmdirSync(guard); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
}

/**
 * Lamport bakery（动态登记）：先 mkdir 登记 choosing，再读最大票号并 mkdir 票号。
 * 等待所有 choosing 和优先的 (ticket, name)，然后持有到业务锁释放。
 * 后加入者必然看见我们的登记/票号；相同票号由唯一登记名定序。
 * 不使用可被换代的共享 mutex 文件，所以恢复 guard 本身不会再次引入同一个接管竞态。
 * 崩溃在任一步：登记名已含完整 PID，ESRCH 后可回收；EPERM、PID 重用、异机均拒绝。
 */
function acquireGuard(file) {
  const root = `${file}.guard`;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const name = `v1-${HOST_ID}-${process.pid}-${crypto.randomBytes(16).toString('hex')}`;
  const guard = path.join(root, name);
  fs.mkdirSync(guard, { mode: 0o700 });
  function entries() {
    const result = [];
    for (const other of fs.readdirSync(root)) {
      if (other === name) continue;
      const match = /^v1-([a-f0-9]{64})-([1-9][0-9]*)-([a-f0-9]{32})$/.exec(other);
      if (!match || match[1] !== HOST_ID || !Number.isSafeInteger(Number(match[2]))) throw locked(file);
      const entry = path.join(root, other);
      try {
        process.kill(Number(match[2]), 0);
      } catch (error) {
        if (error?.code !== 'ESRCH') throw locked(file);
        try { releaseGuard(entry); } catch (cleanupError) {
          // 多个竞争者可同时清理同一个死登记；名字永不复用。
          if (cleanupError?.code !== 'ENOENT') throw cleanupError;
        }
        continue;
      }
      let names;
      try { names = fs.readdirSync(entry); } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      const tickets = names.filter((item) => /^ticket-[1-9][0-9]*$/.test(item));
      if (tickets.length > 1 || names.some((item) => item !== 'held' && !tickets.includes(item))) throw locked(file);
      const ticket = tickets.length ? Number(tickets[0].slice(7)) : 0;
      if (!Number.isSafeInteger(ticket) || (names.includes('held') && !ticket)) throw locked(file);
      result.push({ name: other, ticket, held: names.includes('held') });
    }
    return result;
  }
  try {
    const ticket = entries().reduce((max, entry) => Math.max(max, entry.ticket), 0) + 1;
    if (!Number.isSafeInteger(ticket)) throw locked(file);
    fs.mkdirSync(path.join(guard, `ticket-${ticket}`));
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const others = entries();
      if (others.some((entry) => entry.held)) throw locked(file);
      if (!others.some((entry) => !entry.ticket || entry.ticket < ticket
        || (entry.ticket === ticket && entry.name < name))) {
        fs.mkdirSync(path.join(guard, 'held'));
        return guard;
      }
      sleep(100);
    }
    throw locked(file);
  } catch (error) {
    try { releaseGuard(guard); } catch { /* 死登记下次回收；不能因此删除公共锁名 */ }
    throw error;
  }
}

/** 只有 guard 持有者可调用；删除的是已确认陈旧的锁，发布前 guard 始终存在。 */
function takeOverStale(file, expected) {
  const current = lockState(file);
  if (current.state !== 'stale' || current.stat.ino !== expected.stat.ino
    || current.stat.dev !== expected.stat.dev
    || JSON.stringify(current.holder) !== JSON.stringify(expected.holder)) return;
  fs.unlinkSync(file);
}

/**
 * 获取数据目录锁。成功返回 { file, release() }；失败抛 E_INSTANCE_LOCKED。
 * @param {string} dataDir
 * @param {{log?: Function}} [options]
 */
export function acquireInstanceLock(dataDir, { log = () => {} } = {}) {
  const file = path.resolve(path.join(dataDir, LOCK_NAME));
  const existing = activeLocks.get(file);
  if (existing) {
    existing.count += 1;
    return makeHandle(file, existing);
  }
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw lockFsError('创建数据目录', dataDir, error);
  }

  let guard;
  try { guard = acquireGuard(file); }
  catch (error) {
    if (error?.code === 'E_INSTANCE_LOCKED') throw error;
    throw lockFsError('获取实例锁 guard', file, error);
  }
  const token = path.basename(guard);
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      let published = false;
      try {
        published = publishLock(file, token);
      } catch (error) {
        throw lockFsError('写入实例锁', file, error);
      }
      if (published) {
        const acquired = { count: 1, token, guard };
        activeLocks.set(file, acquired);
        installExitHook();
        return makeHandle(file, acquired);
      }
      const { state, holder, stat } = lockState(file);
      if (state === 'live' || state === 'foreign') {
        throw locked(file, holder);
      }
      if (state === 'transient') {
        sleep(100);
        continue;
      }
      if (state === 'stale') {
        log(`[lock] 接管陈旧实例锁：${file}（${holder?.pid ? `pid ${holder.pid} 已不存在` : '内容损坏且已过窗口期'}）`);
        takeOverStale(file, { holder, stat });
      }
    }
    throw locked(file);
  } finally {
    if (!activeLocks.has(file)) releaseGuard(guard);
  }
}


/**
 * 只读查看数据目录锁状态（运维 restore 前检查用）。
 * @returns {{file: string, state: 'absent'|'live'|'foreign'|'stale'|'transient', holder: object|null}}
 */
export function inspectInstanceLock(dataDir) {
  const file = path.resolve(path.join(dataDir, LOCK_NAME));
  const { state, holder } = lockState(file);
  return { file, state, holder };
}
