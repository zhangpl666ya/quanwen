// 圈问的本地小服务：把 PDF 交给页面，把圈的图和问题交给本机已登录的 Claude Code。只听 127.0.0.1，要带钥匙才答应。
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJsonAtomic, openStore, syncItems, syncMarks, putItem, removeItem, changeMarks, rebuildMarkdown, cropPath, hasCrop, applyAi } from './store.mjs';
import { findServer, writeLink, removeLink } from './link.mjs';

const DEFAULT_MODEL = process.env.QW_MODEL ?? 'opus';
const DEFAULT_EFFORT = process.env.QW_EFFORT ?? 'low';
const PROMPT = `你在陪一位大学生读教材。读者会在书页上用红色笔圈一处，问一句；你会收到圈的那块、那一页和上一页的图。
- 先用一两句直接回答，再按需要讲推导。讲清"为什么"，补上书里跳过的步骤，用书里的记号和式号。
- 图里看不清、或要用到没给你的页，就说缺哪一页，不要猜书上写了什么。
- 不寒暄，不反问"懂了吗"，不复述问题。
- 用中文和 Markdown；公式用 $…$ 或 $$…$$。`;

const isWin = process.platform === 'win32';
const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
const data = process.env.QW_DATA ?? join(here, '数据');
fs.mkdirSync(data, { recursive: true });

const safeName = name => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 40).trim() || '未命名';

/** 后台没有窗口：要选文件、要说出了什么事，在 Windows 上借系统自己的框（字走环境变量，不拼进命令） */
const winScript = script => `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $top = New-Object Windows.Forms.Form -Property @{ TopMost = $true }; ${script}`;
const windows = (script, vars = {}) => {
  if (!isWin) return '';
  return execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', winScript(script)],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...vars } }).trim();
};

