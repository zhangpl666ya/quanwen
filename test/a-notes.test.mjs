// A：笔记不丢。用 QW_ROOT 指向旧版本能看到 A1–A5 各条在修之前失败（“旧内容盖掉”那条是防以后改坏的，本来就过）。
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { closeBrowser, draw, home, openPage, start, until, uuid } from './helpers.mjs';

after(closeBrowser);
const logOf = h => join(h.bookDir(), '记录.jsonl');
const marksOf = h => join(h.bookDir(), '标注.json');
const readLog = h => fs.readFileSync(logOf(h), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const readMarks = h => JSON.parse(fs.readFileSync(marksOf(h), 'utf8')).marks;
const backups = h => fs.readdirSync(h.bookDir()).filter(n => n.includes('损坏备份'));
const mark = id => ({ id, page: 1, inner: { kind: 'point', x: 0.5, y: 0.5 } });

// 每条用自己的目录和端口，可以一起跑
describe('A 笔记不丢', { concurrency: 4 }, () => {

test('假回答：停止后马上再问，旧回答不混进新回答', async t => {
  const s = await start(t, home(t));
  const clean = (await s.ask({ id: uuid(), q: '完整' })).text;
  const first = s.askAndStop({ id: uuid(), q: '停掉' });
  await first;
  const second = await s.ask({ id: uuid(), q: '完整' });
  assert.equal(second.text, clean);
});

test('A1 重答中途停止，原来的好答案还在', async t => {
  const h = home(t), s = await start(t, h);
  const id = uuid();
  const good = (await s.ask({ id, q: '讲讲' })).text;
  const r = await s.askAndStop({ id, q: '讲讲' });
  assert.ok(r.text && r.text.length < good.length, '确实停在半路');
  assert.equal(readLog(h).find(i => i.id === id).a, good);
  assert.ok(r.rows.some(m => m.kept));
});

test('A1 重答中途出错，原来的好答案还在；答完整了才换', async t => {
  const h = home(t), s = await start(t, h);
  const id = uuid();
  await s.ask({ id, q: '头一遍' });
  const before = readLog(h)[0];
  const r = await s.ask({ id, q: '[[答到一半出错]]' });
  assert.match(r.error, /出错/);
  assert.deepEqual(readLog(h)[0], before);
  await s.ask({ id, q: '第二遍' });
  assert.match(readLog(h)[0].a, /第二遍/);
  assert.equal(readLog(h).length, 1);
});

test('A1 头一次问就停下：半截存着，标明没答完；重答成功后去掉', async t => {
  const h = home(t), s = await start(t, h);
  const id = uuid();
  const r = await s.askAndStop({ id, q: '讲讲' });
  assert.equal(readLog(h)[0].a, r.text);
  assert.equal(readLog(h)[0].partial, true);
  assert.match(fs.readFileSync(join(h.bookDir(), '问答.md'), 'utf8'), /没答完/);
  await s.ask({ id, q: '讲讲' });
  assert.equal(readLog(h)[0].partial, undefined);
});

test('A1 一个字没答出来，问题本身也留着', async t => {
  const h = home(t), s = await start(t, h);
  await s.ask({ id: 'only-question', q: '[[没有回答]]' });
  assert.deepEqual(readLog(h).map(i => [i.id, i.a, i.partial]), [['only-question', '', true]]);
});

test('A1 页面上：重答停下后显示的还是原来的回答', async t => {
  const h = home(t), s = await start(t, h, { env: { QW_MOCK_DELAY: '250' } });
  await s.ask({ id: uuid(), q: '讲讲' });
  const page = await openPage(t, s.url);
  const body = page.locator('.qa-item .answer');
  const good = await body.innerText();
  await page.locator('.qa-item').hover();
  await page.getByRole('button', { name: '重答' }).click();
  await page.waitForSelector('.answer.is-streaming');
  await page.click('#stop-btn');
  await page.waitForSelector('.err-box');
  assert.ok((await body.innerText()).startsWith(good.trim().slice(0, 200)));
  assert.match(await page.locator('.err-box').innerText(), /原来的回答还在/);
  assert.deepEqual(page.errors, []);
});

test('A2 记录.jsonl 有坏行：先备份再告诉用户，好的一条不少', async t => {
  const h = home(t);
  const s0 = await start(t, h);
  await s0.ask({ id: 'good-one', q: '好的' });
  await s0.stop();
  fs.appendFileSync(logOf(h), '{"id":"broken","page":2,"q":"写到一半\nnull\n{"id":"tail-one","page":3,"anchor":null,"q":"后面的","a":"也要在"}\n');
  const bytes = fs.readFileSync(logOf(h));
  const s = await start(t, h);
  const st = await s.state();
  assert.deepEqual(st.items.map(i => i.id), ['good-one', 'tail-one']);
  await s.ask({ id: 'new-one', q: '再问' });
  assert.deepEqual(readLog(h).map(i => i.id), ['good-one', 'tail-one', 'new-one']);
  const [name] = backups(h);
  assert.ok(name, '有备份');
  assert.deepEqual(fs.readFileSync(join(h.bookDir(), name)), bytes);
  assert.ok(st.notices.some(n => n.includes('2 行') && n.includes(name)));
  const page = await openPage(t, s.url);
  assert.match(await page.locator('#warn').innerText(), /已备份/);
});

test('A3 标注.json 坏了：先备份再告诉用户，再画一笔也不会把它盖没', async t => {
  const h = home(t);
  const s0 = await start(t, h);
  await s0.post('/marks', { add: [mark('m-1'), mark('m-2')] });
  await s0.stop();
  const whole = fs.readFileSync(marksOf(h));
  fs.writeFileSync(marksOf(h), whole.subarray(0, whole.length - 30));
  const bytes = fs.readFileSync(marksOf(h));
  const s = await start(t, h);
  const st = await s.state();
  assert.equal((await s.post('/marks', { add: [mark('m-3')] })).status, 204);
  assert.deepEqual(readMarks(h).map(m => m.id), ['m-3']);
  const [name] = backups(h);
  assert.ok(name, '有备份');
  assert.deepEqual(fs.readFileSync(join(h.bookDir(), name)), bytes);
  assert.ok(st.notices.some(n => n.includes(name)));
});

test('A4 开着的时候别的程序写进来的问答和标注，下一次保存后都在', async t => {
  const h = home(t), s = await start(t, h);
  await s.ask({ id: 'mine-one', q: '我的' });
  await s.post('/marks', { add: [mark('m-mine')] });
  fs.appendFileSync(logOf(h), JSON.stringify({ id: 'other-one', page: 2, anchor: null, q: '别人的', a: '别人加的' }) + '\n');
  const drawn = JSON.parse(fs.readFileSync(marksOf(h), 'utf8'));
  drawn.marks.push(mark('m-other'));
  fs.writeFileSync(marksOf(h), JSON.stringify(drawn));
  await s.ask({ id: 'mine-two', q: '我再问' });
  await s.post('/marks', { add: [mark('m-two')] });
  assert.deepEqual(readLog(h).map(i => i.id), ['mine-one', 'other-one', 'mine-two']);
  assert.deepEqual(readMarks(h).map(m => m.id), ['m-mine', 'm-other', 'm-two']);
  await s.call('/items/mine-one', { method: 'DELETE' });
  assert.deepEqual(readLog(h).map(i => i.id), ['other-one', 'mine-two']);
});

test('A4 别的程序拿旧内容盖掉了文件，窗口里的也不丢', async t => {
  const h = home(t), s = await start(t, h);
  await s.ask({ id: 'mine-one', q: '一' });
  const stale = fs.readFileSync(logOf(h));
  await s.ask({ id: 'mine-two', q: '二' });
  fs.writeFileSync(logOf(h), stale);
  await s.ask({ id: 'mine-three', q: '三' });
  assert.deepEqual(readLog(h).map(i => i.id), ['mine-one', 'mine-two', 'mine-three']);
});

test('答到一半又打开同一本书，半截回答不丢', async t => {
  const h = home(t), s = await start(t, h);
  let once = false;
  await s.ask({ id: 'half-one', q: '讲讲' }, async m => { if (m.text && !once) { once = true; await s.post('/switch-book', { pdf: h.pdf }); } });
  await s.ask({ id: 'next-one', q: '再问' });
  assert.deepEqual(readLog(h).map(i => i.id), ['half-one', 'next-one']);
});

test('A5 重答失败的问答，删掉后重开不会再出现', async t => {
  const h = home(t), s = await start(t, h);
  await s.ask({ id: uuid(), q: '要删的' });
  const page = await openPage(t, s.url);
  await page.route('**/ask', r => r.abort());
  await page.locator('.qa-item').hover();
  await page.getByRole('button', { name: '重答' }).click();
  await page.waitForSelector('.err-box');
  await page.locator('.qa-item').hover();
  await page.getByRole('button', { name: '删除' }).click();
  await until(async () => !(await page.locator('.qa-item').count()));
  await page.waitForTimeout(200);
  assert.equal(readLog(h).length, 0);
  await page.reload();
  await page.waitForSelector('.pdf-page canvas');
  assert.equal(await page.locator('.qa-item').count(), 0);
});

test('A5 删除没成功：说清楚，问答还在，能重试', async t => {
  const h = home(t), s = await start(t, h);
  await s.ask({ id: uuid(), q: '要删的' });
  const page = await openPage(t, s.url);
  await page.route('**/items/*', r => r.abort());
  await page.locator('.qa-item').hover();
  await page.getByRole('button', { name: '删除' }).click();
  const warn = page.locator('#warn');
  await warn.getByText('没删掉').waitFor({ timeout: 3000 });
  assert.equal(await page.locator('.qa-item').count(), 1);
  await page.unroute('**/items/*');
  await warn.getByRole('button', { name: '重试' }).click();
  await until(async () => !(await page.locator('.qa-item').count()));
  assert.equal(readLog(h).length, 0);
  assert.ok(await warn.isHidden());
});

test('A5 标注没存上：能重试，期间画的几笔都补上，不重复', async t => {
  const h = home(t), s = await start(t, h);
  const page = await openPage(t, s.url);
  await page.keyboard.press('2');
  await page.route('**/marks', r => r.abort());
  await draw(page, [[0.2, 0.2], [0.4, 0.25]]);
  await draw(page, [[0.2, 0.4], [0.4, 0.45]]);
  const retry = page.locator('#warn').getByRole('button', { name: '重试' });
  await retry.waitFor({ timeout: 3000 });
  await page.unroute('**/marks');
  await retry.click();
  await page.locator('#warn').waitFor({ state: 'hidden' });
  assert.equal(readMarks(h).length, 2);
});

test('A5 很长的一笔（超过 64 KB）也存得上', async t => {
  const h = home(t), s = await start(t, h);
  const page = await openPage(t, s.url);
  await page.keyboard.press('2');
  await page.evaluate(() => {
    const el = document.querySelector('.pdf-page'), r = el.getBoundingClientRect();
    const send = (type, x, y) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: r.left + x, clientY: r.top + y }));
    el.setPointerCapture = () => {};
    send('pointerdown', 100, 100);
    for (let i = 0; i < 5500; i++) send('pointermove', 100 + (i % 300), 100 + (i % 2) * 9 + i / 20);
    send('pointerup', 100, 100);
  });
  await until(() => fs.existsSync(marksOf(h)) && readMarks(h).length === 1, 8000, '长笔迹没存上');
  assert.ok(fs.statSync(marksOf(h)).size > 64 * 1024);
});

});
