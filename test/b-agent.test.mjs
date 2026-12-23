// B：AI 用得顺手。命令行、连接文件、只有一个写入者、就地更新
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { closeBrowser, draw, envFor, home, openPage, root, start, until, uuid } from './helpers.mjs';
import { lineOf } from './pdf.mjs';

after(closeBrowser);
const link = h => join(h.data, '连接.json');
const readLog = h => fs.readFileSync(join(h.bookDir(), '记录.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const readMarks = h => JSON.parse(fs.readFileSync(join(h.bookDir(), '标注.json'), 'utf8')).marks;
/** 跑一条命令，返回退出码、两路输出和解析好的 JSON */
function qw(h, args, { env = {}, input } = {}) {
  return new Promise(done => {
    const p = spawn(process.execPath, [join(root, 'qw.mjs'), ...args], { env: envFor(h.data, env), cwd: h.dir });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.stdin.end(input ?? '');
    p.on('close', code => { let json = null; try { json = JSON.parse(out); } catch { /* 不是 --json */ } done({ code, out, err, json }); });
  });
}

describe('B AI 用得顺手', { concurrency: 4 }, () => {

test('窗口没开也能用：加、列、读、撤，数据格式和窗口里一样', async t => {
  const h = home(t);
  const s = await start(t, h);
  await s.ask({ id: 'reader-one', q: '读者问的', page: 2 });
  await s.stop();
  const a = await qw(h, ['answer', '--page', '3', '--question', '这页讲什么', '--file', '-', '--json'], { input: '第一行\n\n$a+b$' });
  assert.equal(a.code, 0, a.err);
  const m = await qw(h, ['mark', '--page', '1', '--box', '0.1,0.2,0.3,0.1', '--note', '看这里', '--json']);
  assert.equal(m.code, 0, m.err);
  const list = await qw(h, ['list', '--json']);
  assert.deepEqual(list.json.entries.map(e => [e.type, e.by, e.page]), [['qa', 'reader', 2], ['qa', 'ai', 3], ['mark', 'ai', 1]]);
  const show = await qw(h, ['show', a.json.entry.id, '--json']);
  assert.equal(show.json.entry.a, '第一行\n\n$a+b$');
  assert.equal((await qw(h, ['show', 'last', '--json'])).json.entry.id, 'reader-one', 'last 是读者的，不是 AI 自己刚加的');
  assert.equal((await qw(h, ['list', '--by', 'ai', '--json'])).json.count, 2);
  assert.deepEqual(show.json.book.id, list.json.book.id);
  const s2 = await start(t, h);
  assert.equal((await s2.state()).items.length, 2);
  await s2.stop();
  assert.equal((await qw(h, ['rm', a.json.entry.id, m.json.entry.id])).code, 0);
  assert.equal(readLog(h).length, 1);
  assert.equal(readMarks(h).length, 0);
});

test('只取某个时间之后的新内容：now 原样传回来就不重不漏', async t => {
  const h = home(t);
  await (await start(t, h)).stop();
  await qw(h, ['answer', '--page', '1', '--question', '旧', '--text', '旧']);
  const first = await qw(h, ['list', '--json']);
  assert.equal(first.json.count, 1);
  assert.equal((await qw(h, ['list', '--since', first.json.now, '--json'])).json.count, 0);
  await qw(h, ['answer', '--page', '1', '--question', '新', '--text', '新']);
  const next = await qw(h, ['list', '--since', first.json.now, '--json']);
  assert.deepEqual(next.json.entries.map(e => e.q), ['新']);
  assert.equal((await qw(h, ['list', '--since', '1h', '--json'])).json.count, 2);
});

test('圈图：show 给出文件路径，文件真的在', async t => {
  const h = home(t), s = await start(t, h);
  const page = await openPage(t, s.url);
  await draw(page, [[0.2, 0.2], [0.5, 0.2], [0.5, 0.3], [0.2, 0.3], [0.2, 0.2]]);
  await page.fill('#ask-text', '这块讲什么');
  await page.keyboard.press('Enter');
  await until(() => fs.existsSync(join(h.bookDir(), '记录.jsonl')));
  const { json } = await qw(h, ['show', 'last', '--json']);
  assert.equal(json.entry.q, '这块讲什么');
  assert.equal(fs.readFileSync(json.entry.crop).subarray(8, 12).toString(), 'WEBP');
});

test('出错：说原因和下一步，退出码不为 0', async t => {
  const h = home(t);
  const s = await start(t, h);
  await s.ask({ id: 'reader-one', q: '读者问的' });
  await s.stop();
  for (const [args, code, why] of [
    [['mark', '--page', '3'], 2, /标在哪/], [['answer', '--page', '3', '--question', 'x'], 2, /没有回答/], [['lst'], 2, /没有「lst」/],
    [['list', '--sinse', '1h'], 2, /--sinse/], [['list', '--since', '昨天'], 2, /看不懂时间/], [['show', 'nothere'], 1, /没有编号/],
    [['open', 'no.pdf'], 1, /找不到/], [['rm', 'reader-one'], 1, /读者自己的/], [['goto', '2'], 1, /圈问没开/], [['list', '--book', '别的'], 1, /没有叫/],
    [['mark', '--page', '1', '--box', '0.5,0.5,0.9,0.1'], 2, /不能超出页面/],
  ]) {
    const plain = await qw(h, args), js = await qw(h, [...args, '--json']);
    assert.equal(plain.code, code, args.join(' ')); assert.equal(js.code, code);
    assert.match(plain.err, why); assert.match(plain.err, /下一步：./); assert.equal(plain.out, '');
    assert.equal(js.json.ok, false); assert.match(js.json.error, why); assert.ok(js.json.next);
  }
  assert.equal(readLog(h).length, 1);
});

test('连接文件：开着就有，退出就删；残留的旧文件认得出来', async t => {
  const h = home(t);
  const s = await start(t, h, { env: { QW_KEEP_ALIVE: '', QW_QUIT_MS: '200' } });
  const old = fs.readFileSync(link(h));
  if (process.platform !== 'win32') assert.equal(fs.statSync(link(h)).mode & 0o77, 0);
  const st = await qw(h, ['status', '--json']);
  assert.equal(st.json.book.title, '测试书');
  assert.ok(!st.out.includes(s.key));
  const page = await openPage(t, s.url);
  await page.close();
  await until(() => s.proc.exitCode !== null, 6000, '窗口关了服务没退');
  assert.ok(!fs.existsSync(link(h)), '退出时删掉');
  // 进程号和端口都被别人占着的旧文件：照样当没开
  const other = home(t), s2 = await start(t, other);
  fs.writeFileSync(link(h), JSON.stringify({ ...JSON.parse(old), pid: s2.proc.pid, port: Number(new URL(s2.url).port) }));
  assert.equal((await qw(h, ['answer', '--page', '1', '--question', 'q', '--text', 'a'])).code, 0);
  assert.equal(readLog(h).length, 1);
  assert.ok(!fs.existsSync(link(h)));
});

test('书还没加载完就关掉窗口，服务也会退', async t => {
  const h = home(t), s = await start(t, h, { env: { QW_KEEP_ALIVE: '', QW_QUIT_MS: '200' } });
  const page = await openPage(t, (await start(t, home(t))).url); // 借一个窗口，头一次去 s 就卡在加载里
  await page.route('**/book*', () => {}); // 一直加载不完
  const loading = page.waitForRequest(r => r.url().includes('/book'));
  await page.goto(s.url); await loading;
  await page.waitForTimeout(300);
  await page.close();
  await until(() => s.proc.exitCode !== null, 6000, '窗口关了服务没退');
});

test('钥匙不会从命令行漏出来', async t => {
  const h = home(t), s = await start(t, h);
  await openPage(t, s.url);
  for (const args of [['status'], ['books'], ['open', h.pdf, '--page', '2'], ['goto', '99'], ['mark', '--page', '2', '--quote', '没有这句'], ['help']]) {
    for (const extra of [[], ['--json']]) { const r = await qw(h, [...args, ...extra]); assert.ok(!(r.out + r.err).includes(s.key), args.join(' ')); }
  }
});

test('窗口开着：AI 写入一秒内就地出现，不动滚动、不清正在打的字、看得出是 AI 加的、能撤销', async t => {
  const h = home(t), s = await start(t, h);
  for (let i = 0; i < 6; i++) await s.ask({ id: uuid(), q: `第 ${i} 问` });
  const page = await openPage(t, s.url);
  await page.evaluate(() => { window.__same = true; });
  // 看眼前那张卡片在屏上的位置：人停在底部、翻到中间，都不能动
  const settle = async () => { let was; await until(async () => { const now = String(await scroll()); const same = now === was; was = now; if (!same) await page.waitForTimeout(150); return same; }); };
  const scroll = () => page.evaluate(() => {
    const box = document.querySelector('#qa-scroll').getBoundingClientRect();
    const seen = [...document.querySelectorAll('.qa-item')].find(c => c.getBoundingClientRect().bottom > box.top + 1);
    return [seen.dataset.id, Math.round(seen.getBoundingClientRect().top), document.querySelector('#doc-pane').scrollTop];
  });
  await settle();
  const atBottom = await scroll();
  const long = await qw(h, ['answer', '--page', '1', '--question', '人在底部时', '--text', '一段\n\n'.repeat(12), '--json']);
  await page.locator(`.qa-item[data-id="${long.json.entry.id}"]`).waitFor({ state: 'attached', timeout: 1000 });
  await page.waitForTimeout(200);
  assert.deepEqual(await scroll(), atBottom, '人停在底部，被带走了');
  await page.locator('.toast').getByRole('button', { name: '撤销' }).click();
  await until(() => readLog(h).length === 6);
  await page.locator('#qa-scroll').hover();
  await page.mouse.wheel(0, -1200);
  await page.waitForTimeout(200);
  await settle();
  await page.fill('#more-text', '打了一半的字');
  const before = await scroll();
  const a = await qw(h, ['answer', '--page', '1', '--question', 'AI 的问题', '--text', 'AI 的**回答**', '--json']);
  const t0 = Date.now();
  const card = page.locator(`.qa-item[data-id="${a.json.entry.id}"]`);
  await card.waitFor({ state: 'attached', timeout: 1000 });
  assert.ok(Date.now() - t0 < 1000);
  assert.match(await card.locator('.meta-ai').textContent(), /AI 加的/);
  assert.deepEqual(await scroll(), before);
  assert.equal(await page.inputValue('#more-text'), '打了一半的字');
  assert.equal(await page.evaluate(() => window.__same), true);
  await page.locator('.toast').getByRole('button', { name: '撤销' }).click();
  await until(() => readLog(h).length === 6);
  await until(async () => await card.count() === 0, 1000, '撤销后卡片还在');

  const m = await qw(h, ['mark', '--page', '1', '--quote', lineOf(1, 3).slice(0, 30), '--note', '这句是关键', '--json']);
  assert.equal(m.json.found, true, m.out);
  const tag = page.locator('.pdf-tag.is-ling');
  await tag.click();
  assert.equal(await page.locator('#ai-note-text').innerText(), '这句是关键');
  await page.click('#ai-note-undo');
  await until(() => readMarks(h).length === 0);
  await until(async () => await tag.count() === 0, 1000, '撤掉后标签还在');
  const miss = await qw(h, ['mark', '--page', '2', '--quote', lineOf(1, 3), '--json']);
  assert.equal(miss.code, 1); assert.match(miss.json.error, /没有这句原文/);
  assert.equal(readMarks(h).length, 0);
  assert.deepEqual(page.errors, []);
});

test('打开和跳页：已开着就在原窗口里跳；页码超出要报错', async t => {
  const h = home(t), s = await start(t, h);
  const page = await openPage(t, s.url);
  const r = await qw(h, ['open', h.pdf, '--page', '3', '--json']);
  assert.deepEqual([r.code, r.json?.page, r.json?.total], [0, 3, 5], r.out);
  assert.equal(await page.inputValue('.pdf-page-input'), '3');
  assert.equal((await qw(h, ['goto', '99', '--json'])).code, 1);
  const again = await qw(h, ['goto', '4', '--json']);
  assert.equal(again.json.page, 4);
  const other = home(t, { pages: 3, seed: 'other' });
  const sw = await qw(h, ['open', other.pdf, '--page', '2', '--json']);
  assert.deepEqual([sw.code, sw.json?.page, sw.json?.total], [0, 2, 3], sw.out);
  assert.match(await page.title(), /测试书/);
  assert.equal(await page.locator('.pdf-page').count(), 3);
  assert.deepEqual(page.errors, []);
});

test('窗口没开：open 会把它叫起来并跳到那一页', async t => {
  const h = home(t);
  const r = await qw(h, ['open', '测试书.pdf', '--page', '3', '--json'], { env: { QW_KEEP_ALIVE: '', QW_QUIT_MS: '300', QW_BROWSER: join(root, 'test/browser.mjs'), QW_BROWSER_MS: '1500' } });
  assert.deepEqual([r.code, r.json?.page], [0, 3], r.out);
  await until(() => !fs.existsSync(link(h)), 12000, '浏览器关了服务没退');
});

test('正在回答时换书：不加 --force 不打断', async t => {
  const h = home(t), s = await start(t, h), other = home(t, { seed: 'other' });
  let r, once = false;
  await s.ask({ id: 'long-one', q: '讲讲' }, async m => { if (m.text && !once) { once = true; r = await s.post('/open', { pdf: other.pdf, wait: false }); } });
  assert.equal(r.status, 409);
  assert.equal(readLog(h)[0].partial, undefined);
});

test('只有一个写入者：再启动一次会交给开着的那个，不另起服务', async t => {
  const h = home(t), s = await start(t, h), other = home(t, { seed: 'other' });
  const p = spawn(process.execPath, [join(root, 'server.mjs'), other.pdf], { env: envFor(h.data) });
  let out = ''; p.stdout.on('data', d => { out += d; });
  assert.equal(await new Promise(r => p.on('close', r)), 0);
  assert.ok(!out.includes('http://'));
  assert.equal((await s.state()).pdfPath, other.pdf);
  assert.equal(JSON.parse(fs.readFileSync(link(h))).pid, s.proc.pid);
});

test('十个命令一起写，加上窗口里在问，一条不少', async t => {
  for (const live of [true, false]) {
    const h = home(t), s = await start(t, h);
    if (!live) await s.stop();
    const jobs = Array.from({ length: 10 }, (_, i) => qw(h, i % 2 ? ['answer', '--page', '1', '--question', `q${i}`, '--text', 'a'] : ['mark', '--page', '1', '--point', '0.5,0.5']));
    if (live) jobs.push(s.ask({ id: 'reader-one', q: '一起' }));
    for (const r of await Promise.all(jobs)) if ('code' in r) assert.equal(r.code, 0, r.err);
    assert.equal(readLog(h).length, live ? 6 : 5);
    assert.equal(readMarks(h).length, 5);
  }
});

test('别的程序直接改了文件，窗口里自己会出现', async t => {
  const h = home(t), s = await start(t, h);
  await s.ask({ id: 'reader-one', q: '一' });
  const page = await openPage(t, s.url);
  fs.appendFileSync(join(h.bookDir(), '记录.jsonl'), JSON.stringify({ id: 'outside-1', page: 1, anchor: null, q: '外面写的', a: '在' }) + '\n');
  await page.locator('.qa-item[data-id="outside-1"]').waitFor({ timeout: 3000 });
});

test('旧数据直接打开，光打开不改动一个字节', async t => {
  const h = home(t);
  await (await start(t, h)).stop();
  const log = join(h.bookDir(), '记录.jsonl'), marks = join(h.bookDir(), '标注.json');
  fs.writeFileSync(log, '{"id":"0b9f0f0e-aaaa-4bbb-8ccc-0123456789ab","page":1,"anchor":{"kind":"page","page":1,"inner":{"kind":"point","x":0.5,"y":0.5}},"q":"旧的问题","a":"旧的**回答**","at":"2025-01-02T03:04:05.000Z"}\n');
  fs.writeFileSync(marks, '{\n  "marks": [\n    { "id": "old-mark", "page": 1, "inner": { "kind": "stroke", "points": [[0.1, 0.1], [0.4, 0.1]] } }\n  ],\n  "off": []\n}');
  const bytes = [log, marks].map(p => fs.readFileSync(p, 'utf8'));
  const s = await start(t, h), page = await openPage(t, s.url);
  await page.locator('.pdf-m.is-self').waitFor({ state: 'attached' });
  assert.equal(await page.locator('.qa-item').count(), 1);
  assert.equal((await qw(h, ['list', '--json'])).json.count, 2);
  assert.deepEqual([log, marks].map(p => fs.readFileSync(p, 'utf8')), bytes);
  assert.deepEqual((await s.state()).notices, []);
});

test('没有钥匙进不来，网页安全策略没放宽', async t => {
  const h = home(t), s = await start(t, h);
  for (const path of ['/hello', '/notes', '/state', '/ai', '/open', '/report', '/alive']) assert.equal((await fetch(s.origin + path)).status, 403, path);
  const csp = (await fetch(s.origin + '/')).headers.get('content-security-policy');
  assert.equal(csp, "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data: blob:; form-action 'none'; base-uri 'none'");
});

});
