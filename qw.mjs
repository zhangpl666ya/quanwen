#!/usr/bin/env node
// 圈问的命令行入口，给 AI 和脚本用。窗口开着就全部经过它写；没开就自己写文件。用法见 AGENTS.md 或 node qw.mjs help。
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findServer } from './link.mjs';
import { aiItem, aiMark, applyAi, cropPath, hasCrop, openStore, readJson } from './store.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const data = process.env.QW_DATA ?? join(here, '数据');

const HELP = `圈问命令行。在仓库目录里跑：node qw.mjs <命令>。每个命令都可以加 --json。

看
  status                                  窗口开没开、现在是哪本书第几页
  books                                   所有的书（编号、标题、页码、问答数）
  list  [--since 时间] [--page 3] [--type qa|mark] [--by reader|ai] [--last 5]
                                          问答和标注，按时间从旧到新
  show  <编号|last>                       一条的全文，带圈图的文件路径；last 是读者最新的一条问答

动窗口
  open  <文件.pdf> [--page 3]             打开这本并跳到第 3 页；窗口没开会先开
  goto  <页码>                            现在这本跳到第几页

加内容（页面上会标明是 AI 加的，读者能撤销）
  answer --page 3 --question "问什么" --text "答什么" [--quote "书上的原文"]
  answer --to <编号|last> --text "接着这条问答再答一条"
  mark   --page 3 --quote "书上的原文" [--note "说明"]
  mark   --page 3 --box 0.1,0.2,0.5,0.08 [--note "说明"]     左上角 x,y 和宽,高，页面的 0–1
  mark   --page 3 --point 0.5,0.4 [--note "说明"]
  rm     <编号>...                        撤掉 AI 加的内容；读者自己的删不了

都能用
  --book <编号或标题的一部分>             不写就是窗口里开着的那本，窗口没开就是上次看的那本
  --file <路径|->                         代替 --text，从文件或标准输入读，长回答用它
  --since                                 2026-12-23T08:00:00Z、2026-12-23（本地零点）、30m、2h、1d；
                                          list 的结果里有 now，下次原样传回来就只拿新的`;

class Stop extends Error { constructor(message, next, code = 1) { super(message); this.next = next; this.code = code; } }
const usage = (message, next = '运行 node qw.mjs help 看每个命令的写法') => new Stop(message, next, 2);

const OPTIONS = {
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, force: { type: 'boolean' },
  ...Object.fromEntries(['book', 'page', 'since', 'type', 'by', 'last', 'question', 'text', 'file', 'quote', 'to', 'box', 'point', 'note'].map(k => [k, { type: 'string' }])),
};
/** 每个命令认哪些选项、要几个位置参数 */
const COMMANDS = {
  help: [[], 0, 1], status: [[], 0, 0], books: [[], 0, 0],
  list: [['book', 'page', 'since', 'type', 'by', 'last'], 0, 0], show: [['book'], 1, 1],
  open: [['book', 'page', 'force'], 0, 1], goto: [['page'], 0, 1],
  answer: [['book', 'page', 'question', 'text', 'file', 'quote', 'to'], 0, 0],
  mark: [['book', 'page', 'quote', 'box', 'point', 'note'], 0, 0], rm: [['book'], 1, 999],
};

const pageNo = v => {
  if (v === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(v)) throw usage(`页码要是从 1 开始的整数，收到的是「${v}」`);
  return Number(v);
};
const count = v => { if (!/^[1-9]\d*$/.test(v)) throw usage(`--last 要是正整数，收到的是「${v}」`); return Number(v); };
const numbers = (name, v) => v.split(/[,，\s]+/).filter(Boolean).map(x => { const n = Number(x); if (!Number.isFinite(n)) throw usage(`--${name} 里的「${x}」不是数字`); return n; });
function since(v) {
  const ago = /^(\d+)\s*([mhd])$/.exec(v);
  if (ago) return Date.now() - ago[1] * { m: 6e4, h: 36e5, d: 864e5 }[ago[2]];
  const at = new Date(/^\d{4}-\d\d-\d\d$/.test(v) ? `${v}T00:00:00` : v).getTime();
  if (Number.isNaN(at)) throw usage(`看不懂时间「${v}」`, '写成 2026-12-23T08:00:00Z、2026-12-23、30m、2h 或 1d');
  return at;
}

