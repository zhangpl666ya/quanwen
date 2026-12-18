// 圈问的页面：左边是从书桌拆出来的 PDF 查看器（pdf-tool.ts），右边是问答。圈一下 → 问一句 → 马上开始答。
import './page.css';
import { marked } from 'marked';
import katex from 'marked-katex-extension';
import { activate } from './pdf-tool';
import strings from './strings.json';

marked.use(katex({ throwOnError: false, nonStandard: true }));
const $ = <T extends HTMLElement>(q: string) => document.querySelector(q) as T;
const key = new URLSearchParams(location.search).get('k') ?? '';
const call = (path: string, init: RequestInit = {}) => fetch(path, { ...init, headers: { 'x-key': key } });

interface Item { id: string; page: number; anchor: any; q: string; a: string }
interface Mark { id: string; page: number; inner: any }
const state = await (await call('/state')).json() as { title: string; place: unknown; items: Item[]; marks: Mark[]; off: string[] };
document.title = `${state.title} · 圈问`;
const items = state.items;
const tagOf = (i: Item) => String(items.indexOf(i) + 1);
// 自己的标注（蓝）和问过的圈（红）。off：圈擦掉了，问答还在
let marks = state.marks;
const off = new Set(state.off);
const anchors = () => [
  ...marks.map(m => ({ id: m.id, anchor: { kind: 'page', page: m.page, inner: m.inner }, by: 'owner' as const, audience: 'self' as const, version: 1 })),
  ...items.filter(i => i.anchor && !off.has(i.id)).map(i => ({ id: i.id, anchor: i.anchor, by: 'owner' as const, audience: 'ling' as const, version: 1, tag: tagOf(i), note: i.q })),
];
interface Change { add?: Mark[]; remove?: string[]; hide?: string[]; show?: string[] }
const undos: Change[] = [];
/** 改记号都走这里：先改眼前的，再存盘；undo 里放反过来的那一步 */
function change(c: Change, remember = true) {
  if (remember) undos.push({ add: marks.filter(m => c.remove?.includes(m.id)), remove: c.add?.map(m => m.id), hide: c.show, show: c.hide });
  marks = [...marks.filter(m => !c.remove?.includes(m.id)), ...(c.add ?? [])];
  c.hide?.forEach(id => off.add(id)); c.show?.forEach(id => off.delete(id));
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-ring]')) label(b);
  void call('/marks', { method: 'POST', body: JSON.stringify(c), keepalive: true })
    .then(r => { if (!r.ok) throw new Error(String(r.status)); })
    .catch(() => { warn.hidden = false; });
  return anchors();
}
const warn = $('#warn');
const label = (b: HTMLButtonElement) => { b.textContent = off.has(b.dataset.ring!) ? '放回圈' : '擦掉圈'; };
addEventListener('keydown', e => {
  if (!e.ctrlKey || e.shiftKey || e.key.toLowerCase() !== 'z' || (e.target as HTMLElement).tagName === 'TEXTAREA') return;
  const c = undos.pop();
  if (c) { e.preventDefault(); void tool.update({ anchors: change(c, false) }); }
});

// ── 圈完浮出来的小框 ──
const ask = $<HTMLFormElement>('#ask'), askText = ask.querySelector('textarea')!;
let mouse = { x: 0, y: 0 };
let settle: ((v: null) => void) | null = null;
let early: { anchor: any; crop: Promise<string | null> } | null = null;
let asking: { anchor: any; page: number } | null = null;
addEventListener('pointerup', e => { mouse = { x: e.clientX, y: e.clientY }; }, true);
function close() { ask.hidden = true; asking = null; settle?.(null); settle = null; }
function popup(anchor: any, page: number) {
  close();
  asking = { anchor, page };
  askText.value = ''; ask.hidden = false;
  ask.style.left = `${Math.min(mouse.x + 8, innerWidth - 332)}px`;
  ask.style.top = `${Math.min(mouse.y + 8, innerHeight - ask.offsetHeight - 12)}px`;
  askText.focus();
  early = anchor.kind === 'page' && !busy ? { anchor, crop: lookFirst(page, anchor) } : null;
  return new Promise<null>(r => { settle = r; });
}
$('#cancel').onclick = close;
ask.onkeydown = e => { if (e.key === 'Escape') close(); };
ask.onsubmit = e => { e.preventDefault(); const at = asking; const q = askText.value.trim() || '讲讲这里'; close(); if (at) void send(q, at.page, at.anchor); };

