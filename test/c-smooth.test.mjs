// C：交互丝滑。都在真浏览器里点。设了 QW_SHOTS 就把关键画面存成截图
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { closeBrowser, draw, home, openPage, root, start, until, uuid } from './helpers.mjs';

after(closeBrowser);
const slow = { QW_MOCK_DELAY: '120' };
const readLog = h => !fs.existsSync(join(h.bookDir(), '记录.jsonl')) ? [] : fs.readFileSync(join(h.bookDir(), '记录.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const readMarks = h => JSON.parse(fs.readFileSync(join(h.bookDir(), '标注.json'), 'utf8')).marks;
const shot = (page, name) => process.env.QW_SHOTS && page.screenshot({ path: join(process.env.QW_SHOTS, `${name}.png`) });
const ring = y => [[0.2, y], [0.5, y], [0.5, y + 0.08], [0.2, y + 0.08], [0.2, y]];
const askMore = async (page, q) => { await page.fill('#more-text', q); await page.keyboard.press('Enter'); };
const pill = page => page.locator('#pane-note');

describe('C 交互丝滑', { concurrency: 4 }, () => {

test('C1 打了一半点到外面、刷新、点快捷追问，草稿都还在；问出去或点取消才清掉', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  await draw(page, ring(0.2));
  await page.fill('#ask-text', '为什么这里要取');
  await page.waitForTimeout(120); // 刚弹出的 80 毫秒里点外面不收（防误触），人没这么快
  await page.locator('.panel-head').click({ position: { x: 5, y: 5 } });
  assert.ok(await page.locator('#ask').isHidden());
  await draw(page, ring(0.4));
  assert.equal(await page.inputValue('#ask-text'), '为什么这里要取');
  await shot(page, 'C1-草稿还在');
  await page.keyboard.press('Escape');
  await page.reload(); await page.waitForSelector('.pdf-page canvas');
  await draw(page, ring(0.2));
  assert.equal(await page.inputValue('#ask-text'), '为什么这里要取');
  await page.getByRole('button', { name: '举个例子' }).click();
  await draw(page, ring(0.4));
  assert.equal(await page.inputValue('#ask-text'), '为什么这里要取');
  await page.keyboard.press('Enter');
  await until(() => readLog(h).some(i => i.q === '为什么这里要取'));
  await draw(page, ring(0.6));
  assert.equal(await page.inputValue('#ask-text'), '');
  assert.deepEqual(page.errors, []);
});

test('C2 流式回答：写完的段落不重画，选中的字不会没；结果和整篇解析一样', async t => {
  const h = home(t), s = await start(t, h, { env: slow }), page = await openPage(t, s.url);
  await askMore(page, '[[长 3]] 讲讲');
  await page.waitForSelector('.answer.is-streaming h3');
  await page.evaluate(() => {
    const p = document.querySelector('.answer p');
    window.__p = p;
    getSelection().selectAllChildren(p);
  });
  const picked = await page.evaluate(() => getSelection().toString());
  assert.ok(picked.length > 10);
  await page.waitForTimeout(700);
  assert.ok(await page.locator('.answer.is-streaming').count(), '还在出字');
  assert.equal(await page.evaluate(() => getSelection().toString()), picked);
  await shot(page, 'C2-边出字边选中');
  await page.waitForSelector('#stop-btn', { state: 'hidden', timeout: 15000 });
  assert.equal(await page.evaluate(() => window.__p.isConnected && getSelection().toString()), picked);
  const live = await page.locator('.answer').innerHTML();
  await page.reload(); await page.waitForSelector('.answer pre .code-copy');
  assert.equal(await page.locator('.answer').innerHTML(), live);
  assert.deepEqual(page.errors, []);
});

test('C3 在底部就跟着走；往上翻了不抢；点按钮接着跟', async t => {
  const h = home(t), s = await start(t, h, { env: { QW_MOCK_DELAY: '60' } });
  for (let i = 0; i < 3; i++) await s.ask({ id: uuid(), q: `旧的 ${i}` });
  const page = await openPage(t, s.url);
  const pos = () => page.evaluate(() => { const e = document.querySelector('#qa-scroll'); return { top: e.scrollTop, left: e.scrollHeight - e.scrollTop - e.clientHeight }; });
  await until(async () => (await pos()).left < 8);
  await askMore(page, '[[长 16]] 讲讲');
  await page.waitForSelector('.answer.is-streaming pre');
  // 量的时候可能正好夹在“字长了”和“跟上了”之间，多量几次
  const following = async () => { for (let i = 0; i < 5; i++) { await until(async () => (await pos()).left < 8, 400, '没跟在底部'); await page.waitForTimeout(80); } };
  await following();
  await page.locator('#qa-scroll').hover();
  await page.mouse.wheel(0, -500);
  await page.waitForTimeout(150);
  const a = await pos();
  await page.waitForTimeout(700);
  const b = await pos();
  assert.ok(Math.abs(a.top - b.top) < 2 && b.left > a.left, '停在原处，下面还在长');
  await shot(page, 'C3-往上翻了不抢');
  await page.click('#to-bottom');
  await following();
  assert.equal(await page.locator('.answer.is-streaming').count(), 1, '量的时候要还在答，不然没测到跟随');
  await page.waitForSelector('#stop-btn', { state: 'hidden', timeout: 15000 });
  await page.locator('#qa-scroll').hover();
  await page.mouse.wheel(0, -90000);
  await until(async () => (await pos()).top === 0);
  await askMore(page, '再问');
  await page.waitForTimeout(500);
  assert.equal((await pos()).top, 0, '翻在上面时提问也不强拉');
});

test('C4 选文件的框开着时，正在出的回答不停；选好就打开', async t => {
  const h = home(t), other = home(t, { seed: 'other', pages: 3 });
  const s = await start(t, h, { env: { QW_MOCK_DELAY: '50', QW_PICKER: join(root, 'test/picker.mjs'), QW_PICKED: other.pdf, QW_PICK_MS: '1500' } });
  const times = [];
  const asked = s.ask({ id: uuid(), q: '[[长 4]] 讲讲' }, () => times.push(Date.now()));
  await until(() => times.length > 2);
  const t0 = Date.now();
  const picked = s.post('/open-book', {});
  await until(() => times.length > 15);
  assert.ok(Date.now() - t0 < 1400, '框还开着，字照出');
  const gaps = times.slice(1).map((x, i) => x - times[i]);
  assert.ok(Math.max(...gaps) < 600, `最长停了 ${Math.max(...gaps)} 毫秒`);
  assert.equal((await s.post('/open-book', {})).status, 409);
  await asked;
  assert.equal((await (await picked).json()).state.pdfPath, other.pdf);
});

test('C4 页面上：选文件时回答照出；取消就回到原样', async t => {
  const h = home(t);
  const s = await start(t, h, { env: { QW_MOCK_DELAY: '40', QW_PICKER: join(root, 'test/picker.mjs'), QW_PICKED: '', QW_PICK_MS: '2500' } });
  const page = await openPage(t, s.url);
  const len = () => page.locator('.qa-item').last().evaluate(e => e.textContent.length);
  await askMore(page, '[[长 6]] 讲讲');
  await page.waitForSelector('#stop-btn', { state: 'visible' });
  await page.click('#book-btn');
  await page.click('#open-pdf-btn');
  await pill(page).getByText('在系统的窗口里选一个 PDF').waitFor();
  const before = await len();
  await until(async () => await len() > before + 100);
  assert.ok(await pill(page).isVisible(), '框还开着，字照出');
  await shot(page, 'C4-选文件时回答照出');
  await pill(page).waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.qa-item').count(), 1);
  assert.equal((await s.state()).pdfPath, h.pdf);
  assert.deepEqual(page.errors, []);
});

test('C5 橡皮一划擦掉几处，一次撤销全回来', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  await page.keyboard.press('2');
  for (const y of [0.2, 0.25, 0.3]) await draw(page, [[0.3, y], [0.5, y + 0.002]]);
  await until(() => fs.existsSync(join(h.bookDir(), '标注.json')) && readMarks(h).length === 3);
  await page.keyboard.press('3');
  await draw(page, [[0.4, 0.17], [0.4, 0.23], [0.4, 0.28], [0.4, 0.33]]);
  await until(() => readMarks(h).length === 0);
  await page.keyboard.press('Control+z');
  await until(() => readMarks(h).length === 3, 3000, '一次撤销没全回来');
  await page.keyboard.press('Control+Shift+z');
  await until(() => readMarks(h).length === 0);
});

test('C5 删除问答能撤销、能重做：回到原来的位置，圈和图都在', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  for (const [i, y] of [0.2, 0.4].entries()) {
    await draw(page, ring(y));
    await page.fill('#ask-text', `问 ${i}`); await page.keyboard.press('Enter');
    await until(() => fs.existsSync(join(h.bookDir(), '记录.jsonl')) && readLog(h).length === i + 1);
    await page.waitForSelector('#stop-btn', { state: 'hidden' });
  }
  const before = readLog(h);
  const crop = fs.readFileSync(join(h.bookDir(), `${before[0].id}.webp`));
  await page.locator('.qa-item').first().hover();
  await page.locator('.qa-item').first().getByRole('button', { name: '删除' }).click();
  await until(() => readLog(h).length === 1);
  await shot(page, 'C5-删除能撤销');
  await page.locator('.toast').getByRole('button', { name: '撤销' }).click();
  await until(() => readLog(h).length === 2);
  assert.deepEqual(readLog(h), before);
  assert.deepEqual(fs.readFileSync(join(h.bookDir(), `${before[0].id}.webp`)), crop);
  await until(async () => (await page.locator('.qa-q').allInnerTexts()).join() === '问 0,问 1');
  await until(async () => await page.locator('.pdf-tag').count() === 2);
  await page.keyboard.press('Control+Shift+z');
  await until(() => readLog(h).length === 1);
  await until(async () => await page.locator('.qa-item').count() === 1);
  await page.keyboard.press('Control+z');
  await until(() => readLog(h).length === 2);
  assert.deepEqual(page.errors, []);
});

test('C6 侧栏没开不重建标记列表；开着只改变了的行', async t => {
  const h = home(t), s = await start(t, h);
  for (let i = 0; i < 4; i++) await s.ask({ id: uuid(), q: `问 ${i}`, page: 2 });
  const page = await openPage(t, s.url);
  await page.evaluate(() => { window.__n = 0; new MutationObserver(l => { window.__n += l.reduce((a, m) => a + m.addedNodes.length + m.removedNodes.length, 0); }).observe(document.querySelector('#toc-marks'), { childList: true }); });
  await page.keyboard.press('2');
  await draw(page, [[0.3, 0.2], [0.5, 0.2]]);
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__n), 0);
  await page.locator('.pdf-bar .bar-icon').first().click();
  await page.getByRole('tab', { name: '标记' }).click();
  assert.equal(await page.locator('.mark-row').count(), 5);
  await page.evaluate(() => { window.__n = 0; });
  await page.waitForTimeout(200);
  await draw(page, [[0.3, 0.3], [0.5, 0.3]]);
  await until(async () => (await page.locator('.mark-row').first().innerText()).includes('2 处'));
  assert.ok(await page.evaluate(() => window.__n) <= 2);
  await shot(page, 'C6-标记列表');
});

