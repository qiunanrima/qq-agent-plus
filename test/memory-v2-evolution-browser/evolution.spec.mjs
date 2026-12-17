/* global document, innerWidth, requestAnimationFrame */
import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from '../browser/helpers.mjs';

test('P3 reviews exact text, edits procedures, preserves disabled inspection and gates deletion on desktop and narrow screens', async ({ page }, testInfo) => {
  const errors = collectPageErrors(page), warnings = [], operations = [];
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/memory-v2/evolution/')) operations.push({
      action: request.url().split('/evolution/')[1], body: request.postDataJSON()
    });
  });
  const accept = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]');
  const cancel = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-cancel]');
  await login(page); await page.goto('/'); await switchTo(page, 'memory-v2');
  const panel = page.locator('#memory-v2-evolution');
  const config = panel.locator('[data-evolution-config]');
  await expect(panel.locator('[data-evolution-status]')).toContainText('P3 运行中');
  const scopes = (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes;
  const first = scopes.find(scope => scope.peer_id === '10001');
  const other = scopes.find(scope => scope.peer_id === '10002');
  await page.locator('#memory-v2-scope').selectOption(first.scope_id);
  await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10001');
  const publication = panel.locator('[data-evolution-family]').filter({ hasText: 'SYNTHETIC_REVIEWED_GENERAL_TEXT' });
  await publication.locator('[data-evolution-action="approve"]').click();
  await expect(page.locator('#memory-v2-feedback')).toContainText('请逐项核对');
  expect(operations.filter(row => row.body.action === 'reviewPublication')).toHaveLength(0);
  for (const key of ['privacy', 'generality', 'narrative']) await publication.locator(`[data-review="${key}"]`).check();
  await publication.locator('[data-evolution-action="approve"]').click();
  await expect(page.locator('.model-modal-overlay:not(.closing)')).toContainText('SYNTHETIC_REVIEWED_GENERAL_TEXT');
  await accept().click();
  await expect(publication).toContainText('approved');
  const review = operations.find(row => row.body.action === 'reviewPublication');
  expect(review.body.input.contentHash).toMatch(/^[a-f0-9]{64}$/);
  expect(review.body.input).not.toHaveProperty('reviewerId');
  await panel.locator('[data-evolution-source-view]').click();
  await expect(panel.locator('[data-evolution-result]')).toContainText('SYNTHETIC_SOURCE_10001');
  await panel.locator('h3').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('p3-desktop.png'), fullPage: true });
  await panel.getByText('新增基线、成长观察或流程建议', { exact: true }).click();
  const operation = panel.locator('[data-evolution-operation]');
  await operation.locator('[name="action"]').selectOption('proposeProcedure');
  await panel.locator('[data-evolution-template]').click();
  let input = JSON.parse(await operation.locator('textarea').inputValue());
  input.spec.outputFormat = 'SYNTHETIC_EDITABLE_FORMAT';
  await operation.locator('textarea').fill(JSON.stringify(input));
  await operation.locator('button[type="submit"]').click(); await accept().click();
  const procedure = panel.locator('[data-evolution-family]').filter({ hasText: 'SYNTHETIC_EDITABLE_FORMAT' });
  await expect(procedure).toContainText('candidate');
  await procedure.locator('[data-evolution-action="edit-procedure"]').click();
  input = JSON.parse(await operation.locator('textarea').inputValue());
  expect(input.expectedVersion).toBe(1); expect(input.familyId).toBeTruthy();
  input.spec.outputFormat = 'SYNTHETIC_REVISED_FORMAT';
  await operation.locator('textarea').fill(JSON.stringify(input));
  await operation.locator('button[type="submit"]').click(); await accept().click();
  await expect(panel).toContainText('SYNTHETIC_REVISED_FORMAT');
  await config.locator('[name="enabled"]').uncheck();
  await config.locator('button').click();
  await expect(panel.locator('[data-evolution-status]')).toContainText('P3 已停用');
  await page.reload(); await switchTo(page, 'memory-v2');
  await expect(config.locator('[name="enabled"]')).not.toBeChecked();
  await expect(panel).toContainText('SYNTHETIC_REVISED_FORMAT');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(await page.locator('#view-memory-v2').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await panel.locator('h3').scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('p3-narrow.png'), fullPage: true });
  await panel.locator('[data-evolution-source-forget]').click(); await accept().click();
  await expect(cancel()).toBeVisible();
  const canceled = page.waitForResponse(response => response.url().endsWith('/evolution/forget/cancel'));
  await cancel().click(); expect((await canceled).status()).toBe(200);
  await page.reload(); await switchTo(page, 'memory-v2');
  await page.locator('#memory-v2-scope').selectOption(first.scope_id);
  await expect(panel).toContainText('SYNTHETIC_REVISED_FORMAT');
  await expect(panel.locator('[data-evolution-action="forget-commit"]')).toHaveCount(0);
  expect(operations.filter(row => row.action === 'forget/commit')).toHaveLength(0);
  await panel.locator('[data-evolution-source-forget]').click(); await accept().click(); await accept().click();
  await expect(panel.locator('[data-evolution-source] option')).toHaveCount(2);
  await page.locator('#memory-v2-scope').selectOption(other.scope_id);
  await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10002');
  expect(errors).toEqual([]);
  expect(warnings.filter(message => /QARegistry|icons|module/i.test(message))).toEqual([]);
});

