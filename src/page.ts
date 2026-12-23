// 圈问页面：左侧 PDF 书桌（pdf-tool.ts）+ 目录/标记抽屉，右侧问答流、切书与设置。
import './page.css';
import { marked } from 'marked';
import katex from 'marked-katex-extension';
import { activate, type OutlineNode, type PdfMode } from './pdf-tool';
import strings from './strings.json';
import { streamInto } from './stream';

marked.use(katex({ throwOnError: false, nonStandard: true }));

const $ = <T extends HTMLElement>(q: string) => document.querySelector(q) as T;
const key = new URLSearchParams(location.search).get('k') ?? '';
/** 左栏的“正在打开…”和“没打开，为什么”。点了立刻就有，不等服务回话 */
function showPane(text: string, ...actions: [label: string, run: () => void][]) {
  const p = document.createElement('p');
  p.textContent = text;
  const row = document.createElement('div');
  row.className = 'ask-actions';
  for (const [i, [label, run]] of actions.entries()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = i ? 'ghost-btn' : 'primary-btn';
    btn.textContent = label;
    btn.onclick = run;
    row.append(btn);
  }
  paneNote.replaceChildren(p, row);
  paneNote.classList.toggle('is-error', actions.length > 0);
  paneNote.hidden = false;
}
const hidePane = () => { paneNote.hidden = true; };
const whyNot = (e: unknown) => (e instanceof TypeError ? '连不上圈问的服务' : (e as Error).message);
async function bootState(): Promise<AppState> {
  try {
    const r = await call('/state');
    if (!r.ok) throw new Error(r.status === 403 ? '钥匙不对，请从“打开圈问”重新打开' : (await r.text()) || String(r.status));
    return await r.json();
  } catch (e) {
    showPane(`圈问没打开：${whyNot(e)}`, ['重试', () => location.reload()]);
    return new Promise(() => {}); // 停在这里，等人点重试
  }
}

/** 这个窗口的编号：自己改的不用再推回来 */
const client = crypto.randomUUID();
const call = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set('x-client', client);
  headers.set('x-key', key);
  return fetch(path, { ...init, headers });
};

interface Item {
  id: string;
  page: number;
  anchor: any;
  q: string;
  a: string;
  at?: string;
  hasCrop?: boolean;
  cropUrl?: string;
  /** 没答完（停下了、出错了）；磁盘上也这么记 */
  partial?: boolean;
  /** AI 从命令行加的 */
  by?: 'ai';
  replyTo?: string;
  /** 还没写进磁盘，只在这个窗口里有 */
  local?: boolean;
}
interface Mark { id: string; page: number; inner?: any; at?: string; by?: 'ai'; quote?: string; note?: string }
interface RecentBook { id: string; title: string; pdf: string; exists: boolean; page: number; count: number; openedAt: string }
interface Settings { model: string; effort: string; theme: 'light' | 'warm' | 'dark'; pdfInvert: boolean }
interface AppState {
  bookId: string | null;
  rev: number;
  title: string;
  pdfPath: string;
  place: unknown;
  items: Item[];
  marks: Mark[];
  off: string[];
  notices: string[];
  recent: RecentBook[];
  settings: Settings;
  claudeAvailable: boolean;
  canPickFile: boolean;
}
interface Change { add?: Mark[]; remove?: string[]; hide?: string[]; show?: string[] }

// ── 全局状态 ──
const paneNote = $('#pane-note');
let app: AppState = await bootState();
let items: Item[] = [];
let marks: Mark[] = [];
const off = new Set<string>();
/** 一步撤销：标注的改动（同一划 gesture 的并成一步），或者删掉、放回一条问答 */
type Step = { change: Change; gesture?: number } | { restore: Item } | { remove: Item };
const undos: Step[] = [];
const redos: Step[] = [];
const seen = new Set<number>();
let outline: OutlineNode[] = [];
let currentPage = 1;
let totalPages = 0;
let filterMode: 'all' | 'page' = 'all';
let searchQuery = '';
let busy = false;
/** 自己每改一次加一：正在取的 /notes 要是比它旧就重取 */
let localRev = 0;
/** 点过“知道了”的提醒，不再冒出来 */
const dismissed = new Set<string>();
/** 正在答的那一条；stopped：按了停止、删了它 */
let answering: { id: string; stopped: boolean } | null = null;

// ── DOM 引用 ──
const appShell = $<HTMLDivElement>('.app-shell');
const bookTitleEl = $('#book-title');
const bookBtn = $<HTMLButtonElement>('#book-btn');
const bookPop = $('#book-pop');
const recentList = $('#recent-list');
const openPdfBtn = $<HTMLButtonElement>('#open-pdf-btn');
const settingsBtn = $<HTMLButtonElement>('#settings-btn');
const settingsPop = $('#settings-pop');
const invertToggle = $<HTMLInputElement>('#pdf-invert-toggle');
const searchBtn = $<HTMLButtonElement>('#search-btn');
const filterBar = $('#filter-bar');
const searchInput = $<HTMLInputElement>('#search-input');
const filterAllBtn = $<HTMLButtonElement>('#filter-all');
const filterPageBtn = $<HTMLButtonElement>('#filter-page');
const warnBar = $('#warn');
const qaScroll = $('#qa-scroll');
const listEl = $('#list');
const noMatchEl = $('#no-match');
const noMatchText = $('#no-match-text');
const toBottomBtn = $<HTMLButtonElement>('#to-bottom');
const noBookEl = $('#no-book');
const welcomeRecentEl = $('#welcome-recent');
const fileInput = $<HTMLInputElement>('#file-input');
const dropOverlay = $('#drop-overlay');
const tocDrawer = $('#toc-drawer');
const tocOutlineEl = $('#toc-outline');
const tocMarksEl = $('#toc-marks');
const moreForm = $<HTMLFormElement>('#more');
const moreText = $<HTMLTextAreaElement>('#more-text');
const morePageEl = $('#more-page');
const sendBtn = $<HTMLButtonElement>('#send-btn');
const stopBtn = $<HTMLButtonElement>('#stop-btn');
const askForm = $<HTMLFormElement>('#ask');
const askCtxEl = $('#ask-ctx');
const askLookEl = $('#ask-look');
const askQuoteEl = $('#ask-quote');
const askHint = $('.ask-hint');
const askText = $<HTMLTextAreaElement>('#ask-text');
const lightbox = $('#lightbox');
const lightboxImg = $<HTMLImageElement>('#lightbox-img');
const toastRoot = $('#toast-root');

// ── 工具函数 ──
let toastHideTimer: ReturnType<typeof setTimeout> | null = null;
let toastRemoveTimer: ReturnType<typeof setTimeout> | null = null;

function toast(msg: string, ...actions: [label: string, run: () => void][]) {
  if (toastHideTimer !== null) clearTimeout(toastHideTimer);
  if (toastRemoveTimer !== null) clearTimeout(toastRemoveTimer);
  toastHideTimer = null;
  toastRemoveTimer = null;

  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastRoot.replaceChildren(el);

  for (const [label, run] of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.onclick = () => { el.remove(); run(); };
    el.append(btn);
  }

  toastHideTimer = setTimeout(() => {
    toastHideTimer = null;
    el.classList.add('is-leaving');
    toastRemoveTimer = setTimeout(() => {
      toastRemoveTimer = null;
      el.remove();
    }, 200);
  }, actions.length ? 12000 : 2000);
}

function autoGrow(ta: HTMLTextAreaElement, max = 148) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
}

function formatTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

/** 顶上的提醒：一件事一行（key 相同就换掉），互不顶掉 */
function showWarn(key: string, text: string, ...actions: [label: string, run: () => void][]) {
  const row = document.createElement('div');
  row.className = 'warn-row';
  row.dataset.key = key;
  const span = document.createElement('span');
  span.textContent = text;
  row.append(span);
  for (const [label, run] of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'op-btn';
    btn.textContent = label;
    btn.onclick = run;
    row.append(btn);
  }
  const old = warnRow(key);
  if (old) old.replaceWith(row); else warnBar.append(row);
  warnBar.hidden = false;
}
const warnRow = (key: string) => warnBar.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
function clearWarn(key?: string) {
  if (key) warnRow(key)?.remove(); else warnBar.replaceChildren();
  warnBar.hidden = !warnBar.childElementCount;
}

function applyTheme(s: Settings) {
  document.documentElement.dataset.theme = s.theme || 'light';
  const shouldInvert = Boolean(s.pdfInvert);
  document.documentElement.dataset.pdfInvert = shouldInvert ? '1' : '0';
  invertToggle.checked = shouldInvert;
  for (const grp of settingsPop.querySelectorAll<HTMLElement>('[data-setting]')) {
    const k = grp.dataset.setting as keyof Settings;
    for (const btn of grp.querySelectorAll<HTMLButtonElement>('button[data-val]')) {
      btn.classList.toggle('is-on', String(s[k]) === btn.dataset.val);
    }
  }
}