test('C7 回答进行中切换模型：说明下一问起用，下一问真的用新的', async t => {
  const h = home(t), s = await start(t, h, { env: slow }), page = await openPage(t, s.url);
  // 答得久一点，慢机器上也赶得及在答完之前切换
  await askMore(page, '[[长 5]] 第一问');
  await page.waitForSelector('.answer.is-streaming');
  await page.click('#settings-btn');
  await page.locator('[data-setting="model"]').getByRole('button', { name: 'Haiku' }).click();
  await page.locator('.toast').getByText('下一问起用').waitFor();
  await shot(page, 'C7-下一问起用');
  await page.waitForSelector('#stop-btn', { state: 'hidden', timeout: 15000 });
  await page.keyboard.press('Escape');
  await askMore(page, '第二问');
  await until(() => readLog(h).length === 2);
  assert.deepEqual(readLog(h).map(i => i.model), ['opus', 'haiku']);
  assert.equal(readLog(h)[0].partial, undefined, '切换没有打断正在答的');
});

test('几百条问答里点序号，停下时正对着那一条', async t => {
  const h = home(t), s0 = await start(t, h);
  await s0.stop();
  fs.writeFileSync(join(h.bookDir(), '记录.jsonl'), Array.from({ length: 200 }, (_, i) => JSON.stringify({ id: `item-${i}`, page: 1, anchor: { kind: 'page', page: 1, inner: { kind: 'point', x: 0.05 + (i % 10) * 0.08, y: 0.05 + Math.floor(i / 10) * 0.045 } }, q: `问 ${i}`, a: `回答 ${i}\n\n${'很长的一段。'.repeat(10 + i % 60)}`, at: null }) + '\n').join(''));
  const s = await start(t, h), page = await openPage(t, s.url);
  await page.waitForFunction(() => document.querySelectorAll('.qa-item').length === 200);
  await page.waitForTimeout(500);
  await page.locator('.pdf-tag', { hasText: /^31$/ }).click();
  const off = () => page.evaluate(() => document.querySelector('.qa-item[data-id="item-30"]').getBoundingClientRect().top - document.querySelector('#qa-scroll').getBoundingClientRect().top);
  await until(async () => Math.abs(await off()) < 40, 5000, '没对准');
  await page.waitForTimeout(500);
  assert.ok(Math.abs(await off()) < 40);
});

