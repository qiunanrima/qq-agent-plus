import { interactWithPage } from './browser-interaction.js';

let session;
let sessionTimer;

export class BrowserSessionUnavailableError extends Error {}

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
  if (!owner || session?.owner !== owner || !steps) throw new BrowserSessionUnavailableError('Browser session unavailable');
  const current = session;
  const pageClosed = () => !current.browser.isConnected() || current.page.isClosed();
  if (pageClosed()) {
    await closeSession();
    throw new BrowserSessionUnavailableError('Browser session unavailable');
  }
  // A read-only snapshot lets the owner discover a redirect or asynchronous
  // navigation after a failed step. Actions still require the expected page.
  if (steps.length > 0 && expectedUrl !== undefined && new URL(expectedUrl).href !== current.page.url()) {
    throw new BrowserSessionUnavailableError('Browser session URL does not match the supplied URL');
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
    if (signal.aborted) await closeSession();
    else if (pageClosed()) {
      await closeSession();
      throw new BrowserSessionUnavailableError('Browser session unavailable', { cause: error });
    } else expireSessionAfterIdle();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
