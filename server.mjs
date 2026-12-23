// 圈问的本地小服务：把 PDF 交给页面，把圈的图和问题交给本机已登录的 Claude Code。只听 127.0.0.1，要带钥匙才答应。
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const readJson = (p, or) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return or; return or; }
};
const writeJsonAtomic = (p, obj) => {
  const tmp = `${p}.新`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
};
const writeTextAtomic = (p, text) => {
  const tmp = `${p}.新`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
};
const safeName = name => name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 40).trim() || '未命名';

/** 后台没有窗口：要选文件、要说出了什么事，在 Windows 上借系统自己的框（字走环境变量，不拼进命令） */
const windows = (script, vars = {}) => {
  if (!isWin) return '';
  return execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command',
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $top = New-Object Windows.Forms.Form -Property @{ TopMost = $true }; ${script}`],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...vars } }).trim();
};

const pickPdf = promptText => windows(
  "$d = New-Object Windows.Forms.OpenFileDialog -Property @{ Title = $env:QW_TEXT; Filter = 'PDF|*.pdf'; InitialDirectory = [Environment]::GetFolderPath('Desktop') }; if ($d.ShowDialog($top) -eq 'OK') { $d.FileName }",
  { QW_TEXT: promptText }
);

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
  const prevModel = settings.model;
  const prevEffort = settings.effort;
  if (typeof patch.model === 'string' && ALLOWED_MODELS.has(patch.model)) settings.model = patch.model;
  if (typeof patch.effort === 'string' && ALLOWED_EFFORTS.has(patch.effort)) settings.effort = patch.effort;
  if (typeof patch.theme === 'string' && ALLOWED_THEMES.has(patch.theme)) settings.theme = patch.theme;
  if (typeof patch.pdfInvert === 'boolean') settings.pdfInvert = patch.pdfInvert;
  writeJsonAtomic(settingsFile, settings);
  if ((settings.model !== prevModel || settings.effort !== prevEffort) && !turn) {
    drop('已切换模型');
    if (book) claude();
  }
}

// ── 书目与持久化 ──
const lastFile = join(data, '上次.json');
let book = null;
let cc = null, turn = null, look = null, stops = 0;

function readItems(logPath) {
  if (!fs.existsSync(logPath)) return [];
  const out = [];
  for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip corrupted line */ }
  }
  return out;
}

function writeItems(b) {
  const content = b.items.map(i => JSON.stringify(i)).join('\n') + (b.items.length ? '\n' : '');
  writeTextAtomic(b.log, content);
}

function rebuildMarkdown(b) {
  const parts = [`# ${b.title}\n`];
  for (const item of b.items) {
    const hasCrop = fs.existsSync(join(b.dir, `${item.id}.webp`));
    parts.push(`## 第 ${item.page} 页：${item.q}\n`);
    if (hasCrop) parts.push(`![圈的地方](${item.id}.webp)\n`);
    else if (item.anchor?.kind === 'text' && item.anchor.quote) parts.push(`> ${String(item.anchor.quote).replace(/\n/g, '\n> ')}\n`);
    parts.push(`${item.a}\n`);
  }
  writeTextAtomic(join(b.dir, '问答.md'), parts.join('\n'));
}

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
  writeJsonAtomic(metaFile, { title: resolvedTitle, pdf: abs, openedAt: new Date().toISOString() });

  const lastData = readJson(lastFile, {});
  const prevRecent = Array.isArray(lastData.recent) ? lastData.recent.filter(p => p && p !== abs) : [];
  writeJsonAtomic(lastFile, { pdf: abs, recent: [abs, ...prevRecent].slice(0, 12) });

  const log = join(dir, '记录.jsonl');
  const placeFile = join(dir, '看到哪.json');
  const marksFile = join(dir, '标注.json');
  const drawn = readJson(marksFile, { marks: [], off: [] });
  if (!Array.isArray(drawn.marks)) drawn.marks = [];
  if (!Array.isArray(drawn.off)) drawn.off = [];
  const items = readItems(log);

  // 切书时清理旧对话
  stops++;
  look = null;
  drop('切书了');

  book = { id, pdf: abs, title: resolvedTitle, dir, log, placeFile, marksFile, drawn, items };
  if (ready) claude();
  return book;
}