test('P3 rejects stale confirmations and late source/record responses after the selected scope changes', async ({ page }) => {
  const errors = collectPageErrors(page), operations = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/evolution/operate')) operations.push(request.postDataJSON());
  });
  await login(page); await page.goto('/'); await switchTo(page, 'memory-v2');
  const scopes = (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes;
  const first = scopes.find(scope => scope.peer_id === '10004'), other = scopes.find(scope => scope.peer_id === '10003');
  const select = page.locator('#memory-v2-scope'), panel = page.locator('#memory-v2-evolution');
  await select.selectOption(first.scope_id);
  const publication = panel.locator('[data-evolution-family]').filter({ hasText: 'SYNTHETIC_REVIEWED_GENERAL_TEXT' });
  for (const key of ['privacy', 'generality', 'narrative']) await publication.locator(`[data-review="${key}"]`).check();
  await publication.locator('[data-evolution-action="approve"]').click();
  await select.selectOption(other.scope_id);
  await page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]').click();
  await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10003');
  expect(operations.filter(row => row.action === 'reviewPublication')).toHaveLength(0);

  await select.selectOption(first.scope_id);
  await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10004');
  let releaseSource, sourceArrived;
  const sourceGate = new Promise(resolve => { releaseSource = resolve; });
  const sourceStarted = new Promise(resolve => { sourceArrived = resolve; });
  await page.route('**/api/memory-v2/evolution/source', async route => {
    const response = await route.fetch(); sourceArrived(); await sourceGate;
    await route.fulfill({ response });
  }, { times: 1 });
  await panel.locator('[data-evolution-source-view]').click(); await sourceStarted;
  await select.selectOption(other.scope_id);
  await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10003');
  const sourceFinished = page.waitForResponse(response => response.url().endsWith('/evolution/source'));
  releaseSource(); await sourceFinished;
  await expect(panel.locator('[data-evolution-result]')).toBeEmpty();

  let releaseRecords, recordsArrived;
  const recordsGate = new Promise(resolve => { releaseRecords = resolve; });
  const recordsStarted = new Promise(resolve => { recordsArrived = resolve; });
  await page.route('**/api/memory-v2/evolution/records', async route => {
    if (route.request().postDataJSON().scopeId !== first.scope_id) return route.continue();
    const response = await route.fetch(); recordsArrived(); await recordsGate;
    await route.fulfill({ response });
  });
  await select.selectOption(first.scope_id); await recordsStarted;
  await select.selectOption(other.scope_id);
  await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10003');
  const recordsFinished = page.waitForResponse(response => response.url().endsWith('/evolution/records')
    && response.request().postDataJSON().scopeId === first.scope_id);
  releaseRecords(); await recordsFinished;
  await expect(panel).not.toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10004');
  expect(errors).toEqual([]);
});

