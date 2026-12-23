import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { makePdf } from './pdf.mjs';

/** 要测哪一份代码；拿旧版本来对照时用 QW_ROOT 指过去 */
export const root = resolve(process.env.QW_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
export const uuid = () => randomUUID();

/** 一个临时的家：自己的“数据”目录和一本现做的 PDF，测完删掉 */
export function home(t, { pages = 5, seed = '' } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'qw-'));
  const data = join(dir, '数据');
  const pdf = join(dir, '测试书.pdf');
  fs.mkdirSync(data);
  fs.writeFileSync(pdf, makePdf(pages, { seed }));
  const stops = [];
  // 收尾按登记的先后来，这条最早：先等服务都关了再删，不然它还在写，目录删不掉，后面的收尾也跟着不做
  t.after(async () => { await Promise.all(stops.map(f => f())); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  return { stops, dir, data, pdf, bookDir: () => join(data, fs.readdirSync(data).find(n => /-[0-9a-f]{10}$/.test(n))) };
}

export const envFor = (data, env = {}) => ({
  ...process.env, QW_MOCK_CLAUDE: '1', QW_NO_DIALOG: '1', QW_KEEP_ALIVE: '1', QW_PORT: '0', QW_DATA: data, ...env,
});

export async function start(t, h, { pdf = h.pdf, env = {} } = {}) {
  const p = spawn(process.execPath, [join(root, 'server.mjs'), ...(pdf ? [pdf] : [])], { env: envFor(h.data, env), stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', d => { err += d; });
  const url = await new Promise((ok, no) => {
    createInterface({ input: p.stdout }).on('line', l => { if (l.startsWith('http://')) ok(l); });
    p.on('exit', code => no(new Error(`服务没起来（${code}）：${err}`)));
  });
  const u = new URL(url), key = u.searchParams.get('k');
  const stop = async () => { if (p.exitCode === null && p.signalCode === null) { const gone = new Promise(r => p.once('exit', r)); p.kill(); await gone; } };
  t.after(stop);
  h.stops?.push(stop);
  const call = (path, init = {}) => fetch(u.origin + path, { ...init, headers: { 'x-key': key, ...init.headers } });
  const post = (path, body) => call(path, { method: 'POST', body: JSON.stringify(body) });
  const state = async () => (await call('/state')).json();
  /** 问一句，收全部的行；每来一行先叫一下 each（可以在半路停） */
  const ask = async (item, each = () => {}) => {
    const res = await post('/ask', { item: { page: 1, anchor: null, ...item }, where: '第 1 页' });
    const rows = [];
    let buf = '';
    for await (const d of res.body.pipeThrough(new TextDecoderStream())) {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) { const m = JSON.parse(l); rows.push(m); await each(m, rows); }
    }
    return { rows, text: rows.map(m => m.text ?? '').join(''), error: rows.find(m => m.error)?.error };
  };
  /** 问，来了第一段字就停 */
  const askAndStop = item => { let done = false; return ask(item, async m => { if (m.text && !done) { done = true; await post('/stop', {}); } }); };
  return { url, key, origin: u.origin, proc: p, stop, call, post, state, ask, askAndStop, errors: () => err };
}

let browser = null;
/** 真浏览器开一个窗口；测试文件里所有用例共用一个浏览器 */
export async function openPage(t, url, opts = {}) {
  browser ??= import('playwright').then(({ chromium }) => chromium.launch()); // 几条一起跑也只开一个
  const ctx = await (await browser).newContext({ viewport: { width: 1280, height: 800 }, ...opts });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  await page.goto(url);
  await page.waitForSelector('.pdf-page canvas');
  return page;
}
export const closeBrowser = async () => (await browser)?.close();

/** 在第一张看得见的书页上画一笔（0–1 的坐标） */
export async function draw(page, pts, n = 1) {
  const box = await page.locator(`.pdf-page[data-page="${n}"]`).boundingBox();
  const at = ([x, y]) => [box.x + x * box.width, box.y + y * box.height];
  await page.mouse.move(...at(pts[0]));
  await page.mouse.down();
  for (const p of pts.slice(1)) await page.mouse.move(...at(p), { steps: 4 });
  await page.mouse.up();
}
export const until = async (f, ms = 5000, what = '等不到') => {
  for (const end = Date.now() + ms; ;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(what);
    await new Promise(r => setTimeout(r, 30));
  }
};
