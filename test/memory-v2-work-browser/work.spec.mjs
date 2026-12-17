/* global document, innerWidth */
import { test, expect } from '@playwright/test';
import { collectPageErrors, switchTo } from '../browser/helpers.mjs';

test('work management uses real authenticated routes and queue, preserves disabled data, guards reconciliation and fits narrow screens', async ({ page }, testInfo) => {
  const errors = collectPageErrors(page), writes = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/api\/(config|memory-v2\/work\/operate)$/.test(new URL(request.url()).pathname)) writes.push({ url: request.url(), body: request.postDataJSON() });
  });
  await page.goto('/?token=synthetic-work-browser');
  await switchTo(page, 'memory-v2');
  const scopes = (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes;
  const selected = scopes.find(scope => scope.peer_id === '10011');
  await page.locator('#memory-v2-scope').selectOption(selected.scope_id);
  const panel = page.locator('#memory-v2-work');
  const accept = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]');
  const cancel = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-cancel]');
  const task = title => panel.locator('[data-work-task]').filter({ hasText: title });
  const action = (node, name) => node.locator(`[data-work-action="${name}"]`);
  await expect(panel).toContainText('SYNTHETIC_READ_10011');
  await expect(panel.locator('[data-work-status]')).toContainText('工作已停用');
  await expect(action(task('SYNTHETIC_READ_10011'), 'run')).toBeDisabled();
  await expect(panel).toContainText('外发未知，停止重试');
  await panel.getByRole('heading', { name: '项目、前瞻与工作任务', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('work-disabled-desktop.png'), fullPage: true });

  await action(panel, 'project').click();
  await expect(panel.locator('[data-work-project-detail]')).toContainText('SYNTHETIC_DECISION_10011');
  await panel.locator('[data-work-config] input[name="enabled"]').check();
  await panel.getByRole('button', { name: '保存工作设置', exact: true }).click(); await accept().click();
  await expect(panel.locator('[data-work-status]')).toContainText('工作运行中');
  expect(writes.filter(item => item.url.endsWith('/api/config')).at(-1).body).toEqual({ memoryV2: { work: { enabled: true } } });

  await action(task('SYNTHETIC_READ_10011'), 'run').click(); await cancel().click();
  expect(writes.filter(item => item.body.action === 'task.run')).toHaveLength(0);
  await action(task('SYNTHETIC_READ_10011'), 'run').click(); await accept().click();
  await expect(task('SYNTHETIC_READ_10011')).toContainText('已完成');
  await action(task('SYNTHETIC_READ_10011'), 'result').click();
  await expect(panel.locator('[data-work-result]')).toContainText('SYNTHETIC_VERIFIED_RESULT');
  await action(task('SYNTHETIC_CANCEL_10011'), 'cancel').click(); await accept().click();
  await expect(panel.locator('[data-work-records]')).toContainText('已取消');

  const sent = task('SYNTHETIC_UNKNOWN_SENT_10011');
  await action(sent, 'sent').click();
  await expect(panel.locator('[data-work-feedback]')).toContainText('必须填写');
  await sent.locator('[data-work-receipt]').fill('SYNTHETIC_ADMIN_VERIFIED_RECEIPT');
  await sent.locator('[data-work-verified]').check();
  await action(sent, 'sent').click(); await accept().click();
  await expect(action(sent, 'sent')).toHaveCount(0);
  const notSent = task('SYNTHETIC_UNKNOWN_NOT_SENT_10011');
  await action(notSent, 'not_sent').click();
  await expect(page.locator('.model-modal-overlay:not(.closing)')).toContainText('L2 必须申请全新单次批准');
  await accept().click();
  await expect(notSent).toContainText('等待单次批准');
  await expect(action(notSent, 'approve')).toBeEnabled();
  expect(writes.filter(item => item.body.action === 'task.run')).toHaveLength(1);

  const approvalTask = task('SYNTHETIC_APPROVAL_10011');
  await action(approvalTask, 'approve').click(); await accept().click();
  await expect(panel.locator('[data-work-feedback]')).toContainText('等待决定中');
  let pending;
  await expect.poll(async () => {
    pending = (await (await page.request.get('/api/antigravity-cli/approvals')).json()).pending;
    return pending.length;
  }).toBe(1);
  const requested = writes.find(item => item.body.action === 'task.approve').body;
  expect(requested.input.fingerprint).toBeTruthy();
  expect(requested.input.approved).toBeUndefined();
  expect(pending[0].preview).toContain(requested.input.fingerprint);
  expect((await page.request.post(`/api/antigravity-cli/approvals/${pending[0].id}`, { data: { approved: true } })).ok()).toBe(true);
  await expect(panel.locator('[data-work-feedback]')).toContainText('队列已批准');
  expect(writes.filter(item => item.body.action === 'task.run')).toHaveLength(1);

  await panel.locator('[data-work-budget] input[name="direct"]').fill('123456');
  const budgetRefreshed = page.waitForResponse(response => response.url().endsWith('/api/memory-v2/work/records'));
  await panel.getByRole('button', { name: '保存工作预算', exact: true }).click(); await accept().click();
  await budgetRefreshed;
  await expect(panel.locator('[data-work-budget] input[name="direct"]')).toHaveValue('123456');
  expect(writes.filter(item => item.url.endsWith('/api/config')).at(-1).body).toEqual({ memoryV2: { maintenance: { dailyCaps: { direct: 123456 } } } });
  await expect(panel.locator('[data-work-tier]')).toHaveCount(6);
  for (const label of ['主聊天', '主动回忆', '直达工具', '隔离执行器', '异步抽取', '离线巩固']) await expect(panel.locator('[data-work-usage]')).toContainText(label);
  await expect(panel.locator('[data-work-retrieval] input[name="automaticEnabled"]')).toBeChecked();
  await expect(panel.locator('[data-work-retrieval] input[name="ftsEnabled"]')).toBeChecked();
  await expect(panel.locator('[data-work-retrieval] input[name="vectorsEnabled"]')).not.toBeChecked();
  await panel.locator('[data-work-retrieval] input[name="automaticEnabled"]').uncheck();
  const retrievalRefreshed = page.waitForResponse(response => response.url().endsWith('/api/memory-v2/work/records'));
  await panel.getByRole('button', { name: '保存检索开关', exact: true }).click(); await accept().click();
  await retrievalRefreshed;
  await expect(panel.locator('[data-work-retrieval] input[name="automaticEnabled"]')).not.toBeChecked();
  expect(writes.filter(item => item.url.endsWith('/api/config')).at(-1).body).toEqual({ memoryV2: { retrieval: { automaticEnabled: false } } });
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.getByRole('heading', { name: '项目、前瞻与工作任务', exact: true }).scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('work-narrow.png'), fullPage: true });
  await panel.getByRole('heading', { name: '检索运行开关', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('work-narrow-retrieval.png'), fullPage: true });
  await notSent.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('work-narrow-steps.png'), fullPage: true });
  expect(errors).toEqual([]);
});