async function updateSettings(patch: Partial<Settings>, done?: string) {
  const old = app.settings;
  applyTheme({ ...old, ...patch });
  try {
    const r = await call('/settings', { method: 'POST', body: JSON.stringify(patch) });
    if (!r.ok) throw new Error((await r.text()) || String(r.status));
    takeSettings((await r.json()).settings);
    clearWarn('settings');
    if (done) toast(done);
  } catch (e) {
    applyTheme(old);
    settingsPop.hidden = true; // 不挡住下面的提醒
    settingsBtn.setAttribute('aria-expanded', 'false');
    showWarn('settings', `设置没存上（${whyNot(e)}），还是原来的。`, ['重试', () => void updateSettings(patch, done)], ['算了', () => clearWarn('settings')]);
  }
}
function takeSettings(now: Settings) {
  if (now.model !== app.settings.model || now.effort !== app.settings.effort) seen.clear(); // 换了就是新的对话，图要重新带
  app.settings = now;
  applyTheme(now);
}

// ── 可拖动分隔线 ──
const savedW = Number(localStorage.getItem('qw:panel-w'));
if (savedW >= 320 && savedW <= 760) appShell.style.setProperty('--panel-w', `${savedW}px`);
const splitter = $('#splitter');
splitter.addEventListener('pointerdown', e => {
  if (innerWidth <= 860) return;
  e.preventDefault();
  splitter.setPointerCapture(e.pointerId);
  splitter.classList.add('is-dragging');
  document.body.classList.add('is-resizing');
  const onMove = (ev: PointerEvent) => {
    const w = Math.round(Math.min(Math.max(320, innerWidth - ev.clientX), Math.min(760, innerWidth - 360)));
    appShell.style.setProperty('--panel-w', `${w}px`);
    localStorage.setItem('qw:panel-w', String(w));
  };
  const onUp = () => {
    splitter.classList.remove('is-dragging');
    document.body.classList.remove('is-resizing');
    splitter.removeEventListener('pointermove', onMove);
    splitter.removeEventListener('pointerup', onUp);
    splitter.removeEventListener('pointercancel', onUp);
  };
  splitter.addEventListener('pointermove', onMove);
  splitter.addEventListener('pointerup', onUp);
  splitter.addEventListener('pointercancel', onUp);
});
splitter.addEventListener('dblclick', () => {
  appShell.style.removeProperty('--panel-w');
  localStorage.removeItem('qw:panel-w');
});

// ── 锚点与撤销/重做 ──
const tagOf = (i: Item) => String(items.indexOf(i) + 1);
/** 选字问的、AI 引原文标的，都带上页码：只在那一页找，不翻整本 */
const itemAnchor = (i: Item) => (i.anchor?.kind === 'text' ? { ...i.anchor, page: i.page } : i.anchor);
const markAnchor = (m: Mark) => (m.quote && !m.inner ? { kind: 'text', quote: m.quote, page: m.page } : { kind: 'page', page: m.page, inner: m.inner });
const markRef = (m: Mark) => (m.by === 'ai'
  ? { id: m.id, anchor: markAnchor(m), by: 'ling' as const, audience: 'ling' as const, version: 1, tag: 'AI', note: m.note }
  : { id: m.id, anchor: markAnchor(m), by: 'owner' as const, audience: 'self' as const, version: 1 });
const anchors = () => [
  ...marks.map(markRef),
  ...items.map((i, n) => [i, String(n + 1)] as const).filter(([i]) => i.anchor && !off.has(i.id)).map(([i, tag]) => ({ id: i.id, anchor: itemAnchor(i), by: i.by === 'ai' ? 'ling' as const : 'owner' as const, audience: 'ling' as const, version: 1, tag, note: i.q })),
];

function inverseOf(c: Change): Change {
  return {
    add: marks.filter(m => c.remove?.includes(m.id)),
    remove: c.add?.map(m => m.id),
    hide: c.show,
    show: c.hide,
  };
}

function syncRingButtons() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-ring]')) {
    const isOff = off.has(b.dataset.ring!);
    b.textContent = isOff ? '放回圈' : '擦掉圈';
    const card = b.closest('article.qa-item');
    card?.querySelector('.meta-tag')?.classList.toggle('is-off', isOff);
  }
}

function applyChange(c: Change) {
  const drop = new Set([...(c.remove ?? []), ...(c.add ?? []).map(m => m.id)]);
  marks = [...marks.filter(m => !drop.has(m.id)), ...(c.add ?? [])];
  c.hide?.forEach(id => off.add(id));
  c.show?.forEach(id => off.delete(id));
}

function change(c: Change, mode: 'new' | 'undo' | 'redo' = 'new', gesture?: number) {
  const step = { change: inverseOf(c), gesture };
  if (mode === 'new') {
    const last = undos.at(-1);
    if (gesture !== undefined && last && 'change' in last && last.gesture === gesture) {
      last.change = { add: [...(step.change.add ?? []), ...(last.change.add ?? [])], show: [...(step.change.show ?? []), ...(last.change.show ?? [])] };
    } else undos.push(step);
    redos.length = 0;
  } else (mode === 'undo' ? redos : undos).push(step);

  localRev++;
  applyChange(c);
  syncRingButtons();
  syncUndo();
  renderMarksTab();

  unsaved.push({ ...c, bookId: app.bookId });
  void saveMarks();
  return anchors();
}

// 标注一笔一笔按顺序送；没送成的留在队里，点“重试”或下次再画时一起补上
const unsaved: (Change & { bookId: string | null })[] = [];
let savingMarks: Promise<boolean> | null = null;
function saveMarks(): Promise<boolean> {
  return savingMarks ??= (async () => {
    try {
      while (unsaved.length) {
        const body = JSON.stringify(unsaved[0]);
        // keepalive 的请求体不能超过 64 KB，长笔迹会直接被浏览器拒掉
        const r = await call('/marks', { method: 'POST', body, keepalive: body.length < 20000 });
        if (!r.ok) throw Object.assign(new Error((await r.text()) || String(r.status)), { refused: r.status < 500 });
        unsaved.shift();
        localRev++;
      }
      clearWarn('marks');
      return true;
    } catch (e) {
      const why = e instanceof TypeError ? '连不上圈问的服务' : (e as Error).message;
      showWarn('marks', `有 ${unsaved.length} 处标注改动还没存上（${why}）。先别关窗口。`, ['重试', () => void saveMarks()],
        ...((e as { refused?: boolean }).refused ? [['放弃', () => { unsaved.length = 0; clearWarn('marks'); }] as [string, () => void]] : []));
      return false;
    } finally { savingMarks = null; }
  })();
}
addEventListener('beforeunload', e => { if (unsaved.length) e.preventDefault(); });

const syncUndo = () => tool.setUndoState(undos.length > 0, redos.length > 0);
let stepping = false;
async function step(from: Step[], back: Step[], mode: 'undo' | 'redo') {
  if (stepping) return;
  const s = from.pop();
  if (!s) return;
  const say = mode === 'undo' ? '已撤销' : '已重做';
  if ('change' in s) {
    void tool.update({ anchors: change(s.change, mode) });
    toast(say);
    return;
  }
  stepping = true;
  try {
    const item = 'restore' in s ? s.restore : s.remove;
    const ok = 'restore' in s ? await restoreItem(item) : await dropItem(item);
    if (ok) { back.push('restore' in s ? { remove: item } : { restore: item }); toast(say); } else from.push(s);
  } finally { stepping = false; syncUndo(); }
}
const doUndo = () => void step(undos, redos, 'undo');
const doRedo = () => void step(redos, undos, 'redo');

// ── 圈完浮出小框 ──
let mouse = { x: innerWidth * 0.4, y: innerHeight * 0.4 };
let settle: ((v: null) => void) | null = null;
let early: { id: string; anchor: any; crop: Promise<string | null> } | null = null;
let asking: { anchor: any; page: number; lookId: string } | null = null;
let justOpenedAsk = 0;

addEventListener('pointerup', e => { mouse = { x: e.clientX, y: e.clientY }; }, true);

// 打了一半的问题按书留着：点到外面、按 Esc、换书、刷新都还在；问出去或点“取消”才清掉
const draftKey = (which: 'ask' | 'more') => `qw:draft:${which}:${app.bookId}`;
const loadDraft = (which: 'ask' | 'more') => sessionStorage.getItem(draftKey(which)) ?? '';
function saveDraft(which: 'ask' | 'more', text: string) {
  if (text.trim()) sessionStorage.setItem(draftKey(which), text); else sessionStorage.removeItem(draftKey(which));
}

