import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.WORK_E2E_PORT || 33239);
export default defineConfig({
  testDir: './memory-v2-work-browser', workers: 1, timeout: 60000,
  expect: { timeout: 10000 }, reporter: 'list', outputDir: '../test-results/memory-v2-work',
  use: { baseURL: `http://127.0.0.1:${port}`, viewport: { width: 1280, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' },
  webServer: { command: 'node helpers/memory-v2-work-browser-server.mjs', env: { WORK_E2E_PORT: String(port) },
    url: `http://127.0.0.1:${port}/healthz`, reuseExistingServer: false, timeout: 30000 },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});