test('P3 promotes a verified procedure, records authentic rework, appends rollback and recovers interrupted source cleanup', async ({ page }) => {
  const errors = collectPageErrors(page);
  await login(page);
  const saved = await page.request.post('/api/config', { data: { memoryV2: { evolution: { enabled: true } } } });
  expect(saved.ok()).toBe(true);
  await page.goto('/'); await switchTo(page, 'memory-v2');
  const scopes = (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes;
  const selected = scopes.find(scope => scope.peer_id === '10003');
  const identity = { scopeId: selected.scope_id, actorId: '10003' };
  const panel = page.locator('#memory-v2-evolution');
  const select = page.locator('#memory-v2-scope');
  const accept = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]');
  await select.selectOption(selected.scope_id);
  let records = await (await page.request.post('/api/memory-v2/evolution/records', { data: identity })).json();
  const family = records.families.find(item => item.name === 'synthetic-verified-mail');
  const procedure = panel.locator(`[data-evolution-family="${family.id}"]`);
  await procedure.locator('[data-evolution-action="skill"]').click(); await accept().click();
  await expect(procedure).toContainText('"stage": "skill"');
  records = await (await page.request.post('/api/memory-v2/evolution/records', { data: identity })).json();
  const source = records.sources.find(item => item.type === 'event' && item.kind === 'user');
  const details = await (await page.request.post('/api/memory-v2/evolution/source', { data: { ...identity, source: { type: source.type, id: source.id } } })).json();
  const current = records.families.find(item => item.id === family.id).versions.find(item => item.is_current);
  await panel.getByText('新增基线、成长观察或流程建议', { exact: true }).click();
  const operation = panel.locator('[data-evolution-operation]');
  await operation.locator('[name="action"]').selectOption('recordProcedureRework');
  await operation.locator('textarea').fill(JSON.stringify({ familyId: family.id, expectedVersion: current.version,
    runId: details.source.directive.runId, source: { type: source.type, id: source.id } }));
  await operation.locator('button[type="submit"]').click(); await accept().click();
  await expect(procedure).toContainText('paused');
  await expect(procedure.locator('[data-evolution-action="skill"]')).toHaveCount(0);
  const growth = records.families.find(item => item.kind === 'growth');
  const growthArticle = panel.locator(`[data-evolution-family="${growth.id}"]`);
  await growthArticle.locator('[data-rollback-version]').fill('0');
  await growthArticle.locator('[data-evolution-action="rollback"]').click(); await accept().click();
  await expect(growthArticle).toContainText('版本 4');
  await expect(growthArticle).toContainText('revoked');

  await page.route('**/api/memory-v2/evolution/forget/commit', route => route.abort('failed'), { times: 1 });
  await panel.locator('[data-evolution-source-forget]').click(); await accept().click(); await accept().click();
  await expect(panel.locator('[data-evolution-status]')).toContainText('删除尚未完成');
  await page.reload(); await switchTo(page, 'memory-v2'); await select.selectOption(selected.scope_id);
  await expect(panel.locator('[data-evolution-action="forget-commit"]')).toHaveCount(1);
  await panel.locator('[data-evolution-action="forget-commit"]').click(); await accept().click();
  await expect(panel.locator('[data-evolution-action="forget-commit"]')).toHaveCount(0);
  await expect(panel.locator('[data-evolution-status]')).toContainText('P3 运行中');
  await expect(panel.locator(`[data-evolution-source] option[value="event:${source.id}"]`)).toHaveCount(0);
  expect(errors).toEqual(['console: Failed to load resource: net::ERR_FAILED']);
});