/** 选文件的框开多久都行，服务照常干活（正在出的回答不停）。一次只开一个。QW_PICKER 可以换成别的脚本，测试用 */
let picking = null;
const pickPdf = promptText => picking ??= new Promise((done, fail) => {
  const own = process.env.QW_PICKER;
  const [cmd, args] = own ? [process.execPath, [own]] : ['powershell.exe', ['-NoProfile', '-STA', '-Command', winScript(
    "$d = New-Object Windows.Forms.OpenFileDialog -Property @{ Title = $env:QW_TEXT; Filter = 'PDF|*.pdf'; InitialDirectory = [Environment]::GetFolderPath('Desktop') }; if ($d.ShowDialog($top) -eq 'OK') { $d.FileName }")]];
  const p = spawn(cmd, args, { windowsHide: true, env: { ...process.env, QW_TEXT: promptText }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.setEncoding('utf8').on('data', d => { out += d; });
  p.stderr.setEncoding('utf8').on('data', d => { err = (err + d).slice(-300); });
  p.on('error', e => fail(new Error(`选文件的框打不开：${e.message}`)));
  p.on('close', code => (code ? fail(new Error(`选文件的框出错了：${err.trim() || code}`)) : done(out.trim())));
}).finally(() => { picking = null; });
const canPick = isWin || Boolean(process.env.QW_PICKER);

const openFolder = targetDir => {
  if (!targetDir || !fs.existsSync(targetDir)) return false;
  if (isWin) spawn('explorer.exe', [targetDir], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  else if (process.platform === 'darwin') spawn('open', [targetDir], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [targetDir], { detached: true, stdio: 'ignore' }).unref();
  return true;
};

let ready = false;
process.on('uncaughtException', e => {
  console.error(e);
  if (ready) return;
  if (isWin) windows("[void][Windows.Forms.MessageBox]::Show($top, $env:QW_TEXT, '圈问打不开')", { QW_TEXT: e.message });
  process.exit(1);
});

/** 开一个窗口。Windows 用 Edge 的应用窗口；QW_BROWSER 可以换成别的程序或一个 .mjs 脚本（地址是它的第一个参数） */
let launchedAt = 0;
function openWindow(url) {
  launchedAt = Date.now();
  const own = process.env.QW_BROWSER;
  const [cmd, args] = own ? (/\.m?js$/.test(own) ? [process.execPath, [own, url]] : [own, [url]])
    : isWin ? ['cmd.exe', ['/c', 'start', '', 'msedge', `--app=${url}`]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, args, { windowsHide: true, detached: true, stdio: 'ignore' }).on('error', e => console.error('窗口没开成', e.message)).unref();
}

// ── 只许一个圈问在写 ──：已经开着就把这次要看的书交给它，自己退出
{
  const other = await findServer(data);
  if (other.state === 'stuck') throw new Error(`圈问已经开着，但没有回应（进程 ${other.pid}）。请先在任务管理器里结束它，再打开。`);
  if (other.state === 'live') {
    if (process.argv[2]) {
      const r = await other.call('/open', { pdf: resolve(process.argv[2]), force: true, wait: false });
      if (!r.ok) { const text = await r.text(); let e; try { e = JSON.parse(text).error; } catch { e = text; } throw new Error(e); }
    }
    const { title, windows: n } = await (await other.call('/hello')).json();
    let up = false;
    if (n && isWin) {
      try { up = windows("if ((New-Object -ComObject WScript.Shell).AppActivate($env:QW_TEXT)) { 'up' }", { QW_TEXT: title ? `${title} · 圈问` : '圈问' }) === 'up'; } catch { /* 那就再开一个 */ }
    }
    if (!up && !process.env.QW_NO_DIALOG) openWindow(other.url);
    console.log('圈问已经开着，交给它了');
    process.exit(0);
  }
}

// ── 全局设置 ──
const settingsFile = join(data, '设置.json');
const ALLOWED_MODELS = new Set(['opus', 'sonnet', 'haiku']);
const ALLOWED_EFFORTS = new Set(['low', 'medium', 'high']);
const ALLOWED_THEMES = new Set(['light', 'warm', 'dark']);
let settings = {
  model: DEFAULT_MODEL,
  effort: DEFAULT_EFFORT,
  theme: 'light',
  pdfInvert: false,
  ...readJson(settingsFile, {}),
};
if (process.env.QW_MODEL) settings.model = process.env.QW_MODEL;
if (process.env.QW_EFFORT) settings.effort = process.env.QW_EFFORT;

function saveSettings(patch) {
  const next = { ...settings };
  if (typeof patch.model === 'string' && ALLOWED_MODELS.has(patch.model)) next.model = patch.model;
  if (typeof patch.effort === 'string' && ALLOWED_EFFORTS.has(patch.effort)) next.effort = patch.effort;
  if (typeof patch.theme === 'string' && ALLOWED_THEMES.has(patch.theme)) next.theme = patch.theme;
  if (typeof patch.pdfInvert === 'boolean') next.pdfInvert = patch.pdfInvert;
  writeJsonAtomic(settingsFile, next); // 没写成就抛错，设置保持原样
  settings = next;
  if (book && !turn) claude(); // 正在答的让它用原来的模型答完，下一问再换
}

// ── 书目与持久化 ──
const lastFile = join(data, '上次.json');
let book = null;
let cc = null, turn = null, look = null, stops = 0;
/** 删掉的编号：还在路上的回答回来了也不再存 */
const gone = new Set();
const deleted = new Map();
let startNotice = '';

function listRecent() {
  const entries = [];
  let names = [];
  try { names = fs.readdirSync(data); } catch { return []; }
  for (const name of names) {
    const dirPath = join(data, name);
    try { if (!fs.statSync(dirPath).isDirectory()) continue; } catch { continue; }
    const meta = readJson(join(dirPath, '书.json'), null);
    const place = readJson(join(dirPath, '看到哪.json'), null);
    const logPath = join(dirPath, '记录.jsonl');
    const itemsCount = fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length
      : 0;
    const pdfPath = meta?.pdf ?? (fs.existsSync(join(dirPath, '原书.pdf')) ? join(dirPath, '原书.pdf') : '');
    const title = meta?.title ?? name.replace(/-[0-9a-f]{10}$/i, '');
    const openedAt = meta?.openedAt ?? (() => {
      try { return fs.statSync(dirPath).mtime.toISOString(); } catch { return ''; }
    })();
    entries.push({
      id: name,
      title,
      pdf: pdfPath,
      exists: Boolean(pdfPath && fs.existsSync(pdfPath)),
      page: place?.page ?? 1,
      count: itemsCount,
      openedAt,
    });
  }
  return entries.sort((a, b) => (b.openedAt || '').localeCompare(a.openedAt || '')).slice(0, 24);
}

function loadBook(pdfPath, customTitle) {
  const abs = resolve(pdfPath);
  const buf = fs.readFileSync(abs);
  const title = customTitle || basename(abs, extname(abs));
  // 问答和标注认书的内容，不认位置和名字：书挪了、改名了都还在
  const mark = createHash('sha256').update(buf).digest('hex').slice(0, 10);
  const existingDir = fs.readdirSync(data).find(n => n.endsWith(`-${mark}`));
  const id = existingDir ?? `${safeName(title)}-${mark}`;
  const dir = join(data, id);
  fs.mkdirSync(dir, { recursive: true });

  const metaFile = join(dir, '书.json');
  const prevMeta = readJson(metaFile, {});
  const resolvedTitle = customTitle || (basename(abs) === '原书.pdf' && prevMeta.title ? prevMeta.title : title);

  // 切书时先收住旧对话：没答完的那半截要在读新书的记录之前存好（可能就是同一本）
  stops++;
  look = null;
  drop('切书了');

  book = Object.assign(openStore(dir, resolvedTitle), { id, pdf: abs }); // 读不出来就抛错，原来那本还开着
  writeJsonAtomic(metaFile, { ...prevMeta, title: resolvedTitle, pdf: abs, openedAt: new Date().toISOString() });
  const lastData = readJson(lastFile, {});
  const prevRecent = Array.isArray(lastData.recent) ? lastData.recent.filter(p => p && p !== abs) : [];
  writeJsonAtomic(lastFile, { pdf: abs, recent: [abs, ...prevRecent].slice(0, 12) });
  if (ready) claude();
  return book;
}

/** 说的是哪本书就只动哪本：切书前后送到的、AI 写给别的书的，都不能落到正开着的这本上 */
function storeFor(id) {
  if (book && (!id || id === book.id)) return book;
  const dir = id && basename(String(id)) === id ? join(data, id) : '';
  if (!dir || !fs.existsSync(join(dir, '书.json'))) throw Object.assign(new Error(id ? `没有这本书：${id}` : '当前没有打开的 PDF'), { status: id ? 404 : 409 });
  return openStore(dir, readJson(join(dir, '书.json'), {}).title ?? id);
}

// ── 推给页面 ──：有变化就说一声，页面自己来取 /notes 对一遍。from 是谁改的，不用再告诉它
const pages = new Set();
let rev = 0;
function tellPages(what, from) {
  rev++;
  for (const p of pages) if (!from || p.id !== from) p.res.write(`data: ${JSON.stringify({ rev, ...what })}\n\n`);
}
/** 等页面回一句（打开好了、原文找到了没有）；没窗口或等不到就是 null */
const waits = new Map();
const waitPage = (name, ms) => new Promise(done => {
  const end = v => { clearTimeout(timer); waits.delete(name); done(v); };
  const timer = setTimeout(end, ms, null);
  waits.get(name)?.(null);
  waits.set(name, end);
});

// 别的程序直接写了文件：停稳了（连着两次看都一样）就收进来
let stamp = '', taken = '';
setInterval(() => {
  if (!book) return;
  const now = book.id + [book.log, book.marksFile].map(p => { try { const s = fs.statSync(p); return `|${s.mtimeMs},${s.size}`; } catch { return '|'; } }).join('');
  if (now === stamp && now !== taken) {
    taken = now;
    try { const n = book.notices.length, a = syncItems(book), b = syncMarks(book); if (a || b || book.notices.length !== n) tellPages({ type: 'notes' }); } catch (e) { console.error(e); }
  }
  stamp = now;
}, 400).unref();

function deleteItem(id) {
  if (!book) return false;
  gone.add(id);
  const at = book.items.findIndex(i => i.id === id), item = book.items[at];
  const crop = item && hasCrop(book.dir, id) ? fs.readFileSync(cropPath(book.dir, id)) : null;
  if (turn?.itemId === id) { stops++; drop('已停止生成'); }
  const hidden = book.drawn.off.includes(id);
  if (!removeItem(book, id)) return false;
  if (item) deleted.set(id, { bookId: book.id, item, at, crop, hidden });
  return true;
}
/** 撤销删除：放回原来的位置，圈图也放回去。只在这次开着的时候有效 */
function restoreItem(id) {
  const was = deleted.get(id);
  if (!was || was.bookId !== book?.id) return false;
  if (was.crop) fs.writeFileSync(cropPath(book.dir, id), was.crop);
  putItem(book, was.item, was.at);
  if (was.hidden) changeMarks(book, { hide: [id] });
  deleted.delete(id);
  gone.delete(id);
  return true;
}

// 启动时决定初始 PDF
let initialPdf = process.argv[2] ? resolve(process.argv[2]) : readJson(lastFile, {}).pdf;
if (!initialPdf || !fs.existsSync(initialPdf)) {
  if (isWin && !process.env.QW_NO_DIALOG) {
    initialPdf = await pickPdf(initialPdf
      ? `圈问：《${basename(initialPdf, extname(initialPdf)).slice(0, 20)}》不在原来的地方了，选一下它在哪`
      : '圈问：选一个 PDF');
    if (!initialPdf) process.exit(0);
  } else {
    initialPdf = null;
  }
}
if (initialPdf && fs.existsSync(initialPdf)) {
  try { loadBook(initialPdf); }
  catch (e) { console.error(e); startNotice = `《${basename(initialPdf, extname(initialPdf))}》没打开：${e.message}`; }
}

// ── Claude Code：提前起好等着，一本书一场对话；停下就关掉，下次重起并带上最近两问 ──
function findClaudeExe() {
  if (process.env.QW_CLAUDE) return process.env.QW_CLAUDE;
  try {
    if (isWin) {
      return execFileSync('where.exe', ['claude'], { encoding: 'utf8', windowsHide: true })
        .split(/\r?\n/).find(p => /\.(exe|cmd)$/i.test(p)) ?? null;
    }
    return execFileSync('which', ['claude'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

const mockClaude = process.env.QW_MOCK_CLAUDE === '1';
const claudeExe = mockClaude ? 'mock' : findClaudeExe();
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE(CODE|_CODE)/.test(k)));

/** 现在这个进程是不是照现在的书和设置起的 */
const fits = me => me.model === settings.model && me.effort === settings.effort && me.dir === book?.dir;
function claude() {
  if (!book) return null;
  if (cc && !turn && !fits(cc)) drop('换了设置');
  const how = { used: false, model: settings.model, effort: settings.effort, dir: book.dir };
  if (mockClaude) {
    if (!cc) cc = { ...how, mock: true, p: { kill() {} } };
    return cc;
  }
  if (!claudeExe) return null;
  if (cc) return cc;
  const program = /\.cmd$/i.test(claudeExe)
    ? join(dirname(claudeExe), 'node_modules/@anthropic-ai/claude-code/bin/claude.exe')
    : claudeExe;
  const p = spawn(program, [
    '-p', '--safe-mode', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--verbose', '--tools', '', '--strict-mcp-config',
    '--no-session-persistence', '--model', settings.model, '--effort', settings.effort,
    '--system-prompt', PROMPT,
  ], { cwd: book.dir, env: childEnv, windowsHide: true });
  const me = cc = { ...how, p };
  let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-800); });
  p.stdin.on('error', () => {});
  createInterface({ input: p.stdout }).on('line', l => {
    let m; try { m = JSON.parse(l); } catch { return; }
    if (cc !== me || !turn) return;
    if (m.type === 'stream_event' && m.event.delta?.type === 'text_delta') turn.text(m.event.delta.text);
    if (m.type === 'result') turn.end(m.is_error ? `Claude 没答成：${m.result ?? m.subtype}` : null);
  });
  const gone = why => { if (cc !== me) return; cc = null; if (me.used) tellPages({ type: 'fresh' }); turn?.end(why); };
  p.on('error', e => gone(`Claude Code 起不来：${e.message}`));
  p.on('exit', code => gone(`Claude Code 退出了（${code}）${err ? '：' + err : ''}`));
  return me;
}

function drop(why) {
  const old = cc;
  cc = null;
  try { old?.p?.kill(); } catch { /* ignore */ }
  if (old?.used) tellPages({ type: 'fresh' }); // 新的没看过前面的图，下一问要重新带上
  turn?.end(why);
}

const pics = images => images.flatMap(i => [
  { type: 'text', text: i.label },
  { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: i.data } },
]);
const post = (me, content) => {
  if (me?.mock) return;
  me.p.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
};
function before(me) {
  const fresh = !me.used;
  me.used = true;
  const items = (book?.items ?? []).filter(i => i.a.trim());
  return fresh && items.length
    ? [{ type: 'text', text: '前面问过的（供参考）：\n' + items.slice(-2).map(i => `第 ${i.page} 页，问：${i.q}\n答：${i.a}`).join('\n\n') }]
    : [];
}

/** 读者刚圈完、还在打字：先把图给它看。接着圈了别处就排在后面 */
function lookFirst(id, images) {
  if (!book || (!claudeExe && !mockClaude)) return;
  const prev = look?.done;
  const mine = look = { id, images, me: null, done: null };
  mine.done = (async () => {
    await prev;
    if (look !== mine || turn) return; // 取消了或正在答别的：图留着，问的时候一起送
    const me = claude();
    if (!me) return;
    if (me.mock) {
      await new Promise(r => setTimeout(r, 80));
      if (look === mine) mine.me = me;
      return;
    }
    const error = await new Promise(end => {
      turn = { itemId: null, text() {}, end(e) { turn = null; end(e); } };
      post(me, [...before(me), ...pics(images), { type: 'text', text: '读者还在打字。先看图，只回一个"好"。' }]);
    });
    if (!error) mine.me = me;
  })();
}

function cancelLook(id) {
  if (!id || look?.id === id) look = null;
}

async function runMockStream(item, where) {
  const mine = turn; // 只喂自己那一轮：停下后马上再问，旧的不能混进新的
  const chunks = [
    `这一处的核心结论是把局部变化写成**线性近似**，并用积分余项控制误差。\n\n`,
    `### 推导步骤\n\n`,
    `1. 从定义出发，令增量 $\\Delta x = x - x_0$，则有：\n\n`,
    `$$f(x) = f(x_0) + f'(x_0)\\Delta x + \\int_{x_0}^{x} (x - t) f''(t)\\,dt$$\n\n`,
    `2. 书里跳过的关键一步是对余项做了一次**分部积分**，把边界项 $f'(x_0)(x - x_0)$ 提了出来。\n\n`,
    `> 注意：这里要求 $f''$ 在闭区间 $[x_0, x]$ 上连续。\n\n`,
    `可以用一小段 Python 数值验证一下（针对「${item.q}」，位置：${where}）：\n\n`,
    "```python\nimport math\nx0, dx = 1.0, 0.01\napprox = math.sin(x0) + math.cos(x0) * dx\nprint(abs(math.sin(x0 + dx) - approx))\n```\n",
  ];
  const times = Number(/\[\[长 (\d+)\]\]/.exec(item.q)?.[1] ?? 1); // 量性能用：同一段讲很多遍
  for (const [i, c] of Array.from({ length: times }, () => chunks).flat().entries()) {
    if (turn !== mine) return;
    if (item.q.includes('[[答到一半出错]]') && i === 3) return mine.end('假回答：答到一半出错');
    if (item.q.includes('[[没有回答]]')) return mine.end('假回答：没有回答');
    mine.text(c);
    await new Promise(r => setTimeout(r, Number(process.env.QW_MOCK_DELAY ?? 35)));
  }
  if (turn === mine) mine.end(null);
}

async function answer(res, { item, where, images = [], crop, lookId, bookId }, from) {
  const say = o => { if (!res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
  if (!book || (bookId && bookId !== book.id)) { say({ error: book ? '书已经切换了' : '请先打开一本 PDF' }); return void res.end(); }
  if (!cropPath(book.dir, String(item?.id ?? ''))) { say({ error: '提问缺少编号' }); return void res.end(); }
  const curBook = book;
  let a = '', me = null;
  const finish = error => {
    if (!error && !a.trim()) error = 'Claude 没有给出回答';
    if (error) say({ error });
    if (!cc) say({ fresh: true });
    try {
      if (gone.has(item.id)) return;
      if (book === curBook) syncItems(curBook);
      // 重答没答完就留着原来那条；头一次问的，问到一半也存（问题和圈都在），标上没答完
      const { partial, ...old } = curBook.items.find(x => x.id === item.id) ?? {};
      if (error && old.a?.trim()) return say({ kept: true });
      const done = { ...old, ...item, a, at: new Date().toISOString(), ...(me ? { model: me.model } : {}), ...(error ? { partial: true } : {}) };
      if (crop) fs.writeFileSync(cropPath(curBook.dir, done.id), Buffer.from(crop, 'base64'));
      putItem(curBook, done);
      if (book === curBook) tellPages({ type: 'notes' }, from);
      say({ saved: { id: done.id, at: done.at, partial: Boolean(error), hasCrop: hasCrop(curBook.dir, done.id) } });
    } catch (e) {
      console.error(e);
      say({ unsaved: `回答没写进磁盘：${e.message}` });
    } finally {
      if (!res.writableEnded) res.end();
    }
  };

  const ahead = look && (!lookId || look.id === lookId) ? look : null;
  const stop = stops;
  look = null;
  await ahead?.done;
  if (stop !== stops) { say({ fresh: true }); return finish('已停止生成'); } // 这次带来的图没送出去
  if (turn) drop('已停止生成'); // 等预读的时候又来了一问：后来的算数
  me = claude();
  if (!me) say({ fresh: true });
  if (!me) return finish('没找到本机已登录的 Claude Code（claude 命令）。请先安装并登录 Claude Code，或在环境变量 QW_CLAUDE 中指定路径。');
  if (ahead && ahead.me !== me) images = [...ahead.images, ...images];
  const content = [...before(me), ...pics(images), { type: 'text', text: `《${curBook.title}》${where}。\n问：${item.q}` }];
  turn = {
    itemId: item.id,
    text(t) { a += t; say({ text: t }); },
    end(error) {
      turn = null;
      if (cc && !fits(cc)) drop('换了设置');
      finish(error);
      if (book === curBook) claude();
    },
  };
  if (me.mock) void runMockStream(item, where);
  else post(me, content);
}

const notesOf = b => {
  syncItems(b);
  syncMarks(b);
  return { bookId: b.id, rev, items: b.items.map(i => ({ ...i, hasCrop: hasCrop(b.dir, i.id) })), marks: b.drawn.marks, off: b.drawn.off, notices: b.notices };
};
const place = b => readJson(b.placeFile, null);

function getStatePayload() {
  const recent = listRecent();
  const base = {
    settings,
    recent,
    claudeAvailable: Boolean(claudeExe || mockClaude),
    canPickFile: canPick,
  };
  if (!book) return { ...base, rev, bookId: null, title: '', pdfPath: '', place: null, items: [], marks: [], off: [], notices: startNotice ? [startNotice] : [] };
  return { ...base, title: book.title, pdfPath: book.pdf, place: place(book), ...notesOf(book) };
}

// ── 网页 ──
const key = process.env.QW_KEY ?? randomUUID();
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
};
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data: blob:; form-action 'none'; base-uri 'none'";

const readBodyBuf = async (req, maxBytes = 64 * 1024 * 1024) => {
  const chunks = [];
  let total = 0;
  for await (const d of req) {
    total += d.length;
    if (total > maxBytes) throw Object.assign(new Error('请求体过大'), { status: 413 });
    chunks.push(d);
  }
  return Buffer.concat(chunks);
};
const bodyJson = async req => {
  const buf = await readBodyBuf(req, 32 * 1024 * 1024);
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw Object.assign(new Error('无效的 JSON'), { status: 400 }); }
};
const sendJson = (res, dataObj, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(dataObj));
};

