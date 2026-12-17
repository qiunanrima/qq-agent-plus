// Allow up to 20 seconds for the initial safe fetch, then let the worker reach
// its own deadline and return a diagnostic response before either caller timer.
export const WEB_FETCH_TOTAL_TIMEOUT_MS = 80_000;
export const HTTP_FETCH_TOTAL_TIMEOUT_MS = 20_000;
export const CHROMIUM_REQUEST_TIMEOUT_MS = 45_000;
export const CHROMIUM_CLIENT_TIMEOUT_MS = 52_000;
export const OBSCURA_RENDER_TIMEOUT_MS = 15_000;
