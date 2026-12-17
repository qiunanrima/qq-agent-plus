import { defineConfig, devices } from '@playwright/test';
import { E2E_PORT } from './browser/constants.mjs';

export default defineConfig({
  testDir: './memory-v2-browser', testMatch: 'embedding.spec.mjs', workers: 1,
  timeout: 60000, expect: { timeout: 10000 }, reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${E2E_PORT}`, viewport: { width: 1280, height: 900 },
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce',
    ...(process.env.MEMORY_V2_BROWSER_EXECUTABLE ? { launchOptions: { executablePath: process.env.MEMORY_V2_BROWSER_EXECUTABLE } } : {}) },
  webServer: process.env.MEMORY_V2_FIXTURE_EXTERNAL ? undefined : { command: 'node helpers/memory-v2-browser-server.mjs',
    url: `http://127.0.0.1:${E2E_PORT}/healthz`, reuseExistingServer: false, timeout: 30000 },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }]
});