function changeMarks({ add = [], remove = [], hide = [], show = [] }) {
  if (!book) return;
  book.drawn.marks = [...book.drawn.marks.filter(m => !remove.includes(m.id)), ...add];
  book.drawn.off = [...new Set([...book.drawn.off, ...hide])].filter(id => !show.includes(id));
  writeJsonAtomic(book.marksFile, book.drawn);
}

function deleteItem(id) {
  if (!book) return false;
  const idx = book.items.findIndex(i => i.id === id);
  if (idx < 0) return false;
  book.items.splice(idx, 1);
  book.drawn.off = book.drawn.off.filter(x => x !== id);
  writeJsonAtomic(book.marksFile, book.drawn);
  writeItems(book);
  rebuildMarkdown(book);
  const cropPath = join(book.dir, `${id}.webp`);
  try { if (fs.existsSync(cropPath)) fs.unlinkSync(cropPath); } catch { /* ignore */ }
  return true;
}

// 启动时决定初始 PDF
let initialPdf = process.argv[2] ? resolve(process.argv[2]) : readJson(lastFile, {}).pdf;
if (!initialPdf || !fs.existsSync(initialPdf)) {
  if (isWin && !process.env.QW_NO_DIALOG) {
    initialPdf = pickPdf(initialPdf
      ? `圈问：《${basename(initialPdf, extname(initialPdf)).slice(0, 20)}》不在原来的地方了，选一下它在哪`
      : '圈问：选一个 PDF');
    if (!initialPdf) process.exit(0);
  } else {
    initialPdf = null;
  }
}
if (initialPdf && fs.existsSync(initialPdf)) loadBook(initialPdf);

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

function claude() {
  if (!book) return null;
  if (mockClaude) {
    if (!cc) cc = { mock: true, used: false, p: { kill() {} } };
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
  const me = cc = { p, used: false };
  let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-800); });
  p.stdin.on('error', () => {});
  createInterface({ input: p.stdout }).on('line', l => {
    let m; try { m = JSON.parse(l); } catch { return; }
    if (cc !== me || !turn) return;
    if (m.type === 'stream_event' && m.event.delta?.type === 'text_delta') turn.text(m.event.delta.text);
    if (m.type === 'result') turn.end(m.is_error ? `Claude 没答成：${m.result ?? m.subtype}` : null);
  });
  const gone = why => { if (cc !== me) return; cc = null; turn?.end(why); };
  p.on('error', e => gone(`Claude Code 起不来：${e.message}`));
  p.on('exit', code => gone(`Claude Code 退出了（${code}）${err ? '：' + err : ''}`));
  return me;
}

function drop(why) {
  const old = cc;
  cc = null;
  try { old?.p?.kill(); } catch { /* ignore */ }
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
  const items = book?.items ?? [];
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
      turn = { text() {}, end(e) { turn = null; end(e); } };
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
  for (const c of chunks) {
    if (turn !== mine) return;
    mine.text(c);
    await new Promise(r => setTimeout(r, 35));
  }
  if (turn === mine) mine.end(null);
}

