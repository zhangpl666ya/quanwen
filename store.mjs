// “数据”目录的读和写都在这里。规矩：读不懂的先备份再说，写之前先看磁盘上有没有别人加的。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, extname, join } from 'node:path';

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** 写到旁边再换过去，断电也只会是旧的或新的。Windows 上杀毒、同步软件会短暂占住文件，多试几次 */
export function writeTextAtomic(p, text) {
  const tmp = `${p}.新`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  for (let i = 0; ; i++) {
    try { return fs.renameSync(tmp, p); }
    catch (e) { if (i >= 6 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; pause(20 << i); }
  }
}
export const writeJsonAtomic = (p, obj) => writeTextAtomic(p, JSON.stringify(obj, null, 2));
/** 丢了也不要紧的小文件（看到哪、设置）才用它：读不出来就用 or */
export const readJson = (p, or) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return or; }
};

/** 只有“没有这个文件”才算空；占用、没权限要报出来，不能当成空的再盖掉 */
function readBytes(p) {
  try { return fs.readFileSync(p); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`${basename(p)} 读不出来（${e.code ?? e.message}），为了不盖掉它，先不打开这本书。请关掉占用它的程序再试。`);
  }
}
const decode = buf => {
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), clean: true }; }
  catch { return { text: new TextDecoder('utf-8').decode(buf), clean: false }; }
};

/** 原样留一份。同样内容只留一份；备份不成就抛错，后面的覆盖也就不会发生 */
function backup(p, buf) {
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 8);
  const ext = extname(p);
  const name = `${basename(p, ext)}-损坏备份-${hash}${ext}`;
  const to = join(p, '..', name);
  if (!fs.existsSync(to) || !fs.readFileSync(to).equals(buf)) fs.writeFileSync(to, buf);
  return name;
}

const isObj = x => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const isId = x => typeof x === 'string' && x.length > 0;
/** 圈的图放在哪；编号来自文件，不许它指到别的目录去 */
export const cropPath = (dir, id) => (/^[\w-]{1,80}$/.test(id) ? join(dir, `${id}.webp`) : null);
export const hasCrop = (dir, id) => { const p = cropPath(dir, id); return Boolean(p && fs.existsSync(p)); };
const isItem = i => isObj(i) && isId(i.id) && Number.isFinite(i.page) && typeof i.q === 'string' && typeof i.a === 'string';
const isMark = m => isObj(m) && isId(m.id) && Number.isFinite(m.page);

export function loadItems(log) {
  const buf = readBytes(log);
  if (!buf) return { items: [], raw: null, notice: null };
  const { text, clean } = decode(buf);
  const items = [], seen = new Map();
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let item; try { item = JSON.parse(line); } catch { bad++; continue; }
    if (!isItem(item)) { bad++; continue; }
    // 同一个编号出现两次：一样的算一条，不一样的都留着，后面的换个编号
    if (seen.has(item.id)) {
      if (seen.get(item.id).has(line.trim())) continue;
      seen.get(item.id).add(line.trim());
      item.id = `${item.id}-${seen.get(item.id).size}`;
    } else seen.set(item.id, new Set([line.trim()]));
    items.push(item);
  }
  let notice = null;
  if (bad || !clean) {
    const name = backup(log, buf);
    notice = `记录.jsonl 里${bad ? `有 ${bad} 行` : '有些字'}读不出来，其余 ${items.length} 条问答都在。原文件已备份为「${name}」，在笔记目录里。`;
  }
  return { items, raw: text, notice };
}

export function loadMarks(file) {
  const buf = readBytes(file);
  if (!buf) return { drawn: { marks: [], off: [] }, raw: null, notice: null };
  const { text, clean } = decode(buf);
  let got = null;
  try { got = JSON.parse(text); } catch { /* 下面一起说 */ }
  const ok = isObj(got);
  const list = ok && Array.isArray(got.marks) ? got.marks : [];
  const drawn = { ...(ok ? got : {}), marks: list.filter(isMark), off: ok && Array.isArray(got.off) ? got.off.filter(isId) : [] };
  const whole = ok && clean && (got.marks === undefined || Array.isArray(got.marks)) && (got.off === undefined || Array.isArray(got.off))
    && drawn.marks.length === list.length;
  let notice = null;
  if (!whole) {
    const name = backup(file, buf);
    notice = `标注.json 坏了，读出来 ${drawn.marks.length} 处标注。原文件已备份为「${name}」，在笔记目录里，问答不受影响。`;
  }
  return { drawn, raw: text, notice };
}

