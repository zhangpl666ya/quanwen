// 量交互：500 页的 PDF 加 300 条问答，滚动、画线、流式回答时的长任务，和点击后多久有反应。
// 用法：node test/perf.mjs [输出.json]；QW_ROOT 指向别的版本可以对照
import * as fs from 'node:fs';
import { join } from 'node:path';
import { draw, home, openPage, start, closeBrowser, root } from './helpers.mjs';

const cleanups = [], t = { after: f => cleanups.unshift(f) };
const out = { 版本: root };
try {
  const h = home(t, { pages: 500 });
  const s0 = await start(t, h);
  await s0.stop();
  const para = n => `第 ${n} 条的回答：把局部变化写成**线性近似**，误差是 $O(\\Delta x^2)$。\n\n$$f(x)=f(x_0)+f'(x_0)\\Delta x+\\int_{x_0}^{x}(x-t)f''(t)\\,dt$$\n\n1. 先看定义 $\\Delta x = x-x_0$\n2. 再做**分部积分**\n\n\`\`\`python\nprint(${n})\n\`\`\`\n`;
  const items = Array.from({ length: 300 }, (_, i) => ({ id: `perf-${i}`, page: 1 + Math.floor(i * 5 / 3), anchor: { kind: 'page', page: 1 + Math.floor(i * 5 / 3), inner: { kind: 'region', x: 0.1, y: 0.1 + (i % 3) * 0.2, w: 0.5, h: 0.05 } }, q: `问题 ${i}`, a: para(i), at: new Date(1.7e12 + i * 1e6).toISOString() }));
  fs.writeFileSync(join(h.bookDir(), '记录.jsonl'), items.map(i => JSON.stringify(i) + '\n').join(''));
  const s = await start(t, h, { env: { QW_MOCK_DELAY: '12' } });
  const page = await openPage(t, s.url);
  await page.waitForFunction(() => document.querySelectorAll('.qa-item').length === 300);
  await page.waitForTimeout(2500);
  await page.evaluate(() => {
    window.__long = [];
    new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true });
  });
  await page.waitForTimeout(100);
  const span = async (name, f) => {
    const from = await page.evaluate(() => performance.now());
    await f();
    await page.waitForTimeout(300);
    const long = await page.evaluate(a => window.__long.filter(x => x[0] >= a).map(x => x[1]), from);
    out[name] = { 长任务数: long.length, 最长毫秒: Math.max(0, ...long), 各次: long.slice(0, 30) };
  };
  out.打开时 = await page.evaluate(() => ({ 长任务数: window.__long.length, 最长毫秒: Math.max(0, ...window.__long.map(x => x[1])) }));

  const pane = await page.locator('#doc-pane').boundingBox();
  await span('滚动', async () => {
    await page.mouse.move(pane.x + 300, pane.y + 400);
    for (let i = 0; i < 60; i++) { await page.mouse.wheel(0, 500); await page.waitForTimeout(25); }
    await page.evaluate(() => { document.querySelector('.pdf-page-input').value = '400'; });
    await page.locator('.pdf-page-input').fill('400'); await page.keyboard.press('Enter');
    await page.waitForTimeout(1500);
    await page.mouse.move(pane.x + 300, pane.y + 400);
    for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, 300); await page.waitForTimeout(25); }
  });
  await page.keyboard.press('2');
  const n = Number(await page.inputValue('.pdf-page-input')) + 1;
  await page.locator(`.pdf-page[data-page="${n}"]`).scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await span('画线', async () => {
    for (let k = 0; k < 8; k++) await draw(page, Array.from({ length: 30 }, (_, i) => [0.1 + i * 0.025, 0.12 + k * 0.03 + (i % 2) * 0.015]), n);
  });
  await span('流式回答', async () => {
    await page.fill('#more-text', '[[长 40]] 讲一遍');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#stop-btn:not([hidden])');
    await page.waitForSelector('#stop-btn', { state: 'hidden', timeout: 25000 });
  });
  // 点下去到画面变了用多久
  const click = async (name, sel, changed) => {
    out.点击 ??= {};
    out.点击[name] = await page.evaluate(`new Promise(done => {
      const t0 = performance.now(), el = document.querySelector(${JSON.stringify(sel)});
      const tick = () => { if (${changed}) done(Math.round(performance.now() - t0)); else if (performance.now() - t0 > 3000) done(-1); else requestAnimationFrame(tick); };
      for (const type of ['pointerdown', 'pointerup']) el.dispatchEvent(new PointerEvent(type, { bubbles: true }));
      el.click(); requestAnimationFrame(tick);
    })`);
  };
  await click('展开侧栏', '.pdf-bar .bar-icon', '!document.querySelector("#toc-drawer").hidden');
  await click('看标记列表', '[data-tab="marks"]', 'document.querySelectorAll(".mark-row").length > 300');
  await click('橡皮', '[data-mode="erase"]', 'document.querySelector(".pdf-tool.is-erase")');
  await click('设置', '#settings-btn', '!document.querySelector("#settings-pop").hidden');
  await click('书名', '#book-btn', '!document.querySelector("#book-pop").hidden');
  await click('搜索', '#search-btn', '!document.querySelector("#filter-bar").hidden');
  await click('只看当前页', '#filter-page', 'document.querySelector("#filter-page.is-on")');
  await click('撤销', '.pdf-hist button', '!document.querySelectorAll(".pdf-hist button")[1].disabled');
  out.页面报错 = page.errors;
} finally {
  for (const f of cleanups) await f();
  await closeBrowser();
}
console.log(JSON.stringify(out, null, 1).replace(/\n\s+(\d+,?)(?=\n)/g, ' $1'));
if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2));