test('空闲时换了模型：下一问重新带上整页的图，不让新的对话摸黑', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  const sent = [];
  page.on('request', r => { if (r.url().endsWith('/ask')) sent.push(r.postDataJSON().images.length); });
  const ask = async q => { await askMore(page, q); await until(() => fs.existsSync(join(h.bookDir(), '记录.jsonl')) && readLog(h).some(i => i.q === q)); await page.waitForSelector('#stop-btn', { state: 'hidden' }); };
  await ask('一'); await ask('二');
  await page.click('#settings-btn');
  await page.click('[data-setting="model"] [data-val="haiku"]');
  await page.locator('.toast').getByText('已切换模型').waitFor();
  await page.keyboard.press('Escape');
  await ask('三');
  assert.deepEqual(sent, [1, 0, 1]);
});

test('C7 设置没存上：说清楚、退回原来的、能重试', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  await page.route('**/settings', r => r.abort());
  await page.click('#settings-btn');
  const sonnet = page.locator('[data-setting="model"] [data-val="sonnet"]');
  await sonnet.click();
  await page.locator('#warn').getByText('设置没存上').waitFor({ timeout: 3000 });
  await shot(page, 'C7-设置没存上');
  assert.ok(!/is-on/.test(await sonnet.getAttribute('class') ?? ''));
  assert.ok(await page.locator('#settings-pop').isHidden(), '弹层不挡住提醒');
  await page.unroute('**/settings');
  await page.locator('#warn').getByRole('button', { name: '重试' }).click();
  await until(async () => (await s.state()).settings.model === 'sonnet');
});

