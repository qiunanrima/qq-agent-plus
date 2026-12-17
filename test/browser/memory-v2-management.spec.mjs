/* global document, innerWidth */
import { expect, test } from '@playwright/test';
import { collectPageErrors, login, switchTo } from './helpers.mjs';

test('memory management remains accessible through experiments and persists its runtime switch', async ({page}) => {
  await login(page);
  const initial = {enabled:false,graduated:false};
  const reset = async () => expect((await page.request.post('/api/config',{data:{memoryV2:initial}})).ok()).toBe(true);
  await reset();
  const errors = collectPageErrors(page);
  try {
    await page.goto('/');
    await switchTo(page,'settings');
    await page.getByRole('button',{name:'实验功能',exact:true}).click();
    await page.locator('#memory-v2-open').click();
    const status = page.locator('#memory-v2-status');
    await expect(status).toContainText('已停用');
    await page.setViewportSize({width:390,height:844});
    await page.locator('#memory-v2-runtime').check();
    await expect(status).toContainText('运行中');
    await page.locator('#memory-v2-refresh').click();
    await expect(page.locator('#memory-v2-runtime')).toBeChecked();
    const cfg = await (await page.request.get('/api/config')).json();
    expect(cfg.memoryV2).toMatchObject({enabled:true,graduated:false});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+2)).toBe(true);
    await page.locator('#memory-v2-runtime').uncheck();
    await expect(status).toContainText('已停用');
    expect(errors).toEqual([]);
  } finally { await reset(); }
});
