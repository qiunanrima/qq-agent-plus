/* global document, innerWidth */
import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from '../browser/helpers.mjs';

test('embedding settings are owned by memory page, masked, persistent and usable at 1280 and 390px', async ({ page }, testInfo) => {
  const errors = collectPageErrors(page), warnings = [], writes = [], failedResponses = [];
  page.on('response', response => { if (response.status() >= 500) failedResponses.push(`${response.status()} ${response.url()}`); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? route.continue() : route.abort('blockedbyclient');
  });
  // Overview probes a separate service that this local fixture does not run.
  await page.route('**/api/snowluma/version', route => route.fulfill({ status: 200,
    contentType: 'application/json', body: JSON.stringify({ installed: false, running: false }) }));
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
  page.on('request', request => { if (request.url().endsWith('/api/config') && request.method() === 'POST') writes.push(request.postDataJSON()); });
  await login(page);
  await page.request.post('/api/config', { data: { memoryV2: { enabled: false, embedding: { __replace__: {} }, retrieval: { vectorsEnabled: false } } } });
  await page.goto('/'); await switchTo(page, 'settings');
  await page.getByRole('button', { name: '实验功能', exact: true }).click();
  await expect(page.locator('#experiment-memory-v2 input[type="url"]')).toHaveCount(0);
  await page.locator('#memory-v2-open').click();
  const form = page.locator('[data-embedding-config]'), status = page.locator('[data-embedding-status]');
  await expect(status).toContainText('尚未配置');
  await expect(form.locator('[name="vectorsEnabled"]')).not.toBeChecked();
  await form.locator('[name="endpoint"]').fill('http://127.0.0.1:18080/v1');
  await form.locator('[name="model"]').fill('synthetic-only');
  await form.locator('[name="modelVersion"]').fill('weights-v1');
  await form.locator('[name="dimensions"]').fill('3');
  await form.locator('[name="allowPrivate"]').check();
  await form.locator('[name="vectorsEnabled"]').check();
  await form.locator('[name="apiKey"]').fill('SYNTHETIC_BROWSER_KEY');
  await form.getByRole('button', { name: '保存向量服务' }).click();
  await expect(page.locator('[data-embedding-feedback]')).toContainText('配置已保存');
  await expect(status).toContainText('已配置，运行已停用');
  await expect(status).toContainText('已存 Key');
  await expect(form.locator('[name="apiKey"]')).toHaveValue('');
  expect(writes.at(-1)).toEqual({ memoryV2: { embedding: {
    endpoint: 'http://127.0.0.1:18080/v1', model: 'synthetic-only', modelVersion: 'weights-v1', dimensions: 3,
    allowPrivate: true, sendDimensions: false, clearApiKey: false, apiKey: 'SYNTHETIC_BROWSER_KEY'
  }, retrieval: { vectorsEnabled: true } } });
  const config = await (await page.request.get('/api/config')).json();
  expect(config.memoryV2.embedding.hasApiKey).toBe(true);
  expect(JSON.stringify(await (await page.request.get('/api/memory-v2/status')).json())).not.toContain('SYNTHETIC_BROWSER_KEY');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('embedding-desktop.png'), fullPage: true });
  await page.reload(); await switchTo(page, 'memory-v2');
  await expect(form.locator('[name="endpoint"]')).toHaveValue('http://127.0.0.1:18080/v1/embeddings');
  await expect(form.locator('[name="model"]')).toHaveValue('synthetic-only');
  await expect(form.locator('[name="modelVersion"]')).toHaveValue('weights-v1');
  await expect(form.locator('[name="apiKey"]')).toHaveValue('');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(form.getByRole('button', { name: '保存向量服务' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('embedding-narrow.png'), fullPage: true });
  await page.locator('#memory-v2-embedding').screenshot({ path: testInfo.outputPath('embedding-narrow-form.png') });
  await form.getByRole('button', { name: '保存向量服务' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('embedding-narrow-save.png') });
  await form.getByRole('button', { name: '保存向量服务' }).click();
  await expect(page.locator('[data-embedding-feedback]')).toContainText('配置已保存');
  await expect(form.getByRole('button', { name: '保存向量服务' })).toBeEnabled();
  expect(writes.at(-1).memoryV2.embedding.apiKey).toBeUndefined();
  await expect(status).toContainText('已存 Key');
  await form.locator('[name="clearApiKey"]').check();
  await form.locator('[name="vectorsEnabled"]').uncheck();
  await form.getByRole('button', { name: '保存向量服务' }).click();
  await expect(status).toContainText('免 Key');
  await page.reload(); await switchTo(page, 'memory-v2');
  await expect(form.locator('[name="vectorsEnabled"]')).not.toBeChecked();
  await expect(form.locator('[name="model"]')).toHaveValue('synthetic-only');
  expect(errors, JSON.stringify(failedResponses)).toEqual([]); expect(warnings.filter(text => /QARegistry|module/i.test(text))).toEqual([]);
  await form.locator('[name="model"]').fill('invalid model with spaces');
  await form.getByRole('button', { name: '保存向量服务' }).click();
  await expect(page.locator('[data-embedding-feedback]')).toContainText('向量配置未保存');
  expect((await (await page.request.get('/api/config')).json()).memoryV2.embedding.model).toBe('synthetic-only');
  await expect(form.getByRole('button', { name: '保存向量服务' })).toBeEnabled();
  expect(errors.filter(text => !/400 \(Bad Request\)/.test(text))).toEqual([]);
});