function allBooks() {
  let names = [];
  try { names = fs.readdirSync(data); } catch { /* 还没用过 */ }
  return names.flatMap(id => {
    const dir = join(data, id), meta = readJson(join(dir, '书.json'), null);
    if (!meta) return [];
    const place = readJson(join(dir, '看到哪.json'), null);
    return [{ id, dir, title: meta.title ?? id, pdf: meta.pdf ?? '', openedAt: meta.openedAt ?? '', page: place?.page ?? 1, total: place?.total ?? null }];
  }).sort((a, b) => b.openedAt.localeCompare(a.openedAt));
}
function pickBook(want, server) {
  const books = allBooks();
  if (!books.length) throw new Stop('还没有任何书', '先打开一本：node qw.mjs open <文件.pdf>');
  if (!want) return books.find(b => b.id === server.hello?.bookId) ?? books[0];
  const hit = books.filter(b => b.id === want);
  const some = hit.length ? hit : books.filter(b => b.title === want);
  const found = some.length ? some : books.filter(b => b.title.includes(want) || b.id.includes(want));
  if (found.length === 1) return found[0];
  throw found.length
    ? new Stop(`「${want}」对得上 ${found.length} 本书`, `用编号指明：${found.map(b => b.id).join('、')}`)
    : new Stop(`没有叫「${want}」的书`, '用 node qw.mjs books 看有哪些');
}

const rowOfItem = (dir, i) => ({
  type: 'qa', id: i.id, page: i.page, at: i.at ?? null, by: i.by ?? 'reader', q: i.q, a: i.a, quote: i.anchor?.quote ?? null,
  partial: Boolean(i.partial), replyTo: i.replyTo ?? null, crop: hasCrop(dir, i.id) ? cropPath(dir, i.id) : null,
});
function boxOf(m) {
  const n = m.inner, r = x => Math.round(x * 1e4) / 1e4;
  if (!n) return null;
  if (n.kind === 'region') return [n.x, n.y, n.w, n.h].map(r);
  const pts = n.kind === 'stroke' ? n.points : [[n.x, n.y]], xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return [x, y, Math.max(...xs) - x, Math.max(...ys) - y].map(r);
}
const rowOfMark = m => ({ type: 'mark', id: m.id, page: m.page, at: m.at ?? null, by: m.by ?? 'reader', kind: m.quote ? 'quote' : m.inner?.kind ?? 'page', quote: m.quote ?? null, note: m.note ?? null, box: boxOf(m) });
const rowsOf = b => { const s = openStore(b.dir, b.title, true); return { rows: [...s.items.map(i => rowOfItem(b.dir, i)), ...s.drawn.marks.map(rowOfMark)], notices: s.notices }; };

