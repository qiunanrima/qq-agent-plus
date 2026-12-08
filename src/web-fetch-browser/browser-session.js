import { interactWithPage } from './browser-interaction.js';

let session;
let sessionTimer;

function expireSessionAfterIdle() {
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => { void closeSession(); }, 60_000);
}

export async function closeSession() {
  clearTimeout(sessionTimer);
  const current = session;
  session = undefined;
  if (current) await current.dispose();
}

export function hasSession() {
  return Boolean(session);
}

export function retainSession(current) {
  session = current;
  expireSessionAfterIdle();
}

export async function resumeSession(owner, steps, signal, setStage = () => {}, expectedUrl) {
  if (!owner || session?.owner !== owner || !steps) throw new Error('Browser session unavailable');
  const current = session;
  // A read-only snapshot lets the owner discover a redirect or asynchronous
  // navigation after a failed step. Actions still require the expected page.
  if (steps.length > 0 && expectedUrl !== undefined && new URL(expectedUrl).href !== current.page.url()) {
    throw new Error('Browser session URL does not match the supplied URL');
  }
  clearTimeout(sessionTimer);
  const abort = () => { void current.browser.close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const result = await interactWithPage(current.page, steps, signal, setStage);
    signal.throwIfAborted();
    expireSessionAfterIdle();
    return result;
  } catch (error) {
    if (signal.aborted || !current.browser.isConnected()) await closeSession();
    else expireSessionAfterIdle();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