const tell = (b, text) => { if (text && !b.notices.includes(text)) b.notices.push(text); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** 一本书在磁盘上的位置和现在的内容 */
export function openStore(dir, title) {
  const log = join(dir, '记录.jsonl'), marksFile = join(dir, '标注.json');
  const got = loadItems(log), drew = loadMarks(marksFile);
  const b = {
    dir, title, log, marksFile, placeFile: join(dir, '看到哪.json'),
    items: got.items, drawn: drew.drawn, notices: [], rawLog: got.raw, rawMarks: drew.raw,
  };
  tell(b, got.notice); tell(b, drew.notice);
  return b;
}

const readRaw = p => { const buf = readBytes(p); return buf && decode(buf).text; };

/** 别的程序在这期间写过：它加的收进来，它改的用它的；它少了的不跟着删（宁可多留，不可弄丢） */
export function syncItems(b) {
  const raw = readRaw(b.log);
  if (raw === b.rawLog || raw === null) return false;
  const got = loadItems(b.log);
  const disk = new Map(got.items.map(i => [i.id, i]));
  const next = b.items.map(i => disk.get(i.id) ?? i);
  const have = new Set(b.items.map(i => i.id));
  for (const i of got.items) if (!have.has(i.id)) next.push(i);
  const changed = !same(next, b.items);
  b.items = next;
  b.rawLog = got.raw;
  tell(b, got.notice);
  return changed;
}
export function syncMarks(b) {
  const raw = readRaw(b.marksFile);
  if (raw === b.rawMarks || raw === null) return false;
  const got = loadMarks(b.marksFile);
  const old = b.drawn;
  const disk = new Map(got.drawn.marks.map(m => [m.id, m]));
  const have = new Set(old.marks.map(m => m.id));
  b.drawn = {
    ...old, ...got.drawn,
    marks: [...old.marks.map(m => disk.get(m.id) ?? m), ...got.drawn.marks.filter(m => !have.has(m.id))],
    off: got.notice ? [...new Set([...old.off, ...got.drawn.off])] : got.drawn.off,
  };
  b.rawMarks = got.raw;
  tell(b, got.notice);
  return !same(old, b.drawn);
}

function saveItems(b) {
  const text = b.items.map(i => JSON.stringify(i) + '\n').join('');
  writeTextAtomic(b.log, text);
  b.rawLog = text;
  try { rebuildMarkdown(b); } catch (e) { console.error('问答.md 没更新', e); } // 随时能重新生成
}
function saveMarks(b) {
  const text = JSON.stringify(b.drawn, null, 2);
  writeTextAtomic(b.marksFile, text);
  b.rawMarks = text;
}

/** 加一条或换掉同编号的那条 */
export function putItem(b, item) {
  syncItems(b);
  const at = b.items.findIndex(i => i.id === item.id);
  if (at >= 0) b.items[at] = item; else b.items.push(item);
  saveItems(b);
}

export function removeItem(b, id) {
  syncItems(b);
  const at = b.items.findIndex(i => i.id === id);
  if (at < 0) return false;
  const [gone] = b.items.splice(at, 1);
  try { saveItems(b); } catch (e) { b.items.splice(at, 0, gone); throw e; }
  if (b.drawn.off.includes(id)) changeMarks(b, { show: [id] });
  try { const crop = cropPath(b.dir, id); if (crop) fs.rmSync(crop, { force: true }); } catch { /* 图留着不碍事 */ }
  return true;
}

/** 同一个改动送两次结果一样：没收到回信可以放心再送 */
export function changeMarks(b, { add = [], remove = [], hide = [], show = [] }) {
  if (!add.every(isMark)) throw Object.assign(new Error('标注缺编号或页码'), { status: 400 });
  syncMarks(b);
  const old = b.drawn, drop = new Set([...remove, ...add.map(m => m.id)]);
  b.drawn = {
    ...old,
    marks: [...old.marks.filter(m => !drop.has(m.id)), ...add],
    off: [...new Set([...old.off, ...hide])].filter(id => !show.includes(id)),
  };
  try { saveMarks(b); } catch (e) { b.drawn = old; throw e; }
}

export function rebuildMarkdown(b) {
  const parts = [`# ${b.title}\n`];
  for (const item of b.items) {
    parts.push(`## 第 ${item.page} 页：${item.q}${item.partial ? '（没答完）' : ''}\n`);
    if (hasCrop(b.dir, item.id)) parts.push(`![圈的地方](${item.id}.webp)\n`);
    else if (item.anchor?.kind === 'text' && item.anchor.quote) parts.push(`> ${String(item.anchor.quote).replace(/\n/g, '\n> ')}\n`);
    parts.push(`${item.a}\n`);
  }
  writeTextAtomic(join(b.dir, '问答.md'), parts.join('\n'));
}
