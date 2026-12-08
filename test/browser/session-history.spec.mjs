/* global document, innerWidth */
import { expect, test } from '@playwright/test';
import { login, switchTo } from './helpers.mjs';
import { sessionHistoryFixtures, topicHistoryText, continuationText, privateTexts } from '../fixtures/session-history.mjs';

for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
  test(`会话历史计数与续接检查器：${viewport.width}px 合成回放`, async ({ page }, testInfo) => {
    const errors = [], external = [];
    page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
    page.on('console', message => {
      if (message.type() === 'error' || /\[QARegistry\]/.test(message.text())) errors.push(message.text());
    });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1') return route.fallback();
      external.push(url.origin);
      return route.abort('blockedbyclient');
    });
    const records = sessionHistoryFixtures(), sessions = Object.values(records);
    await page.route('**/api/sessions**', route => {
      expect(route.request().method()).toBe('GET');
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/sessions') return route.fulfill({ json: { sessions } });
      const record = sessions.find(session => pathname === `/api/sessions/${session.id}`);
      expect(record, `Unexpected session request: ${pathname}`).toBeTruthy();
      return route.fulfill({ json: record });
    });
    await page.route('**/api/chats/*/decisions*', route => route.fulfill({ json: { decisions: [] } }));
    await login(page);
    await page.setViewportSize(viewport);
    await page.goto('/');
    await switchTo(page, 'sessions');
    const detail = page.locator('#session-detail');
    const panel = detail.locator('.context-inspector');
    const body = panel.locator('.context-tab-body');
    const summary = panel.locator('.context-request-summary');
    const select = async record => {
      if (viewport.width === 390 && await detail.locator('#session-mobile-back').isVisible()) {
        await detail.locator('#session-mobile-back').click();
      }
      await page.locator(`.session-item[data-id="${record.id}"]`).click();
      await expect(panel).toBeVisible();
    };
    const tab = name => panel.locator(`[data-context-tab="${name}"]`);
    const noOverflow = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await body.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    };

    await select(records.topic);
    await expect(summary).toContainText('提示词历史 3 条 · 生命周期续接 0 条');
    await tab('injected').click();
    await expect(tab('injected')).toHaveText('生命周期续接 · 0');
    await expect(tab('injected')).toHaveAttribute('aria-selected', 'true');
    await expect(body).toContainText('本轮没有续接上一生命周期的消息。会话历史可在完整输入中查看。');
    await expect(body).not.toContainText(topicHistoryText);
    await noOverflow();
    await tab('input').click();
    await expect(tab('input')).toHaveAttribute('aria-selected', 'true');
    await expect(body.locator('.context-msg-body')).toContainText(['合成系统提示', topicHistoryText]);
    await noOverflow();
    // The detail pane scrolls independently; a full-page screenshot alone can
    // miss the inspector. Align its summary so counts, tabs and bodies are visible.
    await summary.evaluate(node => node.scrollIntoView({ block: 'start' }));
    await expect(body.locator('.context-msg-body').last()).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`topic-history-${viewport.width}.png`), fullPage: true });
    await body.screenshot({ path: testInfo.outputPath(`topic-body-${viewport.width}.png`) });

    await select(records.continuation);
    await expect(summary).toContainText('提示词历史 3 条 · 生命周期续接 2 条');
    await expect(summary).not.toContainText('提示词历史 7 条');
    await tab('injected').click();
    await expect(tab('injected')).toHaveText('生命周期续接 · 2');
    await expect(body).toContainText(continuationText);
    await expect(body).not.toContainText(topicHistoryText);
    await noOverflow();
    await tab('input').click();
    await expect(body).toContainText(topicHistoryText);
    await noOverflow();

    await select(records.legacy);
    await expect(summary).toContainText('提示词历史 未记录 · 生命周期续接 0 条');
    await expect(summary).not.toContainText('提示词历史 9 条');
    await noOverflow();

    await select(records.privateSession);
    for (const name of ['injected', 'input', 'reasoning']) {
      await tab(name).click();
      await expect(tab(name)).toHaveAttribute('aria-selected', 'true');
      await expect(summary).toContainText('历史正文已隐藏');
      await expect(summary).not.toContainText('提示词历史');
      await expect(tab('injected')).toHaveText('生命周期续接 · 已隐藏');
      await expect(body).toContainText('本轮使用私有上下文，正文已隐藏。');
      for (const text of privateTexts) await expect(detail).not.toContainText(text);
      await expect(body.locator('.context-raw-json')).toHaveCount(0);
      await noOverflow();
    }
    await summary.evaluate(node => node.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: testInfo.outputPath(`private-history-${viewport.width}.png`), fullPage: true });
    await body.screenshot({ path: testInfo.outputPath(`private-body-${viewport.width}.png`) });
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
  });
}
