// 圈问的本地小服务：把 PDF 交给页面，把圈的图和问题交给本机已登录的 Claude Code。只听 127.0.0.1，要带钥匙才答应。
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODEL = process.env.QW_MODEL ?? 'opus';      // 想更快就改成 'sonnet'
const EFFORT = process.env.QW_EFFORT ?? 'low';
const PROMPT = `你在陪一位大学生读教材。读者会在书页上用红色笔圈一处，问一句；你会收到圈的那块、那一页和上一页的图。
- 先用一两句直接回答，再按需要讲推导。讲清"为什么"，补上书里跳过的步骤，用书里的记号和式号。
- 图里看不清、或要用到没给你的页，就说缺哪一页，不要猜书上写了什么。
- 不寒暄，不反问"懂了吗"，不复述问题。
- 用中文和 Markdown；公式用 $…$ 或 $$…$$。`;

const here = dirname(fileURLToPath(import.meta.url)), dist = join(here, 'dist'), data = process.env.QW_DATA ?? join(here, '数据');
fs.mkdirSync(data, { recursive: true });
const readJson = (p, or) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return or; throw e; } };
/** 后台没有窗口：要选文件、要说出了什么事，都借 Windows 自己的框（字走环境变量，不拼进命令） */
const windows = (script, vars) => execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command',
  `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $top = New-Object Windows.Forms.Form -Property @{ TopMost = $true }; ${script}`],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...vars } }).trim();
let ready = false;
process.on('uncaughtException', e => {
  console.error(e);
  if (ready) return;
  windows("[void][Windows.Forms.MessageBox]::Show($top, $env:QW_TEXT, '圈问打不开')", { QW_TEXT: e.message });
  process.exit(1);
});
const last = join(data, '上次.json');
let pdf = process.argv[2] ? resolve(process.argv[2]) : readJson(last, {}).pdf;
if (!pdf || !fs.existsSync(pdf)) pdf = windows(
  "$d = New-Object Windows.Forms.OpenFileDialog -Property @{ Title = $env:QW_TEXT; Filter = 'PDF|*.pdf'; InitialDirectory = [Environment]::GetFolderPath('Desktop') }; if ($d.ShowDialog($top) -eq 'OK') { $d.FileName }",
  { QW_TEXT: pdf ? `圈问：《${basename(pdf, extname(pdf)).slice(0, 20)}》不在原来的地方了，选一下它在哪` : '圈问：选一个 PDF' });
if (!pdf) process.exit(0);
fs.writeFileSync(last, JSON.stringify({ pdf }));
const title = basename(pdf, extname(pdf));
// 问答和标注认书的内容，不认位置和名字：书挪了、改名了都还在
const mark = createHash('sha256').update(fs.readFileSync(pdf)).digest('hex').slice(0, 10);
const dir = join(data, fs.readdirSync(data).find(n => n.endsWith(`-${mark}`)) ?? `${title.slice(0, 40).trim()}-${mark}`);
fs.mkdirSync(dir, { recursive: true });
const log = join(dir, '记录.jsonl'), placeFile = join(dir, '看到哪.json');
// 自己的标注，和擦掉了圈的那几问。先写新文件再换上：写到一半断电也不丢旧的
const marksFile = join(dir, '标注.json');
const drawn = readJson(marksFile, { marks: [], off: [] });
function changeMarks({ add = [], remove = [], hide = [], show = [] }) {
  drawn.marks = [...drawn.marks.filter(m => !remove.includes(m.id)), ...add];
  drawn.off = [...new Set([...drawn.off, ...hide])].filter(id => !show.includes(id));
  fs.writeFileSync(marksFile + '.新', JSON.stringify(drawn));
  fs.renameSync(marksFile + '.新', marksFile);
}
const items = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

// ── Claude Code：提前起好等着，一本书一场对话；停下就关掉，下次重起并带上最近两问 ──
const exe = process.env.QW_CLAUDE ?? execFileSync('where.exe', ['claude'], { encoding: 'utf8' }).split(/\r?\n/).find(p => /\.(exe|cmd)$/i.test(p));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE(CODE|_CODE)/.test(k)));
let cc = null, turn = null;
function claude() {
  if (cc) return cc;
  const program = /\.cmd$/i.test(exe) ? join(dirname(exe), 'node_modules/@anthropic-ai/claude-code/bin/claude.exe') : exe;
  const p = spawn(program, ['-p', '--safe-mode', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose',
    '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--model', MODEL, '--effort', EFFORT, '--system-prompt', PROMPT], { cwd: dir, env, windowsHide: true });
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
function drop(why) { const old = cc; cc = null; old?.p.kill(); turn?.end(why); }

const pics = images => images.flatMap(i => [{ type: 'text', text: i.label }, { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: i.data } }]);
const post = (me, content) => me.p.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
function before(me) {
  const fresh = !me.used; me.used = true;
  return fresh && items.length ? [{ type: 'text', text: '前面问过的（供参考）：\n' + items.slice(-2).map(i => `第 ${i.page} 页，问：${i.q}\n答：${i.a}`).join('\n\n') }] : [];
}