const API_EXACT = new Set([
  '/state', '/book', '/place', '/marks', '/look', '/cancel-look', '/ask', '/stop', '/alive',
  '/settings', '/open-book', '/switch-book', '/upload-book', '/open-folder', '/export-md', '/reset-session',
  '/hello', '/notes', '/open', '/ai', '/report',
]);
const isApiPath = pathname => API_EXACT.has(pathname) || pathname.startsWith('/crop/') || pathname.startsWith('/items/');

// 最后一个窗口关掉就退出；退出时把连接文件带走
const instance = randomUUID();
const QUIT_MS = Number(process.env.QW_QUIT_MS ?? 8000);
let quitting = null, address = '';
const quitSoon = ms => {
  if (process.env.QW_KEEP_ALIVE) return;
  clearTimeout(quitting);
  quitting = setTimeout(quit, ms);
};
const quit = () => { drop('关掉了'); process.exit(0); };
process.on('exit', () => { try { removeLink(data, instance); } catch { /* 留下的旧文件认得出来 */ } });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, quit);
const canOpen = Boolean(process.env.QW_OPEN) || (isWin && !process.env.QW_PORT);

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    const at = `${req.method} ${pathname}`;
    const ok = () => res.writeHead(204).end();

    if (isApiPath(pathname) && (req.headers['x-key'] ?? url.searchParams.get('k')) !== key) {
      return void res.writeHead(403).end();
    }

    const from = req.headers['x-client'];
    const changed = () => { for (const p of pages) if (p.id !== from) return tellPages({ type: 'notes' }, from); rev++; };

    if (at === 'GET /hello') {
      return sendJson(res, { app: 'quanwen', instance, pid: process.pid, windows: pages.size, bookId: book?.id ?? null, title: book?.title ?? '', page: book ? place(book)?.page ?? 1 : null, answering: Boolean(turn?.itemId) });
    }
    if (at === 'GET /notes') return book ? sendJson(res, notesOf(book)) : sendJson(res, { bookId: null, rev, items: [], marks: [], off: [], notices: [] });
    if (at === 'POST /report') {
      const { name, value } = await bodyJson(req);
      if (name === 'open') {
        if (!book || value?.bookId !== book.id) return ok(); // 说的是换走的那本
        const now = place(book);
        if (value.total && now?.total !== value.total) writeJsonAtomic(book.placeFile, { page: value.page, f: 0, zoom: 1, ...now, total: value.total });
      }
      waits.get(name)?.(value);
      return ok();
    }
    if (at === 'POST /open') {
      const b = await bodyJson(req);
      let pdf = b.pdf;
      if (!pdf && b.id) { const dir = storeFor(b.id).dir; pdf = [readJson(join(dir, '书.json'), {}).pdf, join(dir, '原书.pdf')].find(p => p && fs.existsSync(p)); }
      pdf ??= book?.pdf;
      if (!pdf || !fs.existsSync(pdf)) return sendJson(res, { error: pdf ? `找不到 ${pdf}` : '这本书的 PDF 不在原来的地方了' }, 404);
      const isSame = book && resolve(pdf) === book.pdf;
      if (!isSame && turn?.itemId && !b.force) return sendJson(res, { error: '窗口里正在回答，换书会打断它', busy: true }, 409);
      if (!isSame) loadBook(pdf);
      const total = place(book)?.total;
      const over = b.page && total && b.page > total ? b.page : 0;
      if (over) b.page = null;
      if (b.page) writeJsonAtomic(book.placeFile, { zoom: 1, ...place(book), page: b.page, f: 0 });
      const wait = b.wait === false ? null : waitPage('open', 20000);
      tellPages({ type: isSame ? 'goto' : 'book', page: b.page ?? null });
      if (!pages.size && Date.now() - launchedAt > 20000 && (canOpen || b.window)) openWindow(address);
      if (over) return sendJson(res, { error: `这本书只有 ${total} 页，没有第 ${over} 页` }, 400);
      const shown = pages.size || Date.now() - launchedAt < 20000 ? await wait : null;
      return sendJson(res, { bookId: book.id, title: book.title, page: shown?.page ?? place(book)?.page ?? 1, total: shown?.total ?? place(book)?.total ?? null, shown: Boolean(shown), windows: pages.size, error: shown?.error });
    }
    if (at === 'POST /ai') {
      const { bookId, ...b } = await bodyJson(req);
      const store = storeFor(bookId);
      // 引的原文先请页面在那一页找一遍，找不到就不加
      const quote = b.marks?.find(m => m.quote);
      let found = null;
      if (quote && store === book && pages.size) {
        found = waitPage(`found-${quote.id}`, 5000);
        tellPages({ type: 'find', id: quote.id, quote: quote.quote, page: quote.page });
        found = await found;
        if (found === false) return sendJson(res, { error: `第 ${quote.page} 页上没有这句原文，标注没有加`, missing: true }, 422);
      }
      applyAi(store, b);
      if (store !== book) return sendJson(res, { shown: false, found: null });
      tellPages({ type: 'notes', ai: [...(b.items ?? []), ...(b.marks ?? [])].map(x => x.id) });
      return sendJson(res, { shown: pages.size > 0, found });
    }

    if (at === 'GET /state') return sendJson(res, getStatePayload());

    if (at === 'GET /book') {
      if (!book || !fs.existsSync(book.pdf)) return void res.writeHead(404).end('当前没有打开的 PDF');
      const stat = fs.statSync(book.pdf);
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(stat.size), 'cache-control': 'no-store' });
      return void fs.createReadStream(book.pdf).on('error', e => {
        if (!res.headersSent) res.writeHead(500);
        res.end(`这个 PDF 读不了：${e.message}`);
      }).pipe(res);
    }

    if (req.method === 'GET' && pathname.startsWith('/crop/')) {
      const id = pathname.slice('/crop/'.length);
      if (!book || !cropPath(book.dir, id)) return void res.writeHead(404).end();
      const file = cropPath(book.dir, id);
      if (!hasCrop(book.dir, id)) return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'private, max-age=3600' });
      return void fs.createReadStream(file).pipe(res);
    }

    if (at === 'POST /place') {
      const { bookId, ...now } = await bodyJson(req);
      const b = storeFor(bookId), total = place(b)?.total;
      writeJsonAtomic(b.placeFile, { ...(total ? { total } : {}), ...now });
      return ok();
    }
    if (at === 'POST /marks') {
      const { bookId, ...c } = await bodyJson(req);
      changeMarks(storeFor(bookId), c);
      changed();
      return ok();
    }
    if (at === 'POST /settings') {
      saveSettings(await bodyJson(req));
      tellPages({ type: 'settings', settings }, from);
      return sendJson(res, { settings });
    }
    if (at === 'POST /stop') {
      stops++;
      if (turn) drop('已停止生成');
      return ok();
    }
    if (at === 'POST /reset-session') {
      stops++;
      look = null;
      drop('已开启新对话');
      if (book) claude();
      return ok();
    }
    if (at === 'POST /look') {
      const b = await bodyJson(req);
      lookFirst(b.id ?? randomUUID(), b.images ?? []);
      return ok();
    }
    if (at === 'POST /cancel-look') {
      const b = await bodyJson(req);
      cancelLook(b.id);
      return ok();
    }
    if (at === 'POST /ask') {
      const b = await bodyJson(req);
      if (turn && !look) drop('已停止生成');
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
      return await answer(res, b, from);
    }
    if (req.method === 'DELETE' && pathname.startsWith('/items/')) {
      const id = decodeURIComponent(pathname.slice('/items/'.length));
      if (!deleteItem(id)) return void res.writeHead(404).end();
      changed();
      return ok();
    }
    if (req.method === 'POST' && /^\/items\/[^/]+\/restore$/.test(pathname)) {
      if (!restoreItem(decodeURIComponent(pathname.split('/')[2]))) return void res.writeHead(404).end();
      changed();
      return ok();
    }
    if (at === 'POST /open-book') {
      if (!canPick) return sendJson(res, { unsupported: true });
      if (picking) return sendJson(res, { error: '选文件的框已经开着了，在任务栏里找一下' }, 409);
      const chosen = await pickPdf('圈问：选一个 PDF');
      if (!chosen) return sendJson(res, { cancelled: true });
      loadBook(chosen);
      tellPages({ type: 'book' }, from);
      return sendJson(res, { ok: true, state: getStatePayload() });
    }
    if (at === 'POST /switch-book') {
      const b = await bodyJson(req);
      let target = b.pdf;
      if (!target && b.id) {
        const safeId = basename(String(b.id));
        const dirPath = join(data, safeId);
        const meta = readJson(join(dirPath, '书.json'), null);
        target = meta?.pdf ?? (fs.existsSync(join(dirPath, '原书.pdf')) ? join(dirPath, '原书.pdf') : '');
        if ((!target || !fs.existsSync(target)) && canPick) {
          if (picking) return sendJson(res, { error: '选文件的框已经开着了，在任务栏里找一下' }, 409);
          target = await pickPdf(`圈问：《${(meta?.title ?? safeId).slice(0, 20)}》不在原来的地方了，选一下它在哪`);
        }
      }
      if (target === '') return sendJson(res, { cancelled: true });
      if (!target || !fs.existsSync(target)) {
        return sendJson(res, { error: '找不到这本 PDF，可能已被移动或删除' }, 404);
      }
      loadBook(target);
      tellPages({ type: 'book' }, from);
      return sendJson(res, { ok: true, state: getStatePayload() });
    }
    if (at === 'POST /upload-book') {
      const rawName = decodeURIComponent(String(req.headers['x-filename'] ?? 'book.pdf'));
      const cleanTitle = basename(rawName, extname(rawName)) || '未命名';
      const buf = await readBodyBuf(req, 200 * 1024 * 1024);
      if (!buf.length) return sendJson(res, { error: '空的 PDF 文件' }, 400);
      const mark = createHash('sha256').update(buf).digest('hex').slice(0, 10);
      const existingDir = fs.readdirSync(data).find(n => n.endsWith(`-${mark}`));
      const dir = join(data, existingDir ?? `${safeName(cleanTitle)}-${mark}`);
      fs.mkdirSync(dir, { recursive: true });
      const storedPdf = join(dir, '原书.pdf');
      fs.writeFileSync(storedPdf, buf);
      loadBook(storedPdf, cleanTitle);
      tellPages({ type: 'book' }, from);
      return sendJson(res, { ok: true, state: getStatePayload() });
    }
    if (at === 'POST /open-folder') {
      if (!book) return void res.writeHead(400).end();
      openFolder(book.dir);
      return ok();
    }
    if (at === 'GET /export-md') {
      if (!book) return void res.writeHead(404).end();
      const mdFile = join(book.dir, '问答.md');
      if (!fs.existsSync(mdFile)) rebuildMarkdown(book);
      const text = fs.readFileSync(mdFile, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${book.title}-问答.md`)}`,
        'cache-control': 'no-store',
      });
      return void res.end(text);
    }
    if (at === 'GET /alive') {
      clearTimeout(quitting);
      const me = { id: url.searchParams.get('c'), res };
      pages.add(me);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).write(`data: ${JSON.stringify({ type: 'hello', rev, bookId: book?.id ?? null })}\n\n`);
      return void req.on('close', () => { pages.delete(me); if (!pages.size) quitSoon(QUIT_MS); });
    }

    const file = resolve(dist, '.' + (pathname === '/' ? '/index.html' : decodeURIComponent(pathname)));
    if (req.method !== 'GET' || !file.startsWith(dist + sep) || !fs.existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'content-security-policy': CSP,
      'cache-control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(e.status ?? 500, { 'content-type': 'text/plain; charset=utf-8' });
    if (!res.writableEnded) res.end(e.message ?? '服务器出错了');
  }
});

server.listen(Number(process.env.QW_PORT ?? 0), '127.0.0.1', async () => {
  const other = await findServer(data); // 两下双击挨得很近：后写连接文件的那个让开
  if (other.state === 'live') {
    if (canOpen) openWindow(other.url);
    console.log('圈问已经开着，交给它了');
    return process.exit(0);
  }
  ready = true;
  address = `http://127.0.0.1:${server.address().port}/?k=${key}`;
  writeLink(data, { instance, pid: process.pid, port: server.address().port, key, startedAt: new Date().toISOString() });
  console.log(address);
  if (book) claude();
  if (canOpen) openWindow(address);
  if (process.env.QW_OPEN) quitSoon(Math.max(QUIT_MS, 90000)); // 命令行叫起来的，窗口一直没开成就别一直占着
});