for (const kind of ['operate', 'source deletion']) {
  for (const outcome of ['success', 'failure']) {
    test(`P3 ignores late ${kind} write ${outcome} after switching scope`, async ({ page }) => {
      const errors = collectPageErrors(page), refreshes = [], writes = [];
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (['/api/memory-v2/status', '/api/memory-v2/scopes', '/api/memory-v2/evolution/records'].includes(path)) refreshes.push(path);
        if (request.method() === 'POST' && /\/evolution\/(operate|forget\/(plan|commit|cancel))$/.test(path)) writes.push(path);
      });
      await login(page);
      expect((await page.request.post('/api/config', { data: { memoryV2: { enabled: true,
        evolution: { enabled: true } } } })).ok()).toBe(true);
      await page.goto('/'); await switchTo(page, 'memory-v2');
      const scopes = (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes;
      const first = scopes.find(scope => scope.peer_id === '10002'), other = scopes.find(scope => scope.peer_id === '10004');
      const identity = { scopeId: first.scope_id, actorId: '10002' };
      const snapshot = async () => (await page.request.post('/api/memory-v2/evolution/records', { data: identity })).json();
      const before = await snapshot(), growth = before.families.find(family => family.kind === 'growth');
      const previousVersion = growth.versions.find(version => version.is_current).version;
      const select = page.locator('#memory-v2-scope'), panel = page.locator('#memory-v2-evolution');
      const feedback = page.locator('#memory-v2-feedback');
      const accept = () => page.locator('.model-modal-overlay:not(.closing) [data-confirm-accept]');
      await select.selectOption(first.scope_id);
      await expect(panel.locator('[data-evolution-source] option')).toHaveCount(before.sources.length);
      const sourceValue = await panel.locator('[data-evolution-source]').inputValue();
      const endpoint = kind === 'operate' ? 'operate' : 'forget/commit';
      let release, arrived;
      const gate = new Promise(resolve => { release = resolve; });
      const started = new Promise(resolve => { arrived = resolve; });
      await page.route(`**/api/memory-v2/evolution/${endpoint}`, async route => {
        // The real write finishes before its response is held; losing the UI
        // ticket must neither undo it nor cause a retry, even on a lost receipt.
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        arrived(); await gate;
        if (outcome === 'failure') await route.fulfill({ status: 503, contentType: 'application/json',
          body: JSON.stringify({ error: 'SYNTHETIC_LATE_WRITE_RECEIPT', code: 'SYNTHETIC_LATE_WRITE_RECEIPT' }) });
        else await route.fulfill({ response });
      }, { times: 1 });
      if (kind === 'operate') {
        await panel.locator(`[data-evolution-family="${growth.id}"] [data-evolution-action="rollback"]`).click();
        await accept().click();
      } else {
        await panel.locator('[data-evolution-source-forget]').click();
        await accept().click(); await accept().click();
      }
      await started;
      await select.selectOption(other.scope_id);
      await expect(panel).toContainText('SYNTHETIC_LOCAL_BEHAVIOR_10004');
      await panel.locator('[data-evolution-source-view]').click();
      await expect(panel.locator('[data-evolution-result]')).toContainText('SYNTHETIC_SOURCE_10004');
      await panel.locator('[data-evolution-action="approve"]').click();
      await expect(feedback).toContainText('请逐项核对');
      const currentFeedback = await feedback.textContent(), currentResult = await panel.locator('[data-evolution-result]').textContent();
      const refreshCount = refreshes.length, writeCount = writes.length;
      const finished = page.waitForEvent('requestfinished', request => new URL(request.url()).pathname === `/api/memory-v2/evolution/${endpoint}`);
      release(); await finished;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect.soft(await feedback.textContent()).toBe(currentFeedback);
      expect.soft(await panel.locator('[data-evolution-result]').textContent()).toBe(currentResult);
      expect.soft(refreshes).toHaveLength(refreshCount);
      expect(writes).toHaveLength(writeCount);
      const after = await snapshot();
      if (kind === 'operate') expect(after.families.find(family => family.id === growth.id).versions.find(version => version.is_current).version).toBe(previousVersion + 1);
      else expect(after.sources.map(source => `${source.type}:${source.id}`)).not.toContain(sourceValue);
      expect(errors).toEqual(outcome === 'failure'
        ? ['console: Failed to load resource: the server responded with a status of 503 (Service Unavailable)'] : []);
    });
  }
}