// ── PDF ──
const tool = activate({
  t: (k, vars) => ((strings as Record<string, string>)[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => String(vars?.[n] ?? '')),
  point: a => popup(a, Number(a.page)),
  mine: (page, inner) => change({ add: [{ id: crypto.randomUUID(), page, inner }] }),
  erase: ids => change({ remove: ids.filter(id => marks.some(m => m.id === id)), hide: ids.filter(id => items.some(i => i.id === id)) }),
  store: { get: async () => state.place, put: (_k, place) => call('/place', { method: 'POST', body: JSON.stringify(place), keepalive: true }) },
});
const view = { content: null, readOnly: true, peek: null, anchors: anchors(), ling: 'idle' as const, error: null, overflow: null };
tool.mount($('#pdf'), view);
$('[data-mode="ask"]').click();
const book = await call('/book');
if (book.ok) void tool.update({ content: new Uint8Array(await book.arrayBuffer()) });
else void tool.update({ error: { summary: await book.text() } });
const pageNow = () => Number($('.pdf-pageno').textContent?.match(/\d+/)?.[0] ?? 1);

// 有文字层的 PDF：选中文字也能问
$('#pdf').addEventListener('mouseup', () => {
  const s = getSelection(), quote = s?.toString().trim();
  const page = (s?.anchorNode?.parentElement?.closest('.pdf-page') as HTMLElement | null)?.dataset.page;
  if (quote && page && !$('.pdf-tool').classList.contains('is-draw')) void popup({ kind: 'text', quote: quote.slice(0, 1000) }, Number(page));
});

// ── 问答 ──
const list = $('#list');
function show(i: Item) {
  const el = document.createElement('article'), h = document.createElement('h2'), tag = document.createElement('span'), body = document.createElement('div');
  const meta = document.createElement('div');
  tag.textContent = tagOf(i);
  meta.className = 'meta'; meta.append(tag, `第 ${i.page} 页`);
  if (i.anchor) { const b = document.createElement('button'); b.dataset.ring = i.id; label(b); b.onclick = () => void tool.update({ anchors: change(off.has(i.id) ? { show: [i.id] } : { hide: [i.id] }) }); meta.append(b); }
  h.append(i.q); h.title = '回到那一处';
  h.onclick = () => tool.anchors.reveal({ id: i.id, anchor: i.anchor ?? { kind: 'page', page: i.page }, by: 'owner', audience: 'ling', version: 1 });
  body.className = 'answer';
  el.append(meta, h, body); list.append(el);
  if (i.a) body.innerHTML = marked.parse(i.a) as string;
  return body;
}
items.forEach(show);
list.lastElementChild?.scrollIntoView();

const b64 = (u: Uint8Array) => new Promise<string>(r => { const f = new FileReader(); f.onload = () => r(String(f.result).split(',')[1]); f.readAsDataURL(new Blob([u as BlobPart])); });
/** 这一场对话里它已经看过的整页：不重复发 */
const seen = new Set<number>();
let busy = false;
interface Pic { label: string; data: string }
async function pictures(page: number, anchor: any) {
  const images: Pic[] = [];
  // 上一页也带上：推导常常从上一页开始
  for (const n of [page - 1, page]) if (n > 0 && !seen.has(n)) {
    const img = await tool.anchors.look({ kind: 'page', page: n }, { whole: true });
    if (img) { images.push({ label: `第 ${n} 页整页`, data: await b64(img) }); seen.add(n); }
  }
  const c = anchor?.kind === 'page' ? await tool.anchors.look(anchor) : null;
  const crop = c ? await b64(c) : null;
  if (crop) images.push({ label: '读者圈的地方（红色笔迹是读者画的）', data: crop });
  return { images, crop };
}
/** 圈完就先把图送过去，读者打字的时候它在看；问的时候只剩一句话要送 */
async function lookFirst(page: number, anchor: any) {
  const { images, crop } = await pictures(page, anchor);
  const r = await call('/look', { method: 'POST', body: JSON.stringify({ images }) });
  if (r.ok) return crop;
  seen.clear();  // 没送到：问的时候再带上
  return null;
}
async function send(q: string, page: number, anchor: any) {
  if (busy) { await call('/stop', { method: 'POST' }); while (busy) await new Promise(r => setTimeout(r, 30)); }
  busy = true;
  const item: Item = { id: crypto.randomUUID(), page, anchor, q, a: '' };
  items.push(item);
  void tool.update({ anchors: anchors() });
  const body = show(item);
  body.innerHTML = '<p class="wait">在看这一页…</p>';
  body.parentElement!.scrollIntoView();  // 问题停在最上面，答案往下长
  try {
    let sent: string | null = null;
    if (anchor && early?.anchor === anchor) sent = await early!.crop;
    const { images, crop } = sent ? { images: [], crop: sent } : await pictures(page, anchor);
    const where = anchor ? await tool.anchors.describe(anchor) : `正在看第 ${page} 页`;
    const res = await call('/ask', { method: 'POST', body: JSON.stringify({ item: { ...item, a: undefined }, where, images, crop }) });
    let buf = '', raf = 0;
    const paint = () => { raf = 0; body.innerHTML = marked.parse(item.a) as string; };
    const rd = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      buf += value;
      const lines = buf.split('\n'); buf = lines.pop()!;
      for (const l of lines) {
        const m = JSON.parse(l);
        if (m.text) { item.a += m.text; raf ||= requestAnimationFrame(paint); }
        if (m.fresh) seen.clear();
        if (m.error) { cancelAnimationFrame(raf); raf = 0; if (item.a) paint(); else body.replaceChildren(); const p = document.createElement('p'); p.className = 'bad'; p.textContent = m.error; body.append(p); }
      }
    }
  } catch (e) { seen.clear(); const p = document.createElement('p'); p.className = 'bad'; p.textContent = `没问成：${(e as Error).message}`; body.append(p); }
  finally { busy = false; }
}
const more = $<HTMLFormElement>('#more'), moreText = more.querySelector('textarea')!;
more.onsubmit = e => { e.preventDefault(); const q = moreText.value.trim(); if (!q) return; moreText.value = ''; void send(q, pageNow(), null); };
for (const [form, box] of [[ask, askText], [more, moreText]] as const)
  box.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } };

// 窗口关了，后台跟着退
new EventSource(`/alive?k=${key}`);
