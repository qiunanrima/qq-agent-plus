/* global document, innerWidth */
import { test, expect } from '@playwright/test';
import { login, switchTo, collectPageErrors } from '../browser/helpers.mjs';

const disabled = { enabled: false, proceduresEnabled: false, crossScopeEnabled: false, maxContextChars: 800 };

// Every mutation under test is made with real page controls. Authenticated HTTP
// reads provide an independent oracle for versions, provenance and redaction.
for (const [width, actorId] of [[1280, '10005'], [390, '10006']]) {
  test(`P3 complete management lifecycle at ${width}px with isolated synthetic provenance`, async ({ page }, testInfo) => {
    const errors = collectPageErrors(page), warnings = [], operations = [], unexpectedRequests = [];
    page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/evolution/operate')) operations.push(request.postDataJSON());
      if (!request.url().startsWith(testInfo.project.use.baseURL + '/') && /^https?:/.test(request.url())) unexpectedRequests.push(request.url());
    });
    await page.route('**/*', route => {
      const url = route.request().url();
      return url.startsWith(testInfo.project.use.baseURL + '/') || !/^https?:/.test(url) ? route.continue() : route.abort('blockedbyclient');
    });
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await login(page);
    // The second viewport gets its own source scope and resets only synthetic
    // feature flags; the first verifies the fixture's actual default-off state.
    if (width === 390) expect((await page.request.post('/api/config', { data: {
      memoryV2: { enabled: false, graduated: false, evolution: disabled }
    } })).ok()).toBe(true);
    const initial = await (await page.request.get('/api/config')).json();
    expect(initial.memoryV2).toMatchObject({ enabled: false, graduated: false, evolution: disabled });
    await page.goto('/'); await switchTo(page, 'settings');
    await page.getByRole('button', { name: '实验功能', exact: true }).click();
    await expect(page.locator('#memory-v2-enabled')).not.toBeChecked();
    await expect(page.locator('[data-tab="memory-v2"]')).toHaveClass(/hidden/);
    await expect(page.locator('#experiment-memory-v2')).not.toContainText('操作参数');
    await page.locator('#memory-v2-enabled').check();
    await expect.poll(async () => (await (await page.request.get('/api/config')).json()).memoryV2.enabled).toBe(true);
    await expect(page.locator('[data-tab="memory-v2"]')).toHaveClass(/hidden/);
    const modal = () => page.locator('.model-modal-overlay:not(.closing)');
    const accept = () => modal().locator('[data-confirm-accept]');
    const cancel = () => modal().locator('[data-confirm-cancel]');
    await page.locator('#memory-v2-graduate').click(); await accept().click();
    await expect(page.locator('[data-tab="memory-v2"]')).not.toHaveClass(/hidden/);
    await page.locator('#memory-v2-open').click();
    const scopes = (await (await page.request.get('/api/memory-v2/scopes')).json()).scopes;
    const selected = scopes.find(scope => scope.peer_id === actorId);
    const other = scopes.find(scope => scope.peer_id !== actorId);
    expect(selected).toBeTruthy(); expect(other).toBeTruthy();
    const identity = { scopeId: selected.scope_id, actorId };
    const otherIdentity = { scopeId: other.scope_id, actorId: other.peer_id };
    const otherBefore = await (await page.request.post('/api/memory-v2/evolution/records', { data: otherIdentity })).json();
    const snapshot = async () => {
      const response = await page.request.post('/api/memory-v2/evolution/records', { data: identity });
      expect(response.ok()).toBe(true); return response.json();
    };
    await page.locator('#memory-v2-scope').selectOption(selected.scope_id);
    const panel = page.locator('#memory-v2-evolution');
    const config = panel.locator('[data-evolution-config]');
    const feedback = page.locator('#memory-v2-feedback');
    await expect(panel.locator('[data-evolution-status]')).toContainText('P3 已停用');
    for (const key of ['enabled', 'proceduresEnabled', 'crossScopeEnabled']) await expect(config.locator(`[name="${key}"]`)).not.toBeChecked();
    await config.locator('[name="enabled"]').check();
    await config.locator('[name="proceduresEnabled"]').check();
    await config.locator('button').click();
    await expect(panel.locator('[data-evolution-status]')).toContainText('P3 运行中');
    let data = await snapshot();
    expect(data.families).toEqual([]); expect(data.sources).toHaveLength(3);
    const sources = [...data.sources].sort((a, b) => a.occurredAt - b.occurredAt).map(({ type, id }) => ({ type, id }));
    await panel.locator('[data-evolution-source]').selectOption(`event:${sources[0].id}`);
    await panel.locator('[data-evolution-source-view]').click();
    await expect(panel.locator('[data-evolution-result]')).toContainText(`SYNTHETIC_SOURCE_${actorId}_0`);
    await expect(panel.locator('[data-evolution-result]')).toContainText('claims in its text remain user reports');

    const noOverflow = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      expect(await page.locator('#view-memory-v2').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      // Check actual controls as well as the document: overflow:hidden must not
      // hide a textarea, select or button outside the viewport.
      const outside = await panel.locator('button, input, select, textarea').evaluateAll(elements => elements.filter(element => {
        if (!element.getClientRects().length) return false;
        const rect = element.getBoundingClientRect(); return rect.left < -1 || rect.right > innerWidth + 1;
      }).map(element => element.outerHTML.slice(0, 160)));
      expect(outside).toEqual([]);
    };
    const operation = panel.locator('[data-evolution-operation]');
    const openOperation = async () => {
      if (!await operation.isVisible()) await panel.getByText('新增基线、成长观察或流程建议', { exact: true }).click();
    };
    const submit = async (action, input, confirm = true) => {
      await openOperation();
      await operation.locator('[name="action"]').selectOption(action);
      await operation.locator('textarea').fill(JSON.stringify(input, null, 2));
      await operation.locator('button[type="submit"]').click();
      if (!confirm) { await cancel().click(); return; }
      const response = page.waitForResponse(response => response.url().endsWith('/evolution/operate'));
      await accept().click(); expect((await response).ok()).toBe(true);
      await expect(feedback).toHaveText('P3 建议已保存');
      await expect(panel.locator('[data-evolution-records]')).not.toHaveText('正在读取 P3 记录');
    };
    const behavior = `P3_ACCEPTANCE_BEHAVIOR_${actorId}`;
    const proposal = { name: `acceptance-growth-${actorId}`, domain: 'knowledge', baselineId: data.baselines[0].id,
      source: sources[0], behavior, expectedVersion: 0 };
    await submit('recordGrowth', proposal, false);
    expect(operations).toHaveLength(0); expect((await snapshot()).families).toEqual([]);
    let growth;
    for (let index = 0; index < 3; index++) {
      await submit('recordGrowth', index === 0 ? proposal : {
        familyId: growth.id, source: sources[index], behavior, expectedVersion: index
      });
      data = await snapshot(); growth = data.families.find(family => family.kind === 'growth');
      const current = growth.versions.find(version => version.is_current);
      expect(current).toMatchObject({ version: index + 1, status: index === 2 ? 'active' : 'candidate' });
      expect(current.body.supportDays).toBe(index + 1);
      if (index === 2) { expect(current.body.behaviors).toEqual([behavior]); expect(current.body.stability).toBe(14); }
    }
    const growthArticle = panel.locator(`[data-evolution-family="${growth.id}"]`);
    await expect(growthArticle).toContainText(behavior);
    await config.locator('[name="crossScopeEnabled"]').check(); await config.locator('button').click();
    await expect(modal()).toContainText('此开关不会自动批准任何条目'); await cancel().click();
    expect((await (await page.request.get('/api/config')).json()).memoryV2.evolution.crossScopeEnabled).toBe(false);
    await config.locator('button').click(); await accept().click();
    await expect(feedback).toHaveText('P3 设置已保存');
    await expect(config.locator('[name="crossScopeEnabled"]')).toBeChecked();
    const publicationText = `P3_ACCEPTANCE_GENERAL_TEXT_${actorId}: compare independent evidence before generalizing.`;
    await submit('proposePublication', { growthIds: [growth.versions.find(version => version.is_current).id],
      category: 'general_knowledge', text: publicationText });
    data = await snapshot();
    const publication = data.families.find(family => family.kind === 'publication');
    const reviewArticle = panel.locator(`[data-evolution-family="${publication.id}"]`);
    const approve = reviewArticle.locator('[data-evolution-action="approve"]');
    for (const key of ['privacy', 'generality', 'narrative']) {
      await approve.click(); await expect(feedback).toContainText('请逐项核对');
      expect(operations.filter(row => row.action === 'reviewPublication')).toHaveLength(0);
      await reviewArticle.locator(`[data-review="${key}"]`).check();
    }
    await approve.click(); await expect(modal()).toContainText(`批准跨会话使用这份原文：\n${publicationText}`);
    await noOverflow();
    await page.screenshot({ path: testInfo.outputPath(`p3-${width}-exact-review.png`), fullPage: true });
    await cancel().click(); expect(operations.filter(row => row.action === 'reviewPublication')).toHaveLength(0);
    await approve.click(); await accept().click(); await expect(reviewArticle).toContainText('approved');
    const review = operations.find(row => row.action === 'reviewPublication');
    expect(review.input.contentHash).toBe(publication.versions.find(version => version.is_current).body.contentHash);
    expect(review.input.review).toEqual({ privacy: 'no_private_facts', generality: 'reusable', narrative: 'no_identifying_events_or_phrasing' });
    expect(review.input).not.toHaveProperty('reviewerId');

    await panel.locator('[data-evolution-source]').selectOption(`event:${sources[0].id}`);
    await openOperation(); await operation.locator('[name="action"]').selectOption('proposeProcedure');
    await panel.locator('[data-evolution-template]').click();
    let input = JSON.parse(await operation.locator('textarea').inputValue());
    const originalFormat = `P3_ACCEPTANCE_FORMAT_${actorId}`, revisedFormat = `P3_ACCEPTANCE_REVISED_${actorId}`;
    input.name = `acceptance-mail-${actorId}`; input.spec.outputFormat = originalFormat;
    expect(input.source).toEqual(sources[0]);
    await submit('proposeProcedure', input);
    data = await snapshot(); const procedure = data.families.find(family => family.kind === 'procedure');
    const procedureArticle = panel.locator(`[data-evolution-family="${procedure.id}"]`);
    await expect(procedureArticle).toContainText('candidate');
    await panel.locator('[data-evolution-source]').selectOption(`event:${sources[0].id}`);
    await procedureArticle.locator('[data-evolution-action="edit-procedure"]').click();
    input = JSON.parse(await operation.locator('textarea').inputValue());
    expect(input).toMatchObject({ familyId: procedure.id, expectedVersion: 1 });
    expect(input.source).toEqual(sources[0]);
    expect(input.spec).toMatchObject({ steps: ['mail.read'], effects: ['read'], outputFormat: originalFormat });
    input.spec.outputFormat = revisedFormat; await submit('proposeProcedure', input);
    await expect(procedureArticle).toContainText(revisedFormat); await expect(procedureArticle).toContainText('版本 2');
    await growthArticle.locator('[data-rollback-version]').fill('1');
    await growthArticle.locator('[data-evolution-action="rollback"]').click(); await cancel().click();
    expect(operations.filter(row => row.action === 'rollbackGrowth')).toHaveLength(0);
    await growthArticle.locator('[data-evolution-action="rollback"]').click(); await accept().click();
    await expect(growthArticle).toContainText('版本 4');
    data = await snapshot();
    const compensated = data.families.find(family => family.id === growth.id);
    expect(compensated.versions.map(version => version.version).sort()).toEqual([1, 2, 3, 4]);
    expect(compensated.versions.find(version => version.version === 3).body.behaviors).toEqual([behavior]);
    expect(compensated.versions.find(version => version.is_current)).toMatchObject({
      version: 4, status: 'candidate', body: { reason: 'admin_compensation', supportDays: 1 }
    });
    await noOverflow();
    await growthArticle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`p3-${width}-management.png`), fullPage: true });
    await procedureArticle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`p3-${width}-procedure.png`), fullPage: true });

    const retained = await snapshot();
    for (const key of ['enabled', 'proceduresEnabled', 'crossScopeEnabled']) await config.locator(`[name="${key}"]`).uncheck();
    await config.locator('button').click(); await expect(panel.locator('[data-evolution-status]')).toContainText('P3 已停用');
    await page.locator('#memory-v2-runtime').uncheck(); await expect(page.locator('#memory-v2-status')).toContainText('已停用');
    await page.reload(); await switchTo(page, 'memory-v2');
    await page.locator('#memory-v2-scope').selectOption(selected.scope_id);
    await expect(config.locator('[name="enabled"]')).not.toBeChecked();
    await expect(page.locator('#memory-v2-runtime')).not.toBeChecked();
    expect((await snapshot()).families).toEqual(retained.families);
    await expect(procedureArticle).toContainText(revisedFormat);
    await panel.locator('[data-evolution-source]').selectOption(`event:${sources[0].id}`);
    await panel.locator('[data-evolution-source-view]').click();
    await expect(panel.locator('[data-evolution-result]')).toContainText(`SYNTHETIC_SOURCE_${actorId}_0`);
    await noOverflow();
    await procedureArticle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`p3-${width}-disabled.png`), fullPage: true });

    await panel.locator('[data-evolution-source-forget]').click(); await accept().click();
    await expect(modal()).toContainText('历史成长、流程和发布内容');
    const canceled = page.waitForResponse(response => response.url().endsWith('/evolution/forget/cancel'));
    await cancel().click(); expect((await canceled).ok()).toBe(true);
    expect((await snapshot()).families).toEqual(retained.families);
    await panel.locator('[data-evolution-source]').selectOption(`event:${sources[0].id}`);
    await panel.locator('[data-evolution-source-forget]').click(); await accept().click();
    const deleted = page.waitForResponse(response => response.url().endsWith('/evolution/forget/commit'));
    await accept().click(); expect((await deleted).ok()).toBe(true);
    await expect(panel.locator(`[data-evolution-source] option[value="event:${sources[0].id}"]`)).toHaveCount(0);
    data = await snapshot(); expect(data.pending).toEqual([]);
    const allHistory = JSON.stringify(data.families);
    for (const text of [behavior, publicationText, originalFormat, revisedFormat]) expect(allHistory).not.toContain(text);
    for (const familyId of [growth.id, procedure.id, publication.id]) {
      const family = data.families.find(item => item.id === familyId);
      const old = retained.families.find(item => item.id === familyId);
      for (const version of old.versions) expect(family.versions.find(item => item.id === version.id)).toMatchObject({ status: 'redacted', body: {} });
    }
    expect(errors).toEqual([]);
    // Actual UI rollback of the deleted active version must fail and cannot
    // recreate source text, procedure bodies or the approved publication.
    await growthArticle.locator('[data-rollback-version]').fill('3');
    await growthArticle.locator('[data-evolution-action="rollback"]').click();
    const refused = page.waitForResponse(response => response.url().endsWith('/evolution/operate'));
    await accept().click(); const refusal = await refused;
    expect(refusal.status()).toBe(503); expect(await refusal.json()).toMatchObject({ code: 'REDACTED_VERSION' });
    await expect(feedback).toContainText('REDACTED_VERSION');
    await page.reload(); await switchTo(page, 'memory-v2');
    await page.locator('#memory-v2-scope').selectOption(selected.scope_id);
    const afterReload = await snapshot();
    for (const text of [behavior, publicationText, originalFormat, revisedFormat]) {
      expect(JSON.stringify(afterReload.families)).not.toContain(text); await expect(panel).not.toContainText(text);
    }
    expect(afterReload.sources).toHaveLength(2); expect(afterReload.pending).toEqual([]);
    await noOverflow();
    await growthArticle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`p3-${width}-redacted.png`), fullPage: true });
    await page.locator('#memory-v2-scope').selectOption(other.scope_id);
    await expect(panel.locator('[data-evolution-source] option')).toHaveCount(otherBefore.sources.length);
    const otherAfter = await (await page.request.post('/api/memory-v2/evolution/records', { data: otherIdentity })).json();
    expect(otherAfter.families).toEqual(otherBefore.families); expect(otherAfter.sources).toEqual(otherBefore.sources);
    expect(warnings.filter(message => /QARegistry|icons|module/i.test(message))).toEqual([]);
    expect(unexpectedRequests).toEqual([]);
    // A single deliberate rejected rollback produces a Chromium HTTP console
    // error. No uncaught JS/module error or unrelated failed resource is allowed.
    expect(errors).toHaveLength(1);
    expect(errors).toEqual(['console: Failed to load resource: the server responded with a status of 503 (Service Unavailable)']);
  });
}