function closeAsk(cancelLookReq = true) {
  if (askForm.hidden) return;
  if (cancelLookReq && asking?.lookId) {
    void call('/cancel-look', { method: 'POST', body: JSON.stringify({ id: asking.lookId }) }).catch(() => {});
  }
  askForm.hidden = true;
  asking = null;
  settle?.(null);
  settle = null;
}

function positionAsk() {
  const pad = 14;
  const w = askForm.offsetWidth || 356;
  const h = askForm.offsetHeight || 190;
  let left = mouse.x + 12;
  let top = mouse.y + 12;
  if (left + w + pad > innerWidth) left = Math.max(pad, mouse.x - w - 12);
  if (top + h + pad > innerHeight) top = Math.max(pad, mouse.y - h - 14);
  left = Math.max(pad, Math.min(left, innerWidth - w - pad));
  top = Math.max(pad, Math.min(top, innerHeight - h - pad));
  askForm.style.left = `${left}px`;
  askForm.style.top = `${top}px`;
}

function popup(anchor: any, page: number) {
  closeAsk(true);
  const lookId = crypto.randomUUID();
  asking = { anchor, page, lookId };
  justOpenedAsk = Date.now();
  askText.value = loadDraft('ask');
  askHint.textContent = askText.value ? '上次没问完的还在 · Enter 问' : 'Enter 问 · Esc 收起';

  const isText = anchor.kind === 'text';
  askCtxEl.textContent = `第 ${page} 页 · ${isText ? '选中文字' : '圈选区域'}`;
  if (isText && anchor.quote) {
    askQuoteEl.textContent = String(anchor.quote);
    askQuoteEl.hidden = false;
  } else {
    askQuoteEl.hidden = true;
  }

  askLookEl.hidden = true;
  askLookEl.classList.remove('is-ready');
  askForm.hidden = false;
  autoGrow(askText, 120);
  positionAsk();
  askText.focus();

  if (anchor.kind === 'page' && !busy && app.claudeAvailable) {
    askLookEl.textContent = '看图中…';
    askLookEl.hidden = false;
    const cropPromise = lookFirst(lookId, page, anchor).then(c => {
      if (asking?.lookId === lookId) {
        askLookEl.textContent = c ? '已看图' : '';
        askLookEl.classList.toggle('is-ready', Boolean(c));
        askLookEl.hidden = !c;
      }
      return c;
    });
    early = { id: lookId, anchor, crop: cropPromise };
  } else {
    early = null;
  }
  return new Promise<null>(r => { settle = r; });
}

$('#cancel').onclick = () => { saveDraft('ask', ''); closeAsk(true); };
function submitAsk(q: string) {
  const at = asking;
  closeAsk(false);
  if (at) void send(q, at.page, at.anchor, at.lookId);
}
askForm.onsubmit = e => {
  e.preventDefault();
  const q = askText.value.trim() || '讲讲这里';
  saveDraft('ask', '');
  submitAsk(q);
};
$('#ask-chips').addEventListener('click', e => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-q]');
  if (!btn || !asking) return;
  submitAsk(btn.dataset.q!); // 自己打了一半的留着，下次圈的时候还在
});
askText.addEventListener('input', () => { autoGrow(askText, 120); saveDraft('ask', askText.value); });

// 点击弹窗外关闭 #ask 和弹层
addEventListener('pointerdown', e => {
  const target = e.target as Node;
  if (!askForm.hidden && Date.now() - justOpenedAsk > 80 && !askForm.contains(target)) {
    closeAsk(true);
  }
  if (!bookPop.hidden && !bookPop.contains(target) && !bookBtn.contains(target)) {
    bookPop.hidden = true;
  }
  if (!settingsPop.hidden && !settingsPop.contains(target) && !settingsBtn.contains(target)) {
    settingsPop.hidden = true;
    settingsBtn.setAttribute('aria-expanded', 'false');
  }
}, true);

// ── PDF 查看器初始化 ──
const tool = activate({
  t: (k, vars) => ((strings as Record<string, string>)[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => String(vars?.[n] ?? '')),
  point: a => popup(a, Number(a.page)),
  mine: (page, inner) => change({ add: [{ id: crypto.randomUUID(), page, inner, at: new Date().toISOString() }] }, 'new'),
  erase: (ids, gesture) => change({
    remove: ids.filter(id => marks.some(m => m.id === id)),
    hide: ids.filter(id => items.some(i => i.id === id)),
  }, 'new', gesture),
  store: {
    get: async () => app.place,
    put: (_k, place) => call('/place', { method: 'POST', body: JSON.stringify({ ...(place as object), bookId: app.bookId }), keepalive: true }),
  },
  onPageChange(page, total) {
    currentPage = page;
    totalPages = total;
    morePageEl.textContent = `第 ${page} 页`;
    updateFilterCounts();
    if (filterMode === 'page') applyFilters();
    highlightTocPage(page);
  },
  onTagClick(id, at) {
    const m = marks.find(x => x.id === id);
    if (m) openAiNote(m, at); else jumpToCard(id);
  },
  onTocToggle() {
    const nextOpen = tocDrawer.hidden;
    tocDrawer.hidden = !nextOpen;
    if (nextOpen) renderMarksTab();
    tool.setTocActive(nextOpen);
  },
  onUndo: doUndo,
  onRedo: doRedo,
  onOpen(info) {
    totalPages = info.numPages;
    outline = info.outline;
    renderOutlineTab();
    renderMarksTab();
  },
});

tool.mount($('#pdf'), { content: null, readOnly: true, peek: null, anchors: [], ling: 'idle', error: null, overflow: null });
tool.setMode('ask');

// 选字提问
$('#pdf').addEventListener('mouseup', () => {
  const s = getSelection();
  const quote = s?.toString().trim();
  const page = (s?.anchorNode?.parentElement?.closest('.pdf-page') as HTMLElement | null)?.dataset.page;
  if (quote && page && !$('.pdf-tool')?.classList.contains('is-draw')) {
    void popup({ kind: 'text', quote: quote.slice(0, 1000) }, Number(page));
  }
});

// ── 目录与标记抽屉 ──
$('#toc-close').onclick = () => { tocDrawer.hidden = true; tool.setTocActive(false); };
for (const tab of tocDrawer.querySelectorAll<HTMLButtonElement>('.toc-tab')) {
  tab.onclick = () => {
    for (const x of tocDrawer.querySelectorAll<HTMLButtonElement>('.toc-tab')) {
      const on = x === tab;
      x.classList.toggle('is-on', on);
      x.setAttribute('aria-selected', String(on));
    }
    const showOutline = tab.dataset.tab === 'outline';
    tocOutlineEl.hidden = !showOutline;
    tocMarksEl.hidden = showOutline;
    if (!showOutline) renderMarksTab();
  };
}

function renderOutlineNodes(nodes: OutlineNode[], container: HTMLElement) {
  for (const n of nodes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toc-item';
    if (n.page != null) btn.dataset.page = String(n.page);
    const titleSpan = document.createElement('span');
    titleSpan.className = 'toc-item-title';
    titleSpan.textContent = n.title;
    titleSpan.title = n.title;
    btn.append(titleSpan);
    if (n.page != null) {
      const pSpan = document.createElement('span');
      pSpan.className = 'toc-item-page';
      pSpan.textContent = String(n.page);
      btn.append(pSpan);
      btn.onclick = () => tool.goToPage(n.page!);
    }
    container.append(btn);
    if (n.items.length) {
      const sub = document.createElement('div');
      sub.className = 'toc-children';
      renderOutlineNodes(n.items, sub);
      container.append(sub);
    }
  }
}

function renderOutlineTab() {
  tocOutlineEl.replaceChildren();
  if (!outline.length) {
    const empty = document.createElement('div');
    empty.className = 'toc-empty';
    empty.textContent = '这本 PDF 没有内嵌目录。\n可以在顶部输入页码快速跳转。';
    empty.style.whiteSpace = 'pre-line';
    tocOutlineEl.append(empty);
    return;
  }
  renderOutlineNodes(outline, tocOutlineEl);
  highlightTocPage(currentPage);
}

function highlightTocPage(page: number) {
  let best: HTMLButtonElement | null = null;
  let bestPage = -1;
  for (const btn of tocOutlineEl.querySelectorAll<HTMLButtonElement>('.toc-item[data-page]')) {
    btn.classList.remove('is-cur');
    const p = Number(btn.dataset.page);
    if (p <= page && p >= bestPage) { bestPage = p; best = btn; }
  }
  best?.classList.add('is-cur');
}

/** 每一行画的是什么；没变的行原样留着 */
const markRows = new Map<string, { el: HTMLButtonElement; sign: string }>();
function renderMarksTab() {
  if (tocDrawer.hidden || tocMarksEl.hidden) return; // 没在看：打开的时候再画
  const rows: { page: number; type: 'qa' | 'self' | 'ai'; tag: string; text: string; id: string; anchor: any }[] = [];
  for (const [n, i] of items.entries()) {
    rows.push({ page: i.page, type: 'qa', tag: String(n + 1), text: i.q, id: i.id, anchor: itemAnchor(i) ?? { kind: 'page', page: i.page } });
  }
  const selfByPage = new Map<number, Mark[]>();
  for (const m of marks) {
    if (m.by === 'ai') { rows.push({ page: m.page, type: 'ai', tag: 'AI', text: m.note || m.quote || 'AI 加的标注', id: m.id, anchor: markAnchor(m) }); continue; }
    const arr = selfByPage.get(m.page) ?? [];
    arr.push(m);
    selfByPage.set(m.page, arr);
  }
  for (const [page, list] of selfByPage) {
    rows.push({ page, type: 'self', tag: '注', text: `${list.length} 处蓝笔标注`, id: list[0].id, anchor: { kind: 'page', page, inner: list[0].inner } });
  }
  rows.sort((a, b) => a.page - b.page);
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'toc-empty';
    empty.textContent = '还没有提问或标注。\n用红笔圈问，或用蓝笔随手勾画。';
    empty.style.whiteSpace = 'pre-line';
    tocMarksEl.replaceChildren(empty);
    markRows.clear();
    return;
  }
  tocMarksEl.querySelector('.toc-empty')?.remove();
  const gone = new Set(markRows.keys());
  rows.forEach((r, at) => {
    const rowKey = r.type === 'self' ? `self-${r.page}` : r.id;
    const sign = JSON.stringify([r.tag, r.text, r.page, r.id]);
    gone.delete(rowKey);
    const old = markRows.get(rowKey);
    if (old?.sign === sign) { if (tocMarksEl.children[at] !== old.el) tocMarksEl.insertBefore(old.el, tocMarksEl.children[at] ?? null); return; }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mark-row';
    const badge = document.createElement('span');
    badge.className = `mark-badge${r.type === 'qa' ? '' : ` is-${r.type}`}`;
    badge.textContent = r.tag;
    const txt = document.createElement('span');
    txt.className = 'mark-row-text';
    txt.textContent = r.text;
    const pg = document.createElement('span');
    pg.className = 'mark-row-page';
    pg.textContent = `P.${r.page}`;
    btn.append(badge, txt, pg);
    btn.onclick = () => {
      tool.anchors.reveal({ id: r.id, anchor: r.anchor, by: r.type === 'ai' ? 'ling' : 'owner', audience: r.type === 'self' ? 'self' : 'ling', version: 1 });
      if (r.type === 'qa') jumpToCard(r.id);
    };
    if (old) old.el.replaceWith(btn);
    markRows.set(rowKey, { el: btn, sign });
    if (tocMarksEl.children[at] !== btn) tocMarksEl.insertBefore(btn, tocMarksEl.children[at] ?? null);
  });
  for (const k of gone) { markRows.get(k)!.el.remove(); markRows.delete(k); }
}

