/* global document, innerWidth, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from '../browser/helpers.mjs';

test('memory lifecycle, inspection, privacy controls and deletion work on desktop and narrow screens', async ({ page }, testInfo) => {
  const errors = collectPageErrors(page); const warnings = [];
  const operations = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/memory-v2/')) operations.push({
      action: request.url().split('/api/memory-v2/')[1], body: request.postDataJSON()
    });
  });
  const accept = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]');
  const cancel = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-cancel]');
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
  await login(page); await page.goto('/'); await switchTo(page, 'settings');
  await page.getByRole('button', { name: '实验功能', exact: true }).click();
  await expect(page.locator('#memory-v2-enabled')).not.toBeChecked();
  await expect(page.locator('[data-tab="memory-v2"]')).toHaveClass(/hidden/);
  const writes = [];
  page.on('request', request => { if (request.url().endsWith('/api/config') && request.method() === 'POST') writes.push(request.postDataJSON()); });
  await page.locator('#memory-v2-enabled').check();
  await expect(page.locator('#memory-v2-enabled')).toBeChecked();
  await expect.poll(async () => (await (await page.request.get('/api/config')).json()).memoryV2.enabled).toBe(true);
  await expect(page.locator('[data-tab="memory-v2"]')).toHaveClass(/hidden/);
  await page.locator('#memory-v2-graduate').click();
  await cancel().click();
  await expect(page.locator('[data-tab="memory-v2"]')).toHaveClass(/hidden/);
  await page.locator('#memory-v2-graduate').click();
  await accept().click();
  await expect(page.locator('[data-tab="memory-v2"]')).not.toHaveClass(/hidden/);
  expect(writes).toEqual([{ memoryV2: { enabled: true } }, { memoryV2: { graduated: true } }]);
  await page.locator('#memory-v2-open').click();
  await expect(page.locator('#memory-v2-status')).toContainText('运行中');
  await expect(page.locator('#memory-v2-records')).toContainText('整理邮件时忽略广告');
  await expect(page.locator('#memory-v2-runtime')).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath('memory-desktop.png'), fullPage: true });
  await page.locator('[data-memory-action="source"]').click();
  await expect(page.locator('#memory-v2-result')).toContainText('记住，以后整理邮件时忽略广告');
  await page.locator('#memory-v2-simulate input').fill('advertisements');
  await page.locator('#memory-v2-simulate button').click();
  await expect(page.locator('#memory-v2-result')).toHaveText('[]');

  await page.locator('[data-memory-action="unpin"]').click();
  await cancel().click();
  await expect(page.locator('[data-memory-action="unpin"]')).toHaveCount(1);
  await page.locator('[data-memory-action="unpin"]').click();
  await accept().click();
  await expect(page.locator('[data-memory-action="pin"]')).toHaveCount(1);
  await page.route('**/api/memory-v2/pin', route => route.fulfill({ status: 409,
    contentType: 'application/json', body: JSON.stringify({ code: 'CONFLICT', error: 'CONFLICT' }) }));
  await page.locator('[data-memory-action="pin"]').click();
  await accept().click();
  await expect(page.locator('#memory-v2-feedback')).toContainText('CONFLICT');
  await page.unroute('**/api/memory-v2/pin');

  const reminder = id => page.locator('.memory-v2-record').filter({ hasText: id });
  const unknown = page.locator('[data-memory-action="sent"]');
  await expect(unknown).toHaveCount(2);
  const sentId = await unknown.first().getAttribute('data-reminder-id');
  await unknown.first().click(); await cancel().click();
  await expect(unknown).toHaveCount(2);
  await unknown.first().click(); await accept().click();
  await expect(unknown).toHaveCount(1);
  await expect(reminder(sentId)).toContainText('已送达');
  const retryId = await page.locator('[data-memory-action="not_sent"]').getAttribute('data-reminder-id');
  await page.locator('[data-memory-action="not_sent"]').click();
  await expect(page.locator('.model-modal-overlay:not(.closing)')).toContainText('原投递实例');
  await accept().click();
  await expect(reminder(retryId)).toContainText('已安排');
  await page.reload(); await switchTo(page, 'memory-v2');
  await expect(reminder(sentId)).toContainText('已送达');
  await expect(reminder(retryId)).toContainText('已安排');
  expect(operations.filter(row => row.action === 'reminders/reconcile').map(row => row.body.outcome)).toEqual(['sent', 'not_sent']);

  const before = await (await page.request.get('/api/memory-v2/scopes')).json();
  const original = await page.locator('#memory-v2-scope').inputValue();
  const other = before.scopes.find(scope => scope.scope_id !== original);
  const originalMemory = await page.locator('[data-memory-action="source"]').getAttribute('data-memory-id');
  // Deliver one old response after a newer scope's data has already rendered.
  async function holdResponse(action, scopeId) {
    let release; let arrived;
    const gate = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { arrived = resolve; });
    const pattern = `**/api/memory-v2/${action}`;
    const handler = async route => {
      if (route.request().postDataJSON().scopeId !== scopeId) return route.continue();
      const response = await route.fetch(); arrived(); await gate; await route.fulfill({ response });
    };
    await page.route(pattern, handler);
    return { ready, async release() {
      const response = page.waitForResponse(response => response.url().endsWith(`/api/memory-v2/${action}`)
        && response.request().postDataJSON().scopeId === scopeId);
      release(); await (await response).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.unroute(pattern, handler);
    } };
  }
  const staleRecords = await holdResponse('records', other.scope_id);
  await page.locator('#memory-v2-scope').selectOption(other.scope_id); await staleRecords.ready;
  await page.locator('#memory-v2-scope').selectOption(original);
  await expect(page.locator('[data-memory-action="source"]')).toHaveAttribute('data-memory-id', originalMemory);
  await staleRecords.release();
  await expect(page.locator('[data-memory-action="source"]')).toHaveAttribute('data-memory-id', originalMemory);

  const staleSource = await holdResponse('source', original);
  await page.locator('[data-memory-action="source"]').click(); await staleSource.ready;
  await page.locator('#memory-v2-scope').selectOption(other.scope_id);
  await expect(page.locator('[data-memory-action="source"]')).not.toHaveAttribute('data-memory-id', originalMemory);
  await staleSource.release(); await expect(page.locator('#memory-v2-result')).toHaveText('');
  await page.locator('#memory-v2-scope').selectOption(original);
  await expect(page.locator('[data-memory-action="source"]')).toHaveAttribute('data-memory-id', originalMemory);

  const stalePlan = await holdResponse('forget/plan', original);
  await page.locator('[data-memory-action="forget"]').click(); await accept().click(); await stalePlan.ready;
  await page.locator('#memory-v2-scope').selectOption(other.scope_id);
  await expect(page.locator('[data-memory-action="source"]')).not.toHaveAttribute('data-memory-id', originalMemory);
  await stalePlan.release();
  await expect.poll(async () => (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes.find(scope => scope.scope_id === original).frozen).toBe(0);
  expect(operations.filter(row => row.action === 'forget/commit')).toHaveLength(0);
  expect(operations.filter(row => row.action === 'forget/cancel').at(-1).body.scopeId).toBe(original);
  await expect(accept()).toHaveCount(0);
  await page.locator('#memory-v2-scope').selectOption(original);
  await expect(page.locator('[data-memory-action="source"]')).toHaveAttribute('data-memory-id', originalMemory);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('memory-narrow.png'), fullPage: true });
  await page.locator('[data-memory-action="no-store"]').click();
  await accept().click();
  await expect(page.locator('[data-memory-action="no-store"]')).toHaveText('恢复保存新内容');
  await page.locator('#memory-v2-runtime').uncheck();
  await expect(page.locator('#memory-v2-status')).toContainText('已停用');
  await page.reload(); await switchTo(page, 'memory-v2');
  await expect(page.locator('#memory-v2-runtime')).not.toBeChecked();
  await expect(page.locator('#memory-v2-records')).toContainText('整理邮件时忽略广告');
  await expect(page.locator('[data-memory-action="no-store"]')).toHaveText('恢复保存新内容');

  await page.locator('[data-memory-action="forget"]').click();
  await accept().click();
  await expect(cancel()).toBeVisible();
  await cancel().click();
  await expect.poll(async () => (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes.find(scope => scope.scope_id === original).frozen).toBe(0);
  await expect(page.locator('#memory-v2-records')).toContainText('整理邮件时忽略广告');
  await page.locator('[data-memory-action="cancel"]').first().click();
  await accept().click();
  await expect(page.locator('#memory-v2-records')).toContainText('已取消');
  await page.locator('[data-memory-action="forget"]').click();
  await accept().click();
  await accept().click();
  await expect(page.locator('#memory-v2-records')).toContainText('暂无记忆');
  await page.locator('#memory-v2-scope').selectOption(other.scope_id);
  await expect(page.locator('#memory-v2-records')).toContainText('整理邮件时忽略广告');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual(['console: Failed to load resource: the server responded with a status of 409 (Conflict)']);
  expect(warnings.filter(message => /QARegistry|icons|module/i.test(message))).toEqual([]);
});