const when = at => (at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '时间没记');
const who = r => (r.by === 'ai' ? ' · AI 加的' : '');
const short = (t, n = 70) => { const s = t.replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const line = r => (r.type === 'qa'
  ? `${r.id}  第 ${r.page} 页  问答${who(r)}${r.partial ? ' · 没答完' : ''}  ${when(r.at)}\n    问：${short(r.q)}\n    答：${short(r.a) || '（没有回答）'}`
  : `${r.id}  第 ${r.page} 页  标注${who(r)}  ${when(r.at)}\n    ${r.quote ? `原文：${short(r.quote)}` : `位置：${r.box ? r.box.join(', ') : '整页'}`}${r.note ? `\n    说明：${short(r.note)}` : ''}`);

async function send(server, path, body, ms) {
  let r, text;
  try { r = await server.call(path, body, ms); text = await r.text(); }
  catch (e) { throw new Stop(`圈问的窗口没有回应（${e.name === 'TimeoutError' ? '等太久了' : '连接断了'}）`, '用 node qw.mjs status 看看，再试一次'); }
  let got; try { got = JSON.parse(text); } catch { got = { error: text || `HTTP ${r.status}` }; }
  if (r.ok) return got;
  throw new Stop(got.error, got.busy ? '等回答完再试，或加 --force 打断它'
    : got.missing ? '核对页码和原文（要和书上的字一样，空格不计较）；扫描的书没有字可找，改用 --box 或 --point'
    : r.status === 404 ? '用 node qw.mjs list 或 books 核对编号' : '按上面说的改了再试');
}

/** 窗口没开：把服务叫起来，它会自己开窗口 */
async function launch(pdf) {
  if (!fs.existsSync(join(here, 'dist', 'index.html'))) throw new Stop('页面还没构建', `在 ${here} 里运行 npm ci 和 npm run build，再试`);
  const env = { ...process.env, QW_OPEN: '1', QW_NO_DIALOG: '1' };
  delete env.QW_KEY;
  const log = join(data, '启动.log');
  fs.mkdirSync(data, { recursive: true });
  const out = fs.openSync(log, 'w', 0o600);
  const p = spawn(process.execPath, [join(here, 'server.mjs'), pdf], { cwd: here, env, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', out] });
  fs.closeSync(out);
  let dead = false;
  p.on('exit', () => { dead = true; }).on('error', () => { dead = true; });
  p.unref();
  for (const end = Date.now() + 20000; Date.now() < end;) {
    const server = await findServer(data);
    if (server.state === 'live') return server;
    if (dead) break;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Stop('圈问没启动起来', `原因在 ${log} 里`);
}

async function open(server, body, page) {
  const r = await send(server, '/open', { ...body, page, window: true }, 45000);
  if (r.error) throw new Stop(`打开了，但页面显示不出来：${r.error}`, '换一个能正常打开的 PDF');
  if (page && r.total && page > r.total) throw new Stop(`这本书只有 ${r.total} 页，没有第 ${page} 页`, `窗口停在第 ${r.page} 页；换一个页码再试`);
  if (!r.shown) throw new Stop(`《${r.title}》已经打开，但没等到窗口显示出来`, '请读者看一眼圈问的窗口开没开；没有浏览器的机器可以用 QW_BROWSER 指定一个');
  return { out: { book: { id: r.bookId, title: r.title }, page: r.page, total: r.total }, text: `《${r.title}》，第 ${r.page} 页，共 ${r.total} 页` };
}

function textOf(v) {
  if (v.text !== undefined && v.file !== undefined) throw usage('--text 和 --file 只能用一个');
  let t = v.text;
  if (v.file !== undefined) {
    try { t = fs.readFileSync(v.file === '-' ? 0 : resolve(v.file), 'utf8').replace(/^\uFEFF/, ''); }
    catch (e) { throw new Stop(`读不了 ${v.file}（${e.code ?? e.message}）`, '检查路径，或者改用 --text'); }
  }
  if (!t?.trim()) throw usage('没有回答的内容', '用 --text "…" 直接写，长的用 --file 路径，或 --file - 从标准输入读');
  return t.trim();
}

const guard = f => { try { return f(); } catch (e) { throw e.status === 400 ? usage(e.message) : e; } };
/** 写：窗口开着交给它，没开自己写 */
async function write(server, book, change) {
  if (server.state === 'live') return send(server, '/ai', { bookId: book.id, ...change });
  applyAi(openStore(book.dir, book.title), change);
  return { shown: false };
}

const run = {
  async status(_v, _p, server) {
    const h = server.hello;
    const b = allBooks().find(x => x.id === h?.bookId);
    if (!h) return { out: { window: false, book: null }, text: '圈问没开。用 node qw.mjs open <文件.pdf> 打开；列出、读、加内容现在也能用。' };
    return {
      out: { window: h.windows > 0, book: b && { id: b.id, title: b.title }, page: h.page, total: b?.total ?? null, answering: h.answering },
      text: `${h.windows ? '圈问开着' : '圈问的服务在，窗口没开'}：${b ? `《${b.title}》第 ${h.page} 页${b.total ? `，共 ${b.total} 页` : ''}` : '还没打开书'}${h.answering ? '，正在回答' : ''}`,
    };
  },
  async books() {
    const books = allBooks().map(({ dir, ...b }) => ({ ...b, exists: Boolean(b.pdf && fs.existsSync(b.pdf)), count: openStore(dir, b.title, true).items.length }));
    return { out: { books }, text: books.map(b => `${b.id}\n    《${b.title}》看到第 ${b.page} 页，${b.count} 条问答${b.exists ? '' : '（PDF 不在原来的地方了）'}`).join('\n') || '还没有任何书。用 node qw.mjs open <文件.pdf> 打开一本。' };
  },
  async list(v, _p, server) {
    if (v.type && !['qa', 'mark'].includes(v.type)) throw usage(`--type 只能是 qa（问答）或 mark（标注），收到的是「${v.type}」`);
    if (v.by && !['reader', 'ai'].includes(v.by)) throw usage(`--by 只能是 reader（读者）或 ai，收到的是「${v.by}」`);
    const after = v.since === undefined ? null : since(v.since), page = pageNo(v.page), last = v.last && count(v.last);
    const now = new Date().toISOString();
    const book = pickBook(v.book, server);
    const { rows, notices } = rowsOf(book);
    let got = rows.filter(r => (!v.type || r.type === v.type) && (!v.by || r.by === v.by) && (!page || r.page === page) && (after === null || (r.at && new Date(r.at).getTime() > after)));
    got.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
    if (last) got = got.slice(-last);
    return {
      out: { book: { id: book.id, title: book.title }, now, count: got.length, entries: got, ...(notices.length ? { notices } : {}) },
      text: [`《${book.title}》${got.length} 条${after === null ? '' : `（${when(after)} 之后）`}`, ...got.map(line), ...notices.map(n => `注意：${n}`), `下次只拿新的：--since ${now}`].join('\n'),
    };
  },
  async show(v, [id], server) {
    const book = pickBook(v.book, server), { rows } = rowsOf(book);
    const r = findRow(rows, id, book);
    return {
      out: { book: { id: book.id, title: book.title }, entry: r },
      text: r.type === 'mark' ? line(r) : [`${r.id}  第 ${r.page} 页${who(r)}${r.partial ? ' · 没答完' : ''}  ${when(r.at)}`, r.crop ? `圈图：${r.crop}` : '圈图：没有', ...(r.quote ? [`选中的原文：${r.quote}`] : []), `问：${r.q}`, '', r.a || '（没有回答）'].join('\n'),
    };
  },
  async open(v, [file], server) {
    const page = pageNo(v.page);
    if (!file === !v.book) throw usage('说一下打开哪本：给一个 PDF 路径，或者 --book 编号（二选一）', '例如 node qw.mjs open 书.pdf --page 3');
    let pdf;
    if (file) {
      pdf = resolve(file);
      if (!fs.existsSync(pdf)) throw new Stop(`找不到 ${pdf}`, '检查路径；相对路径是从你现在所在的目录算的');
      let head = ''; try { const fd = fs.openSync(pdf, 'r'), buf = Buffer.alloc(1024); fs.readSync(fd, buf, 0, 1024, 0); fs.closeSync(fd); head = buf.toString('latin1'); } catch { /* 目录之类 */ }
      if (!head.includes('%PDF')) throw new Stop(`${basename(pdf)} 不是 PDF`, '给一个 PDF 文件');
    } else {
      const b = pickBook(v.book, server);
      pdf = [b.pdf, join(b.dir, '原书.pdf')].find(p => p && fs.existsSync(p));
      if (!pdf) throw new Stop(`《${b.title}》的 PDF 不在原来的地方了`, '找到它现在的位置，用 open <文件.pdf> 打开，问答和标注都会接上');
    }
    const s = server.state === 'live' ? server : await launch(pdf);
    return open(s, { pdf, force: v.force }, page);
  },
  async goto(v, [n], server) {
    const page = pageNo(n ?? v.page);
    if (!page) throw usage('没说去第几页', '例如 node qw.mjs goto 3');
    if (server.state !== 'live') throw new Stop('圈问没开', `用 node qw.mjs open <文件.pdf> --page ${page} 打开并跳过去`);
    return open(server, {}, page);
  },
  async answer(v, _p, server) {
    const a = textOf(v), book = pickBook(v.book, server);
    let page = pageNo(v.page), q = v.question?.trim(), replyTo;
    if (v.to !== undefined) {
      const r = findRow(rowsOf(book).rows, v.to, book);
      if (r.type !== 'qa') throw usage(`${r.id} 是标注，不是问答`, '--to 要给一条问答的编号');
      [replyTo, page, q] = [r.id, page ?? r.page, q || r.q];
    }
    if (!page || !q) throw usage('缺页码或问题', '写 --page 3 --question "…"，或者用 --to <编号> 接着一条已有的问答');
    inBook(book, page);
    const item = aiItem({ page, q, a, quote: v.quote, replyTo });
    const r = await write(server, book, { items: [item] });
    return { out: { book: { id: book.id, title: book.title }, entry: rowOfItem(book.dir, item), shown: r.shown }, text: `加好了：${item.id}，《${book.title}》第 ${page} 页${r.shown ? '，窗口里已经看得到' : '，下次打开就看得到'}\n撤掉：node qw.mjs rm ${item.id}` };
  },
  async mark(v, _p, server) {
    const page = pageNo(v.page);
    if (!page) throw usage('没说标在第几页', '写 --page 3');
    if ([v.quote, v.box, v.point].filter(x => x !== undefined).length !== 1) throw usage('标在哪要写一个，也只能写一个', '--quote "书上的原文"，或 --box x,y,宽,高，或 --point x,y');
    const book = pickBook(v.book, server);
    inBook(book, page);
    const m = guard(() => aiMark({ page, note: v.note?.trim(), quote: v.quote?.trim(), box: v.box && numbers('box', v.box), point: v.point && numbers('point', v.point) }));
    const r = await write(server, book, { marks: [m] });
    const found = m.quote ? r.found ?? null : undefined;
    return {
      out: { book: { id: book.id, title: book.title }, entry: rowOfMark(m), shown: r.shown, ...(m.quote ? { found } : {}) },
      text: `标好了：${m.id}，《${book.title}》第 ${page} 页${r.shown ? '，窗口里已经看得到' : '，下次打开就看得到'}${m.quote && found === null ? '\n注意：窗口没在看这本书，没法核对这句原文在不在这一页' : ''}\n撤掉：node qw.mjs rm ${m.id}`,
    };
  },
  async rm(v, ids, server) {
    const book = pickBook(v.book, server);
    if (new Set(ids).size !== ids.length) throw usage('有重复的编号');
    await write(server, book, { remove: ids });
    return { out: { book: { id: book.id, title: book.title }, removed: ids }, text: `撤掉了 ${ids.length} 处` };
  },
};
function findRow(rows, id, book) {
  if (id === 'last') {
    const r = rows.filter(x => x.type === 'qa' && x.by === 'reader').sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '')).at(-1);
    if (!r) throw new Stop(`《${book.title}》里读者还没有问过`, '用 --book 换一本，或用 list 看看有什么');
    return r;
  }
  const hit = rows.filter(r => r.id === id), some = hit.length ? hit : rows.filter(r => id.length >= 6 && r.id.startsWith(id));
  if (some.length === 1) return some[0];
  throw new Stop(some.length ? `${id} 对得上好几条` : `《${book.title}》里没有编号是 ${id} 的内容`, '用 node qw.mjs list 看编号；别的书里的要加 --book');
}
function inBook(book, page) {
  if (book.total && page > book.total) throw new Stop(`《${book.title}》只有 ${book.total} 页，没有第 ${page} 页`, '改一下 --page；不是这本书的话加 --book');
}

let json = process.argv.includes('--json');
try {
  let got;
  try { got = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true }); }
  catch (e) {
    const name = /'(-[^' ]+)/.exec(e.message)?.[1];
    throw usage(e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? `没有 ${name} 这个选项` : `${name ?? '选项'} 后面缺内容；以 - 开头的内容要写成 ${name ?? '--选项'}="…"`);
  }
  const { values, positionals: [cmd = 'help', ...rest] } = got;
  if (values.help || cmd === 'help') console.log(json ? JSON.stringify({ ok: true, help: HELP }) : HELP);
  else {
    const spec = Object.hasOwn(COMMANDS, cmd) && COMMANDS[cmd];
    if (!spec) throw usage(`没有「${cmd}」这个命令，有的是：${Object.keys(COMMANDS).join('、')}`);
    const extra = Object.keys(values).filter(k => k !== 'json' && !spec[0].includes(k));
    if (extra.length) throw usage(`${cmd} 不认 --${extra.join('、--')}`, spec[0].length ? `它认的是 --${spec[0].join('、--')}` : `${cmd} 只认 --json`);
    if (rest.length < spec[1]) throw usage(`${cmd} 后面缺编号`);
    if (rest.length > spec[2]) throw usage(`${cmd} 后面多了「${rest.slice(spec[2]).join(' ')}」`, '带空格的内容要用引号括起来');
    const server = await findServer(data);
    if (server.state === 'stuck') throw new Stop(`圈问开着（进程 ${server.pid}），但没有回应`, '等几秒再试；一直这样就请读者关掉圈问重开。先不要直接改文件');
    const { out, text } = await run[cmd](values, rest, server);
    console.log(json ? JSON.stringify({ ok: true, ...out }, null, 2) : text);
  }
} catch (e) {
  if (!(e instanceof Stop)) e = new Stop(e.message, '这是没想到的错误；先用 node qw.mjs status 看看圈问的情况');
  if (json) console.log(JSON.stringify({ ok: false, error: e.message, next: e.next }, null, 2));
  else console.error(`没做成：${e.message}\n下一步：${e.next}`);
  process.exitCode = e.code;
}