// ── 问答渲染与交互 ──
function enhanceCodeBlocks(container: HTMLElement) {
  for (const pre of container.matches('pre') ? [container] : container.querySelectorAll('pre')) {
    if (pre.querySelector('.code-copy')) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'code-copy';
    btn.textContent = '复制';
    btn.onclick = async () => {
      const code = pre.querySelector('code')?.textContent ?? pre.textContent ?? '';
      try {
        await navigator.clipboard.writeText(code);
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1400);
      } catch { toast('复制失败'); }
    };
    pre.append(btn);
  }
}

function openLightbox(src: string) {
  lightboxImg.src = src;
  lightbox.hidden = false;
}
$('#lightbox-close').onclick = () => { lightbox.hidden = true; };
lightbox.onclick = e => { if (e.target === lightbox) lightbox.hidden = true; };

const cardOf = (id: string) => listEl.querySelector<HTMLElement>(`article.qa-item[data-id="${CSS.escape(id)}"]`);

function jumpToCard(id: string) {
  fillBody(id);
  const card = cardOf(id);
  if (!card) return;
  if (card.hidden) {
    filterMode = 'all';
    searchQuery = '';
    searchInput.value = '';
    applyFilters();
  }
  follow = false;
  const far = Math.abs(card.getBoundingClientRect().top - qaScroll.getBoundingClientRect().top) > qaScroll.clientHeight * 1.5;
  if (!far) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  else {
    // 远的直接到：没画过的卡片高度是估的，到了以后画出来会变，接着对准几帧
    let n = 0;
    const align = () => { card.scrollIntoView({ block: 'start' }); if (++n < 4) requestAnimationFrame(align); };
    align();
  }
  card.classList.remove('is-highlight');
  void card.offsetWidth;
  card.classList.add('is-highlight');
}

function updateTagNumbers() {
  const at = new Map(items.map((i, n) => [i.id, String(n + 1)]));
  for (const card of listEl.children as Iterable<HTMLElement> & HTMLCollection) {
    const tag = card.querySelector('.meta-tag'), n = at.get((card as HTMLElement).dataset.id!);
    if (tag && n && tag.textContent !== n) tag.textContent = n;
  }
}

// 几百条回答不在一口气里排版：先摆好卡片，正文趁空闲一条条填，从最新的往回填
const lateBodies = new Map<string, () => void>();
let filling = false;
function fillBodies() {
  if (filling) return;
  filling = true;
  const go = () => {
    const end = performance.now() + 8;
    while (lateBodies.size && performance.now() < end) fillBody([...lateBodies.keys()].at(-1)!);
    if (lateBodies.size) setTimeout(go, 0); else filling = false;
  };
  setTimeout(go, 0);
}
function fillBody(id: string) { const f = lateBodies.get(id); lateBodies.delete(id); f?.(); }

function buildCard(i: Item, late = false): { el: HTMLElement; body: HTMLDivElement; cropHost: HTMLDivElement } {
  const el = document.createElement('article');
  el.className = 'qa-item';
  el.dataset.id = i.id;
  el.dataset.page = String(i.page);

  const revealThis = () => tool.anchors.reveal({
    id: i.id,
    anchor: itemAnchor(i) ?? { kind: 'page', page: i.page },
    by: 'owner',
    audience: 'ling',
    version: 1,
  });

  const meta = document.createElement('div');
  meta.className = 'meta';

  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.className = 'meta-jump';
  jumpBtn.title = '回到书页上的那一处';
  jumpBtn.onclick = revealThis;

  const tag = document.createElement('span');
  tag.className = `meta-tag${off.has(i.id) ? ' is-off' : ''}`;
  tag.textContent = tagOf(i);
  jumpBtn.append(tag, `第 ${i.page} 页`);
  meta.append(jumpBtn);
  const partialEl = document.createElement('span');
  partialEl.className = 'meta-partial';
  partialEl.textContent = '没答完';
  partialEl.title = '停下了或出错了，点“重答”可以重新问';
  partialEl.hidden = !i.partial;
  meta.append(partialEl);
  if (i.by === 'ai') {
    const ai = document.createElement('span');
    ai.className = 'meta-ai';
    const to = items.find(x => x.id === i.replyTo);
    ai.textContent = to ? `AI 加的 · 接着 ${tagOf(to)}` : 'AI 加的';
    ai.title = '由外面的 AI 通过命令行加上的，不要的话点“删除”';
    meta.append(ai);
  }

  const timeStr = formatTime(i.at);
  if (timeStr) {
    const timeEl = document.createElement('span');
    timeEl.className = 'meta-time';
    timeEl.textContent = timeStr;
    meta.append(timeEl);
  }

  const ops = document.createElement('div');
  ops.className = 'meta-ops';

  if (i.anchor) {
    const ringBtn = document.createElement('button');
    ringBtn.type = 'button';
    ringBtn.className = 'op-btn';
    ringBtn.dataset.ring = i.id;
    ringBtn.textContent = off.has(i.id) ? '放回圈' : '擦掉圈';
    ringBtn.onclick = () => void tool.update({ anchors: change(off.has(i.id) ? { show: [i.id] } : { hide: [i.id] }, 'new') });
    ops.append(ringBtn);
  }

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'op-btn';
  copyBtn.textContent = '复制';
  copyBtn.title = '复制这条回答（Markdown）';
  copyBtn.onclick = async () => {
    if (!i.a) return;
    try {
      await navigator.clipboard.writeText(`## 第 ${i.page} 页：${i.q}\n\n${i.a}`);
      toast('已复制 Markdown');
    } catch { toast('复制失败'); }
  };

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'op-btn';
  retryBtn.textContent = '重答';
  retryBtn.title = '重新生成这条回答';
  retryBtn.onclick = () => void retryItem(i, el);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'op-btn is-danger';
  delBtn.textContent = '删除';
  delBtn.title = '删除这条问答';
  delBtn.onclick = () => void removeItem(i);

  ops.append(copyBtn, retryBtn, delBtn);
  meta.append(ops);

  const h = document.createElement('h2');
  h.className = 'qa-q';
  h.textContent = i.q;
  h.title = '回到那一处';
  h.onclick = revealThis;

  const cropHost = document.createElement('div');
  cropHost.className = 'qa-crop-wrap';
  cropHost.hidden = true;

  const attachCrop = (src: string) => {
    cropHost.replaceChildren();
    const img = document.createElement('img');
    img.className = 'qa-crop';
    img.src = src;
    img.alt = '圈选区域';
    img.loading = 'lazy';
    img.title = '点击查看大图';
    img.onclick = () => openLightbox(src);
    cropHost.append(img);
    cropHost.hidden = false;
  };
  if (i.cropUrl) attachCrop(i.cropUrl);
  else if (i.hasCrop) attachCrop(`/crop/${encodeURIComponent(i.id)}?k=${encodeURIComponent(key)}`);

  let quoteBlock: HTMLElement | null = null;
  if (i.anchor?.kind === 'text' && i.anchor.quote) {
    quoteBlock = document.createElement('blockquote');
    quoteBlock.className = 'qa-quote';
    quoteBlock.textContent = String(i.anchor.quote);
    quoteBlock.title = '回到书页上的原文';
    quoteBlock.onclick = revealThis;
  }

  const body = document.createElement('div');
  body.className = 'answer';
  const fill = () => { body.innerHTML = marked.parse(i.a) as string; enhanceCodeBlocks(body); };
  if (i.a && late) { body.style.minHeight = '160px'; lateBodies.set(i.id, () => { body.style.minHeight = ''; fill(); }); }
  else if (i.a) fill();

  el.append(meta, h, cropHost);
  if (quoteBlock) el.append(quoteBlock);
  el.append(body);
  return { el, body, cropHost };
}

