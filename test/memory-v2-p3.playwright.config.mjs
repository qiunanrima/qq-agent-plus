import { defineConfig, devices } from '@playwright/test';
import { E2E_PORT } from './browser/constants.mjs';

// Separate process, port and output directory; never shares the lifecycle
// mutations or source deletions of the existing memory browser scenario.
export default defineConfig({
  testDir: './memory-v2-browser', testMatch: 'evolution.spec.mjs', workers: 1,
  timeout: 120000, expect: { timeout: 10000 }, reporter: 'list',
  outputDir: '../test-results/memory-v2-p3',
  use: { baseURL: `http://127.0.0.1:${E2E_PORT}`, viewport: { width: 1280, height: 900 },
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {},
    trace: 'retain-on-failure' },
  webServer: { command: 'node helpers/memory-v2-evolution-browser-server.mjs',
    env: { MEMORY_V2_P3_ACCEPTANCE: '1' },
    url: `http://127.0.0.1:${E2E_PORT}/healthz`, reuseExistingServer: false, timeout: 30000 },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});