async function answer(res, { item, where, images = [], crop, lookId }) {
  const say = o => { if (!res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
  if (!book) { say({ error: '请先打开一本 PDF' }); return void res.end(); }
  const ahead = look && (!lookId || look.id === lookId) ? look : null;
  const stop = stops;
  look = null;
  await ahead?.done;
  if (stop !== stops) { say({ error: '已停止生成' }); say({ fresh: true }); return void res.end(); }
  const me = claude();
  if (!me) {
    say({ error: '没找到本机已登录的 Claude Code（claude 命令）。请先安装并登录 Claude Code，或在环境变量 QW_CLAUDE 中指定路径。' });
    say({ fresh: true });
    return void res.end();
  }
  if (ahead && ahead.me !== me) images = [...ahead.images, ...images];
  let a = '';
  const curBook = book;
  const content = [...before(me), ...pics(images), { type: 'text', text: `《${curBook.title}》${where}。\n问：${item.q}` }];
  turn = {
    text(t) { a += t; say({ text: t }); },
    end(error) {
      turn = null;
      if (error) say({ error });
      if (!cc) say({ fresh: true });
      if (a && book === curBook) {
        const done = { ...item, a, at: new Date().toISOString() };
        const existingIdx = curBook.items.findIndex(x => x.id === done.id);
        if (existingIdx >= 0) curBook.items[existingIdx] = done;
        else curBook.items.push(done);
        if (crop) fs.writeFileSync(join(curBook.dir, `${done.id}.webp`), Buffer.from(crop, 'base64'));
        writeItems(curBook);
        rebuildMarkdown(curBook);
        say({ saved: { id: done.id, at: done.at, hasCrop: Boolean(crop) || fs.existsSync(join(curBook.dir, `${done.id}.webp`)) } });
      }
      if (!res.writableEnded) res.end();
      if (book === curBook) claude();
    },
  };
  if (me.mock) void runMockStream(item, where);
  else post(me, content);
}

function getStatePayload() {
  const recent = listRecent();
  const base = {
    settings,
    recent,
    claudeAvailable: Boolean(claudeExe || mockClaude),
    canPickFile: isWin,
  };
  if (!book) return { ...base, bookId: null, title: '', pdfPath: '', place: null, items: [], marks: [], off: [] };
  const enrichedItems = book.items.map(i => ({
    ...i,
    hasCrop: fs.existsSync(join(book.dir, `${i.id}.webp`)),
  }));
  return {
    ...base,
    bookId: book.id,
    title: book.title,
    pdfPath: book.pdf,
    place: readJson(book.placeFile, null),
    items: enrichedItems,
    marks: book.drawn.marks,
    off: book.drawn.off,
  };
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
]);
const isApiPath = pathname => API_EXACT.has(pathname) || pathname.startsWith('/crop/') || pathname.startsWith('/items/');

let open = 0, quitting = null;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    const at = `${req.method} ${pathname}`;
    const ok = () => res.writeHead(204).end();

    if (isApiPath(pathname) && (req.headers['x-key'] ?? url.searchParams.get('k')) !== key) {
      return void res.writeHead(403).end();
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
      if (!book || !/^[a-zA-Z0-9_-]{4,64}$/.test(id)) return void res.writeHead(404).end();
      const file = join(book.dir, `${id}.webp`);
      if (!fs.existsSync(file)) return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'private, max-age=3600' });
      return void fs.createReadStream(file).pipe(res);
    }

    if (at === 'POST /place') {
      if (book) writeJsonAtomic(book.placeFile, await bodyJson(req));
      return ok();
    }
    if (at === 'POST /marks') {
      changeMarks(await bodyJson(req));
      return ok();
    }
    if (at === 'POST /settings') {
      saveSettings(await bodyJson(req));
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
      return await answer(res, b);
    }
    if (req.method === 'DELETE' && pathname.startsWith('/items/')) {
      const id = decodeURIComponent(pathname.slice('/items/'.length));
      if (!deleteItem(id)) return void res.writeHead(404).end();
      return ok();
    }
    if (at === 'POST /open-book') {
      if (!isWin) return sendJson(res, { unsupported: true });
      const chosen = pickPdf('圈问：选一个 PDF');
      if (!chosen) return sendJson(res, { cancelled: true });
      loadBook(chosen);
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
        if ((!target || !fs.existsSync(target)) && isWin) {
          target = pickPdf(`圈问：《${(meta?.title ?? safeId).slice(0, 20)}》不在原来的地方了，选一下它在哪`);
        }
      }
      if (!target || !fs.existsSync(target)) {
        return sendJson(res, { error: '找不到这本 PDF，可能已被移动或删除' }, 404);
      }
      loadBook(target);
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
      open++;
      clearTimeout(quitting);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).write(':\n\n');
      return void req.on('close', () => {
        if (--open === 0 && !process.env.QW_KEEP_ALIVE) {
          quitting = setTimeout(() => { drop('关掉了'); process.exit(0); }, 8000);
        }
      });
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

server.listen(Number(process.env.QW_PORT ?? 0), '127.0.0.1', () => {
  ready = true;
  const url = `http://127.0.0.1:${server.address().port}/?k=${key}`;
  console.log(url);
  if (book) claude();
  if (!process.env.QW_PORT && isWin) {
    spawn('cmd.exe', ['/c', 'start', '', 'msedge', `--app=${url}`], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  }
});