function showItem(i: Item) {
  const card = buildCard(i);
  listEl.append(card.el);
  return card;
}

/** 从磁盘和页面上拿掉一条；没成功就留着并说明 */
async function dropItem(item: Item): Promise<boolean> {
  const key = `del-${item.id}`;
  cardOf(item.id)?.classList.add('is-removing');
  try {
    if (answering?.id === item.id) { await stopAnswer(); while (answering?.id === item.id) await new Promise(r => setTimeout(r, 20)); }
    const r = await call(`/items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error((await r.text()) || String(r.status)); // 404：磁盘上本来就没有
  } catch (e) {
    cardOf(item.id)?.classList.remove('is-removing');
    showWarn(key, `「${item.q.slice(0, 20)}」没删掉（${whyNot(e)}），它还在。`, ['重试', () => void removeItem(item)], ['算了', () => clearWarn(key)]);
    return false;
  }
  clearWarn(key);
  localRev++;
  items = items.filter(i => i.id !== item.id);
  off.delete(item.id);
  cardOf(item.id)?.remove();
  syncList();
  return true;
}
async function removeItem(item: Item) {
  if (!await dropItem(item)) return;
  undos.push({ restore: item });
  redos.length = 0;
  syncUndo();
  toast('已删除这条问答', ['撤销', () => { const at = undos.findIndex(s => 'restore' in s && s.restore.id === item.id); if (at < 0) return; undos.push(...undos.splice(at, 1)); doUndo(); }]);
}
async function restoreItem(item: Item): Promise<boolean> {
  try {
    const r = await call(`/items/${encodeURIComponent(item.id)}/restore`, { method: 'POST' });
    if (r.status === 404) { // 从来没写进过磁盘的（没问成的），放回页面上就行
      item.local = true;
      items.push(item);
      listEl.append(buildCard(item).el);
      syncList();
    } else if (!r.ok) throw new Error((await r.text()) || String(r.status));
    else await refreshNotes();
    clearWarn('restore');
    return true;
  } catch (e) {
    showWarn('restore', `「${item.q.slice(0, 20)}」没放回来（${whyNot(e)}）。`, ['重试', () => { clearWarn('restore'); doUndo(); }], ['算了', () => clearWarn('restore')]);
    return false;
  }
}
/** 问答多了少了以后，序号、筛选、标记、书页上的圈都跟上 */
function syncList() {
  updateTagNumbers();
  updateFilterCounts();
  applyFilters();
  renderMarksTab();
  void tool.update({ anchors: anchors() });
}

// ── 筛选与搜索 ──
function updateFilterCounts() {
  const allN = items.length;
  const pageN = items.filter(i => i.page === currentPage).length;
  filterAllBtn.querySelector('.pill-n')!.textContent = String(allN);
  filterPageBtn.querySelector('.pill-n')!.textContent = String(pageN);
}

function applyFilters() {
  const q = searchQuery.trim().toLowerCase();
  let shown = 0;
  const cards = new Map([...listEl.children].map(el => [(el as HTMLElement).dataset.id, el as HTMLElement]));
  for (const item of items) {
    const card = cards.get(item.id);
    if (!card) continue;
    const matchPage = filterMode === 'all' || item.page === currentPage;
    const matchText = !q || item.q.toLowerCase().includes(q) || item.a.toLowerCase().includes(q);
    const visible = matchPage && matchText;
    card.hidden = !visible;
    if (visible) shown++;
  }
  filterAllBtn.classList.toggle('is-on', filterMode === 'all');
  filterPageBtn.classList.toggle('is-on', filterMode === 'page');

  const isFiltered = filterMode === 'page' || Boolean(q);
  if (items.length > 0 && shown === 0 && isFiltered) {
    noMatchText.textContent = q ? `没有找到包含「${searchQuery.trim()}」的问答` : `第 ${currentPage} 页还没有提问`;
    noMatchEl.hidden = false;
  } else {
    noMatchEl.hidden = true;
  }
}

searchBtn.onclick = () => {
  const open = filterBar.hidden;
  filterBar.hidden = !open;
  searchBtn.classList.toggle('is-on', open);
  searchBtn.setAttribute('aria-pressed', String(open));
  if (open) searchInput.focus();
  else {
    searchQuery = '';
    searchInput.value = '';
    filterMode = 'all';
    applyFilters();
  }
};
searchInput.addEventListener('input', () => { searchQuery = searchInput.value; applyFilters(); });
filterAllBtn.onclick = () => { filterMode = 'all'; applyFilters(); };
filterPageBtn.onclick = () => { filterMode = 'page'; applyFilters(); };
$('#no-match-reset').onclick = () => {
  filterMode = 'all';
  searchQuery = '';
  searchInput.value = '';
  applyFilters();
};

// 人在底部就跟着新出的字走；往上翻了就不抢，用“回到底部”按钮接着跟
let follow = true, lastTop = 0, lastHeight = 0;
const fromBottom = () => qaScroll.scrollHeight - qaScroll.scrollTop - qaScroll.clientHeight;
const selecting = () => { const s = getSelection(); return Boolean(s && !s.isCollapsed && listEl.contains(s.anchorNode)); };
const syncToBottom = () => { toBottomBtn.hidden = fromBottom() < (busy ? 24 : 180) || items.length === 0; toBottomBtn.classList.toggle('is-live', busy); };
qaScroll.addEventListener('scroll', () => {
  const top = qaScroll.scrollTop;
  if (top > lastTop && fromBottom() < 8) follow = true;
  else if (top < lastTop && (byHand() || qaScroll.scrollHeight === lastHeight)) follow = false; // 高度变了浏览器也会自己挪一点，那不算人翻的
  lastTop = top;
  lastHeight = qaScroll.scrollHeight;
  syncToBottom();
}, { passive: true });
let handAt = 0, onBar = false;
const byHand = () => onBar || performance.now() - handAt < 500;
const hand = () => { handAt = performance.now(); };
qaScroll.addEventListener('wheel', e => { hand(); if (e.deltaY < 0 && qaScroll.scrollTop > 0) follow = false; }, { passive: true });
qaScroll.addEventListener('touchmove', hand, { passive: true });
qaScroll.addEventListener('pointerdown', e => { onBar = e.target === qaScroll && e.offsetX >= qaScroll.clientWidth; });
addEventListener('pointermove', e => { if (onBar && !e.buttons) onBar = false; }, { passive: true });
addEventListener('pointerup', () => { onBar = false; }, true);
addEventListener('keydown', e => { if (/^(PageUp|PageDown|Home|End|Arrow|\s)/.test(e.key)) hand(); }, true);
new ResizeObserver(() => {
  if (follow && !selecting()) { qaScroll.scrollTop = qaScroll.scrollHeight; lastTop = qaScroll.scrollTop; }
  lastHeight = qaScroll.scrollHeight;
  syncToBottom();
}).observe(listEl);
toBottomBtn.onclick = () => { getSelection()?.removeAllRanges(); follow = true; qaScroll.scrollTo({ top: qaScroll.scrollHeight, behavior: busy ? 'auto' : 'smooth' }); };

// 回答里的链接另开一页，不把圈问自己换走
listEl.addEventListener('click', e => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('.answer a[href]');
  if (!a) return;
  e.preventDefault();
  if (/^https?:/.test(a.href) && a.origin !== location.origin) window.open(a.href, '_blank', 'noopener');
});

// ── AI 图像预读与流式问答 ──
const b64 = (u: Uint8Array) => new Promise<string>(r => {
  const f = new FileReader();
  f.onload = () => r(String(f.result).split(',')[1]);
  f.readAsDataURL(new Blob([u as BlobPart]));
});
interface Pic { label: string; data: string }

async function pictures(page: number, anchor: any) {
  const images: Pic[] = [];
  for (const n of [page - 1, page]) {
    if (n > 0 && !seen.has(n)) {
      const img = await tool.anchors.look({ kind: 'page', page: n }, { whole: true });
      if (img) { images.push({ label: `第 ${n} 页整页`, data: await b64(img) }); seen.add(n); }
    }
  }
  const c = anchor?.kind === 'page' ? await tool.anchors.look(anchor) : null;
  const crop = c ? await b64(c) : null;
  if (crop) images.push({ label: '读者圈的地方（红色笔迹是读者画的）', data: crop });
  return { images, crop };
}

async function lookFirst(id: string, page: number, anchor: any) {
  const { images, crop } = await pictures(page, anchor);
  const r = await call('/look', { method: 'POST', body: JSON.stringify({ id, images }) });
  if (r.ok) return crop;
  seen.clear();
  return null;
}

function setBusy(on: boolean) {
  busy = on;
  stopBtn.hidden = !on;
  sendBtn.hidden = on;
  syncToBottom();
}

function errBox(text: string, item: Item, cardEl: HTMLElement) {
  const box = document.createElement('div');
  box.className = 'err-box';
  const span = document.createElement('span');
  span.textContent = text;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = '重试';
  retry.onclick = () => void retryItem(item, cardEl);
  box.append(span, retry);
  return box;
}

async function stopAnswer() {
  if (answering) answering.stopped = true;
  const r = await call('/stop', { method: 'POST' });
  if (!r.ok) throw new Error(String(r.status));
}

async function streamAnswer(item: Item, cardEl: HTMLElement, body: HTMLDivElement, cropHost: HTMLDivElement, lookId?: string) {
  if (busy) {
    await stopAnswer();
    while (busy) await new Promise(r => setTimeout(r, 30));
  }
  setBusy(true);
  const me = answering = { id: item.id, stopped: false };
  // 重答：新的答完整了才换掉旧的，中途停下、出错都退回旧的
  const old = { a: item.a, at: item.at, partial: item.partial };
  item.a = '';
  let error = '', kept = false, saved = false;
  lateBodies.delete(item.id);
  body.style.minHeight = '';
  const live = streamInto(body, enhanceCodeBlocks);
  cardEl.classList.remove('is-error');
  body.classList.remove('is-streaming');
  body.innerHTML = `<div class="thinking"><span class="thinking-dots"><i></i><i></i><i></i></span><span>正在看第 ${item.page} 页…</span></div>`;

  try {
    let sentCrop: string | null = null;
    if (item.anchor && lookId && early?.id === lookId) sentCrop = await early.crop;
    const { images, crop } = sentCrop ? { images: [], crop: sentCrop } : await pictures(item.page, item.anchor);
    if (crop) {
      const url = `data:image/webp;base64,${crop}`;
      item.cropUrl = url;
      cropHost.replaceChildren();
      const img = document.createElement('img');
      img.className = 'qa-crop';
      img.src = url;
      img.alt = '圈选区域';
      img.title = '点击查看大图';
      img.onclick = () => openLightbox(url);
      cropHost.append(img);
      cropHost.hidden = false;
    }

    const where = item.anchor ? await tool.anchors.describe(item.anchor) : `正在看第 ${item.page} 页`;
    if (me.stopped) { seen.clear(); throw new Error('已停止生成'); }
    const res = await call('/ask', {
      method: 'POST',
      body: JSON.stringify({ item: { id: item.id, page: item.page, anchor: item.anchor, q: item.q }, where, images, crop, lookId, bookId: app.bookId }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    let buf = '';
    const rd = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      buf += value;
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.text) {
          item.a += m.text;
          live.add(m.text);
        }
        if (m.fresh) seen.clear();
        if (m.saved) {
          saved = true;
          localRev++;
          delete item.local;
          item.at = m.saved.at;
          item.partial = Boolean(m.saved.partial);
          item.hasCrop = Boolean(m.saved.hasCrop);
        }
        if (m.kept) kept = true;
        if (m.error) error = m.error;
        if (m.unsaved) saved = true;
        if (m.unsaved) showWarn('save', `${m.unsaved}。先别关窗口，处理好后再问一句或重答就会一起存上。`, ['知道了', () => clearWarn('save')]);
      }
    }
    if (!saved && !kept && !error) error = '回答断在半路，圈问的服务可能退出了';
  } catch (e) {
    seen.clear();
    error = me.stopped ? '已停止生成' : `没问成：${e instanceof TypeError ? '连不上圈问的服务' : (e as Error).message}`;
  } finally {
    const back = Boolean(error && old.a);
    if (back) live.stop(); else live.end();
    if (back) {
      Object.assign(item, old);
      error += '。原来的回答还在，没有动';
    } else if (error && !saved) item.partial = true;
    if (back || !live.started) { body.innerHTML = item.a ? marked.parse(item.a) as string : ''; enhanceCodeBlocks(body); }
    if (error) body.append(errBox(error, item, cardEl));
    cardEl.classList.toggle('is-error', Boolean(error));
    syncMeta(item, cardEl);
    answering = null;
    setBusy(false);
    applyFilters();
  }
}

/** 时间、“没答完”跟着这条问答走 */
function syncMeta(item: Item, cardEl: HTMLElement) {
  cardEl.querySelector<HTMLElement>('.meta-partial')!.hidden = !item.partial;
  let timeEl = cardEl.querySelector('.meta-time');
  if (!timeEl && item.at) {
    timeEl = document.createElement('span');
    timeEl.className = 'meta-time';
    cardEl.querySelector('.meta-ops')!.before(timeEl);
  }
  if (timeEl) timeEl.textContent = formatTime(item.at);
}

async function send(q: string, page: number, anchor: any, lookId?: string) {
  if (filterMode === 'page' && page !== currentPage) filterMode = 'all';
  if (searchQuery) { searchQuery = ''; searchInput.value = ''; }
  const item: Item = { id: crypto.randomUUID(), page, anchor, q, a: '', local: true };
  localRev++;
  items.push(item);
  void tool.update({ anchors: anchors() });
  const { el, body, cropHost } = showItem(item);
  updateFilterCounts();
  applyFilters();
  renderMarksTab();
  await streamAnswer(item, el, body, cropHost, lookId);
}

async function retryItem(item: Item, cardEl: HTMLElement) {
  seen.clear();
  const body = cardEl.querySelector<HTMLDivElement>('.answer')!;
  const cropHost = cardEl.querySelector<HTMLDivElement>('.qa-crop-wrap')!;
  await streamAnswer(item, cardEl, body, cropHost);
}

stopBtn.onclick = () => void stopAnswer().catch(() => toast('没停下来：连不上圈问的服务'));

moreForm.onsubmit = e => {
  e.preventDefault();
  if (!app.bookId) { toast('请先打开一本 PDF'); return; }
  const q = moreText.value.trim();
  if (!q) return;
  moreText.value = '';
  saveDraft('more', '');
  moreText.style.height = 'auto';
  void send(q, currentPage, null);
};
moreText.addEventListener('input', () => { autoGrow(moreText, 148); saveDraft('more', moreText.value); });

for (const [form, box] of [[askForm, askText], [moreForm, moreText]] as const) {
  box.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
}

// ── 切书与设置弹层 ──
function renderRecent(container: HTMLElement) {
  container.replaceChildren();
  if (!app.recent.length) {
    const empty = document.createElement('div');
    empty.className = 'recent-empty';
    empty.textContent = '还没有打开过其他书';
    container.append(empty);
    return;
  }
  for (const b of app.recent) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `recent-item${b.id === app.bookId ? ' is-cur' : ''}`;
    const main = document.createElement('span');
    main.className = 'recent-main';
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = b.title;
    const meta = document.createElement('span');
    meta.className = 'recent-meta';
    meta.textContent = `第 ${b.page} 页 · ${b.count} 条问答`;
    main.append(name, meta);
    btn.append(main);
    if (!b.exists) {
      const miss = document.createElement('span');
      miss.className = 'recent-miss';
      miss.textContent = '已移动';
      btn.append(miss);
    }
    btn.onclick = async () => {
      bookPop.hidden = true;
      if (b.id === app.bookId) return;
      await openBook(b.title, () => call('/switch-book', { method: 'POST', body: JSON.stringify({ id: b.id }) }));
    };
    container.append(btn);
  }
}

function positionPopover(pop: HTMLElement, anchorEl: HTMLElement, alignRight = false) {
  const r = anchorEl.getBoundingClientRect();
  pop.hidden = false;
  const w = pop.offsetWidth;
  let left = alignRight ? r.right - w : r.left;
  left = Math.max(12, Math.min(left, innerWidth - w - 12));
  pop.style.left = `${left}px`;
  pop.style.top = `${r.bottom + 8}px`;
}

bookBtn.onclick = () => {
  settingsPop.hidden = true;
  if (!bookPop.hidden) { bookPop.hidden = true; return; }
  renderRecent(recentList);
  positionPopover(bookPop, bookBtn, false);
};

settingsBtn.onclick = () => {
  bookPop.hidden = true;
  const next = settingsPop.hidden;
  if (!next) { settingsPop.hidden = true; settingsBtn.setAttribute('aria-expanded', 'false'); return; }
  positionPopover(settingsPop, settingsBtn, true);
  settingsBtn.setAttribute('aria-expanded', 'true');
};

for (const grp of settingsPop.querySelectorAll<HTMLElement>('[data-setting]')) {
  const settingKey = grp.dataset.setting as keyof Settings;
  grp.addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-val]');
    if (!btn) return;
    const val = btn.dataset.val!;
    const later = busy ? '，这一条答完后，下一问起用' : '';
    void updateSettings({ [settingKey]: val } as Partial<Settings>,
      settingKey === 'model' ? `已切换模型：${btn.textContent}${later}` : settingKey === 'effort' ? `思考深度：${btn.textContent}${later}` : undefined);
  });
}
invertToggle.addEventListener('change', () => {
  void updateSettings({ pdfInvert: invertToggle.checked });
});

$('#act-reset-session').onclick = async () => {
  settingsPop.hidden = true;
  seen.clear();
  await call('/reset-session', { method: 'POST' });
  toast('已开启新对话记忆（历史问答已保留）');
};
$('#act-export-md').onclick = () => {
  settingsPop.hidden = true;
  if (!app.bookId) return;
  const a = document.createElement('a');
  a.href = `/export-md?k=${encodeURIComponent(key)}`;
  a.download = `${app.title}-问答.md`;
  a.click();
  toast('正在导出 Markdown 笔记');
};
$('#act-open-folder').onclick = async () => {
  settingsPop.hidden = true;
  if (!app.bookId) return;
  await call('/open-folder', { method: 'POST' });
};

/** 打开、换书都走这里：马上显示正在打开；没成就说为什么、能重试，也能回到原来那本 */
let opening = 0;
async function openBook(name: string, ask: () => Promise<Response>, wait = `正在打开《${name}》…`) {
  const me = ++opening;
  bookPop.hidden = true;
  showPane(wait);
  try {
    const r = await ask();
    const text = await r.text();
    let data: any; try { data = JSON.parse(text); } catch { data = { error: text }; }
    if (me !== opening) return;
    if (data.cancelled) { hidePane(); return; }
    if (data.unsupported) { hidePane(); pickHere(); return; }
    if (!r.ok || !data.state) throw new Error(data.error || String(r.status));
    await applyBookState(data.state);
  } catch (e) {
    if (me !== opening) return;
    showPane(`${name ? `《${name}》` : ''}没打开：${whyNot(e)}`, ['重试', () => void openBook(name, ask, wait)], [app.bookId ? '回到原来那本' : '算了', hidePane]);
  }
}
const pickHere = () => { fileInput.value = ''; fileInput.click(); };
function openBookFlow() {
  bookPop.hidden = true;
  if (!app.canPickFile) return pickHere();
  void openBook('', () => call('/open-book', { method: 'POST' }), '在系统的窗口里选一个 PDF…');
}
openPdfBtn.onclick = openBookFlow;
$('#welcome-open').onclick = openBookFlow;

async function uploadPdfFile(file: File) {
  if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
    toast('请选择 PDF 文件');
    return;
  }
  await openBook(file.name.replace(/\.pdf$/i, ''), () => call('/upload-book', {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', 'x-filename': encodeURIComponent(file.name) },
    body: file,
  }));
}

fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) void uploadPdfFile(f);
});

// 拖放 PDF 到窗口任意位置即可打开
let dragDepth = 0;
addEventListener('dragenter', e => {
  if (e.dataTransfer?.types.includes('Files')) {
    dragDepth++;
    dropOverlay.hidden = false;
  }
});
addEventListener('dragover', e => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
addEventListener('dragleave', () => {
  if (dragDepth > 0 && --dragDepth === 0) dropOverlay.hidden = true;
});
addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const f = e.dataTransfer?.files?.[0];
  if (f) void uploadPdfFile(f);
});

// ── 加载 / 切换整本书的状态 ──
async function applyBookState(st: AppState) {
  closeAsk(true);
  app = st;
  closeAiNote();
  moreText.value = loadDraft('more');
  autoGrow(moreText, 148);
  if (st.bookId) showPane(`正在打开《${st.title}》…`);
  applyTheme(app.settings);
  items = [...st.items];
  marks = [...st.marks];
  off.clear();
  for (const id of st.off) off.add(id);
  undos.length = 0;
  redos.length = 0;
  seen.clear();
  outline = [];
  filterMode = 'all';
  searchQuery = '';
  searchInput.value = '';
  tool.setUndoState(false, false);

  document.title = st.title ? `${st.title} · 圈问` : '圈问';
  bookTitleEl.textContent = st.title || '打开一本 PDF';

  lateBodies.clear();
  follow = true;
  listEl.replaceChildren();
  const mine = items; // 卡片也分几口气摆；最新的先出来
  for (let end = mine.length; end > 0; end -= 40) {
    const some = document.createDocumentFragment();
    for (const i of mine.slice(Math.max(0, end - 40), end)) some.append(buildCard(i, true).el);
    listEl.prepend(some);
    if (end > 40) { await new Promise(r => setTimeout(r, 0)); if (app !== st) return; }
  }
  fillBodies();
  updateFilterCounts();
  applyFilters();
  renderOutlineTab();
  renderMarksTab();

  for (const k of ['claude', 'save']) clearWarn(k);
  for (const r of [...warnBar.querySelectorAll<HTMLElement>('[data-key^="notice"], [data-key^="del-"]')]) clearWarn(r.dataset.key);
  showNotices(st.notices);
  if (!st.claudeAvailable) {
    showWarn('claude', '未检测到本机 Claude Code（claude 命令），PDF 阅读与标注仍可正常使用；问答需先安装并登录 Claude Code。', ['知道了', () => clearWarn('claude')]);
  }

  if (!st.bookId) {
    hidePane();
    noBookEl.hidden = false;
    $('#pdf').hidden = true;
    if (st.recent.length) {
      welcomeRecentEl.hidden = false;
      welcomeRecentEl.innerHTML = '<div class="welcome-recent-title">最近阅读</div>';
      const box = document.createElement('div');
      renderRecent(box);
      welcomeRecentEl.append(box);
    } else {
      welcomeRecentEl.hidden = true;
    }
    return;
  }

  noBookEl.hidden = true;
  $('#pdf').hidden = false;
  tool.resetPlace();
  void tool.update({ content: null, anchors: anchors(), error: null });

  await loadPdf(st);
  if (app !== st) return; // 又换了一本
  reportOpen();
}

async function loadPdf(st: AppState) {
  showPane(`正在打开《${st.title}》…`);
  let why = '';
  try {
    const r = await call('/book');
    if (!r.ok) throw new Error((await r.text()) || String(r.status));
    const content = new Uint8Array(await r.arrayBuffer());
    if (app !== st) return;
    await tool.update({ content, anchors: anchors(), error: null });
    if (!tool.getPage().total) why = $('.pdf-note')?.textContent || '页面画不出来';
  } catch (e) { why = whyNot(e); }
  if (app !== st) return;
  if (!why) return hidePane();
  showPane(`《${st.title}》没打开：${why}`, ['重试', () => void loadPdf(st).then(reportOpen)], ['打开别的', openBookFlow]);
}

// ── 全局快捷键 ──
addEventListener('keydown', e => {
  const target = e.target as HTMLElement | null;
  const inInput = Boolean(target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)));

  if (e.key === 'Escape') {
    if (!lightbox.hidden) { lightbox.hidden = true; return; }
    if (!bookPop.hidden) { bookPop.hidden = true; return; }
    if (!settingsPop.hidden) { settingsPop.hidden = true; settingsBtn.setAttribute('aria-expanded', 'false'); return; }
    if (!askForm.hidden) { closeAsk(true); return; }
    if (!filterBar.hidden && !searchInput.value) { searchBtn.click(); return; }
    return;
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (filterBar.hidden) searchBtn.click();
    else searchInput.focus();
    return;
  }

  if (inInput) return;

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) doRedo();
    else doUndo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    doRedo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
    e.preventDefault();
    tool.zoomBy(1.25);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === '-') {
    e.preventDefault();
    tool.zoomBy(1 / 1.25);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') {
    e.preventDefault();
    tool.fitWidth();
    return;
  }

  if (!e.ctrlKey && !e.metaKey && !e.altKey) {
    const modeMap: Record<string, PdfMode> = { '1': 'ask', '2': 'mine', '3': 'erase', '4': 'select' };
    if (modeMap[e.key]) { tool.setMode(modeMap[e.key]); return; }
    if (e.key === '[' && totalPages > 0) { tool.goToPage(currentPage - 1); return; }
    if (e.key === ']' && totalPages > 0) { tool.goToPage(currentPage + 1); return; }
  }
});

// ── 外面有变化（AI 加的、别的窗口改的、别的程序写的）：就地对一遍，不刷新，不动滚动位置和正在打的字 ──
interface Notes { bookId: string | null; rev: number; items: Item[]; marks: Mark[]; off: string[]; notices: string[] }
const showNotices = (list: string[]) => list.forEach(text => { if (!dismissed.has(text)) showWarn(`notice-${text}`, text, ['知道了', () => { dismissed.add(text); clearWarn(`notice-${text}`); }]); });

async function refreshNotes() {
  for (;;) {
    const at = localRev;
    const n: Notes = await (await call('/notes')).json();
    if (n.bookId !== app.bookId) return;
    if (at !== localRev) continue; // 取的这会儿自己又改了，再取一次
    applyNotes(n);
    return;
  }
}

function applyNotes(n: Notes) {
  app.rev = n.rev;
  marks = n.marks;
  off.clear();
  n.off.forEach(id => off.add(id));
  for (const c of unsaved) if (c.bookId === n.bookId) applyChange(c);

  const mine = new Map(items.map(i => [i.id, i])), last = listEl.lastElementChild;
  const next: Item[] = [];
  for (const got of n.items) {
    const old = mine.get(got.id);
    mine.delete(got.id);
    if (!old) { next.push(got); listEl.append(buildCard(got).el); continue; }
    next.push(old);
    if (answering?.id === old.id) continue;
    delete old.local;
    if (old.a === got.a && old.q === got.q && Boolean(old.partial) === Boolean(got.partial)) continue;
    Object.assign(old, got, { partial: got.partial });
    cardOf(old.id)?.replaceWith(buildCard(old).el);
  }
  for (const rest of mine.values()) {
    if (rest.local || answering?.id === rest.id) next.push(rest); else cardOf(rest.id)?.remove();
  }
  items = next;
  items.forEach((i, at) => { const el = cardOf(i.id); if (el && listEl.children[at] !== el) listEl.insertBefore(el, listEl.children[at] ?? null); });
  if (listEl.lastElementChild !== last) follow = false; // 底下多出来的是外面加的，不是正在答的：人停在底部也别把他带走
  updateTagNumbers();
  syncRingButtons();
  updateFilterCounts();
  applyFilters();
  renderMarksTab();
  showNotices(n.notices);
  void tool.update({ anchors: anchors() });
}

/** AI 刚加了东西：说一声在哪，能去看，能一下撤掉 */
function announce(ids: string[]) {
  const newItems = items.filter(i => ids.includes(i.id)), newMarks = marks.filter(m => ids.includes(m.id));
  const first = newItems[0] ?? newMarks[0];
  if (!first) return;
  const n = newItems.length + newMarks.length;
  const what = n > 1 ? `${n} 处内容` : newItems.length ? '一条回答' : '一处标注';
  toast(`AI 在第 ${first.page} 页加了${what}`,
    ['去看', () => { if (newItems[0]) jumpToCard(newItems[0].id); else tool.anchors.reveal(markRef(newMarks[0])); }],
    ['撤销', () => {
      if (newMarks.length) void tool.update({ anchors: change({ remove: newMarks.map(m => m.id) }) });
      void (async () => { for (const i of newItems) await removeItem(i); })();
    }]);
}

// AI 标注的说明：点书页上的“AI”标签看
const aiNote = $('#ai-note');
function closeAiNote() { aiNote.hidden = true; }
function openAiNote(m: Mark, at: { x: number; y: number }) {
  $('#ai-note-text').textContent = m.note || (m.quote ? `标出了：${m.quote}` : 'AI 在这里做了标注');
  aiNote.hidden = false;
  aiNote.style.left = `${Math.max(12, Math.min(at.x + 8, innerWidth - aiNote.offsetWidth - 12))}px`;
  aiNote.style.top = `${Math.max(12, Math.min(at.y + 12, innerHeight - aiNote.offsetHeight - 12))}px`;
  $('#ai-note-undo').onclick = () => { closeAiNote(); void tool.update({ anchors: change({ remove: [m.id] }) }); toast('已撤掉 AI 的这处标注'); };
}
addEventListener('pointerdown', e => { if (!aiNote.hidden && !aiNote.contains(e.target as Node)) closeAiNote(); }, true);

/** 告诉服务端：窗口里现在是哪本、第几页（命令行在等这句） */
function reportOpen() {
  const { page, total } = tool.getPage();
  void call('/report', { method: 'POST', body: JSON.stringify({ name: 'open', value: { bookId: app.bookId, page, total, ...(total ? {} : { error: $('.pdf-note')?.textContent || 'PDF 没打开' }) } }) }).catch(() => {});
}

// ── 启动加载 & 保活 ──
let bookReady = applyBookState(app);
// 不等书加载完就连上：服务靠这条线知道窗口关了，连晚了，加载途中关掉窗口它就一直不退
const live = new EventSource(`/alive?k=${encodeURIComponent(key)}&c=${client}`);
let lost: ReturnType<typeof setTimeout> | null = null;
live.onopen = () => {
  if (lost) clearTimeout(lost);
  lost = null;
  clearWarn('server');
  if (unsaved.length) void saveMarks();
};
live.onerror = () => { lost ??= setTimeout(() => showWarn('server', '和圈问的服务断开了，新的标注和提问存不上。正在重连；一直连不上的话，请重新打开圈问。'), 2500); };
live.onmessage = async e => {
  const m = JSON.parse(e.data) as { type: string; rev: number; bookId?: string | null; page?: number | null; ai?: string[]; id?: string; quote?: string; settings?: Settings };
  try {
    if (m.type === 'fresh') { seen.clear(); return; }
    if (m.type === 'settings') { takeSettings(m.settings!); return; }
    if (m.type === 'book' || (m.type === 'hello' && m.bookId !== app.bookId)) {
      bookReady = (async () => applyBookState(await (await call('/state')).json()))();
      await bookReady;
    } else if (m.type === 'goto') {
      await bookReady;
      if (m.page) tool.goToPage(m.page, false);
      reportOpen();
    } else if (m.type === 'find') {
      await bookReady;
      const h = await tool.anchors.locate({ kind: 'text', quote: m.quote, page: m.page });
      await call('/report', { method: 'POST', body: JSON.stringify({ name: `found-${m.id}`, value: Boolean(h) }) });
    } else if (m.type === 'notes' || (m.type === 'hello' && m.rev !== app.rev)) {
      await bookReady;
      await refreshNotes();
      if (m.ai) announce(m.ai);
    }
  } catch (err) { console.error(err); }
};