test('C8 换书：马上显示正在打开；失败说明原因、能重试、能回去', async t => {
  const h = home(t), s = await start(t, h), other = home(t, { seed: 'other', pages: 3 });
  await s.post('/switch-book', { pdf: other.pdf });
  await s.post('/switch-book', { pdf: h.pdf });
  const page = await openPage(t, s.url);
  let mode = 'slow';
  await page.route('**/switch-book', async r => { if (mode === 'fail') return r.abort(); await new Promise(x => setTimeout(x, 600)); return r.continue(); });
  const pick = async () => { await page.click('#book-btn'); await page.locator('.recent-item:not(.is-cur)').click(); };
  await pick();
  await page.locator('#pane-note').getByText('正在打开').waitFor({ timeout: 300 });
  await shot(page, 'C8-正在打开');
  await until(async () => await page.locator('.pdf-page').count() === 3);
  await pill(page).waitFor({ state: 'hidden' });
  mode = 'fail';
  await pick();
  await pill(page).getByText('连不上圈问的服务').waitFor();
  await shot(page, 'C8-没打开能重试');
  await pill(page).getByRole('button', { name: '回到原来那本' }).click();
  assert.equal(await page.locator('.pdf-page').count(), 3);
  await pick();
  await pill(page).getByRole('button', { name: '重试' }).waitFor();
  mode = 'slow';
  await pill(page).getByRole('button', { name: '重试' }).click();
  await until(async () => await page.locator('.pdf-page').count() === 5);
  // 书的内容没取到，也说原因、能重试
  await page.route('**/book', r => r.abort());
  mode = 'slow';
  await pick();
  await pill(page).getByText('没打开').waitFor();
  await page.unroute('**/book');
  await pill(page).getByRole('button', { name: '重试' }).click();
  await until(async () => await page.locator('.pdf-page').count() === 3);
  assert.deepEqual(page.errors, []);
});

test('侧栏开着、窗口变窄：工具条上每个按钮都看得见、点得到', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  await page.locator('.pdf-bar .bar-icon').first().click();
  for (const width of [1600, 1280, 1100, 1024, 900]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForTimeout(200);
    const hidden = await page.evaluate(() => [...document.querySelectorAll('.pdf-bar button, .pdf-bar input')].filter(x => !x.disabled).filter(x => {
      const r = x.getBoundingClientRect(), hit = dx => x.contains(document.elementFromPoint(dx, r.top + r.height / 2));
      return !r.width || !hit(r.left + 3) || !hit(r.right - 3);
    }).map(x => x.title));
    assert.deepEqual(hidden, [], `窗口宽 ${width}`);
    if (width === 1280) assert.ok(await page.locator('.pdf-group').evaluate(e => e.offsetHeight) < 50, '常见宽度下还是一行');
  }
  const zoom = page.locator('.pdf-zoom-n'), was = await zoom.innerText();
  await page.getByRole('button', { name: '放大' }).click();
  assert.notEqual(await zoom.innerText(), was);
});

test('打开几百页的书：不会每摆一页就把前面的全部重排', async t => {
  const h = home(t, { pages: 300 }), s = await start(t, h), page = await openPage(t, s.url);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const count = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'LayoutCount').value;
  const before = await count();
  await page.reload();
  await page.waitForSelector('.pdf-page canvas');
  assert.equal(await page.locator('.pdf-page').count(), 300);
  const n = await count() - before;
  assert.ok(n < 150, `排版了 ${n} 次`);
});

test('C8 坏的 PDF：说明原因，能打开别的', async t => {
  const h = home(t), s = await start(t, h), page = await openPage(t, s.url);
  await page.setInputFiles('#file-input', { name: '坏的.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 坏了') });
  await pill(page).getByText('没打开').waitFor();
  assert.equal(await pill(page).getByRole('button', { name: '打开别的' }).count(), 1);
});

});