/** 读者刚圈完、还在打字：先把图给它看。接着圈了别处就排在后面 */
let look = null, stops = 0;
function lookFirst(images) {
  const prev = look?.done, mine = look = { images, me: null, done: null };
  mine.done = (async () => {
    await prev;
    if (turn) return;                       // 正在答别的：图留着，问的时候一起送
    const me = claude();
    const error = await new Promise(end => {
      turn = { text() {}, end(e) { turn = null; end(e); } };
      post(me, [...before(me), ...pics(images), { type: 'text', text: '读者还在打字。先看图，只回一个"好"。' }]);
    });
    if (!error) mine.me = me;
  })();
}

async function answer(res, { item, where, images, crop }) {
  const say = o => res.write(JSON.stringify(o) + '\n');
  const ahead = look, stop = stops; look = null;
  await ahead?.done;
  if (stop !== stops) { say({ error: '停下了' }); say({ fresh: true }); return void res.end(); }
  const me = claude();
  if (ahead && ahead.me !== me) images = [...ahead.images, ...images];
  let a = '';
  const content = [...before(me), ...pics(images), { type: 'text', text: `《${title}》${where}。\n问：${item.q}` }];
  turn = {
    text(t) { a += t; say({ text: t }); },
    end(error) {
      turn = null;
      if (error) say({ error });
      if (!cc) say({ fresh: true });
      if (a) {
        const done = { ...item, a, at: new Date().toISOString() };
        items.push(done);
        fs.appendFileSync(log, JSON.stringify(done) + '\n');
        if (crop) fs.writeFileSync(join(dir, `${item.id}.webp`), Buffer.from(crop, 'base64'));
        fs.appendFileSync(join(dir, '问答.md'), `## 第 ${item.page} 页：${item.q}\n\n${crop ? `![圈的地方](${item.id}.webp)\n\n` : ''}${a}\n\n`);
      }
      res.end();
      claude();
    },
  };
  post(me, content);
}

// ── 网页 ──
const key = process.env.QW_KEY ?? randomUUID();
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.woff2': 'font/woff2' };
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data: blob:; form-action 'none'; base-uri 'none'";
const body = async req => { const c = []; for await (const d of req) c.push(d); return JSON.parse(Buffer.concat(c).toString('utf8')); };
let open = 0, quitting = null;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x'), at = `${req.method} ${url.pathname}`;
    const ok = () => res.writeHead(204).end();
    const api = ['/state', '/book', '/place', '/marks', '/look', '/ask', '/stop', '/alive'].includes(url.pathname);
    if (api && (req.headers['x-key'] ?? url.searchParams.get('k')) !== key) return void res.writeHead(403).end();
    if (at === 'GET /state') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ title, place: readJson(placeFile, null), items, ...drawn }));
    if (at === 'GET /book') return void fs.createReadStream(pdf).on('error', e => { if (!res.headersSent) res.writeHead(500); res.end(`这个 PDF 读不了：${e.message}`); }).pipe(res);
    if (at === 'POST /place') { fs.writeFileSync(placeFile, JSON.stringify(await body(req))); return ok(); }
    if (at === 'POST /marks') { changeMarks(await body(req)); return ok(); }
    if (at === 'POST /stop') { stops++; if (turn) drop('停下了'); return ok(); }
    if (at === 'POST /ask') { const b = await body(req); if (turn && !look) drop('停下了'); res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' }); return await answer(res, b); }
    if (at === 'POST /look') { lookFirst((await body(req)).images); return ok(); }
    if (at === 'GET /alive') {
      open++; clearTimeout(quitting);
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(':\n\n');
      return void req.on('close', () => { if (--open === 0) quitting = setTimeout(() => { drop('关掉了'); process.exit(0); }, 8000); });
    }
    const file = resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (req.method !== 'GET' || !file.startsWith(dist + sep) || !fs.existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP, 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); }
});
server.listen(Number(process.env.QW_PORT ?? 0), '127.0.0.1', () => {
  ready = true;
  const url = `http://127.0.0.1:${server.address().port}/?k=${key}`;
  console.log(url);
  claude();
  if (!process.env.QW_PORT) spawn('cmd.exe', ['/c', 'start', '', 'msedge', `--app=${url}`], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
});
