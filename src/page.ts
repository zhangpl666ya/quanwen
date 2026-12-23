// 圈问页面：左侧 PDF 书桌（pdf-tool.ts）+ 目录/标记抽屉，右侧问答流、切书与设置。
import './page.css';
import { marked } from 'marked';
import katex from 'marked-katex-extension';
import { activate, type OutlineNode, type PdfMode } from './pdf-tool';
import strings from './strings.json';

marked.use(katex({ throwOnError: false, nonStandard: true }));

const $ = <T extends HTMLElement>(q: string) => document.querySelector(q) as T;
const key = new URLSearchParams(location.search).get('k') ?? '';
const call = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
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
}
interface Mark { id: string; page: number; inner: any }
interface RecentBook { id: string; title: string; pdf: string; exists: boolean; page: number; count: number; openedAt: string }
interface Settings { model: string; effort: string; theme: 'light' | 'warm' | 'dark'; pdfInvert: boolean }
interface AppState {
  bookId: string | null;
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
let app: AppState = await (await call('/state')).json();
let items: Item[] = [];
let marks: Mark[] = [];
const off = new Set<string>();
const undos: Change[] = [];
const redos: Change[] = [];
const seen = new Set<number>();
let outline: OutlineNode[] = [];
let currentPage = 1;
let totalPages = 0;
let filterMode: 'all' | 'page' = 'all';
let searchQuery = '';
let busy = false;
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
const askText = $<HTMLTextAreaElement>('#ask-text');
const lightbox = $('#lightbox');
const lightboxImg = $<HTMLImageElement>('#lightbox-img');
const toastRoot = $('#toast-root');

// ── 工具函数 ──
let toastHideTimer: ReturnType<typeof setTimeout> | null = null;
let toastRemoveTimer: ReturnType<typeof setTimeout> | null = null;

function toast(msg: string) {
  if (toastHideTimer !== null) clearTimeout(toastHideTimer);
  if (toastRemoveTimer !== null) clearTimeout(toastRemoveTimer);
  toastHideTimer = null;
  toastRemoveTimer = null;

  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastRoot.replaceChildren(el);

  toastHideTimer = setTimeout(() => {
    toastHideTimer = null;
    el.classList.add('is-leaving');
    toastRemoveTimer = setTimeout(() => {
      toastRemoveTimer = null;
      el.remove();
    }, 200);
  }, 2000);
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

async function updateSettings(patch: Partial<Settings>) {
  app.settings = { ...app.settings, ...patch };
  applyTheme(app.settings);
  try {
    const r = await call('/settings', { method: 'POST', body: JSON.stringify(patch) });
    if (r.ok) {
      const data = await r.json();
      if (data.settings) { app.settings = data.settings; applyTheme(app.settings); }
    }
  } catch { /* ignore */ }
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
const anchors = () => [
  ...marks.map(m => ({ id: m.id, anchor: { kind: 'page', page: m.page, inner: m.inner }, by: 'owner' as const, audience: 'self' as const, version: 1 })),
  ...items.filter(i => i.anchor && !off.has(i.id)).map(i => ({ id: i.id, anchor: i.anchor, by: 'owner' as const, audience: 'ling' as const, version: 1, tag: tagOf(i), note: i.q })),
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

function change(c: Change, mode: 'new' | 'undo' | 'redo' = 'new') {
  const inv = inverseOf(c);
  if (mode === 'new') { undos.push(inv); redos.length = 0; }
  else if (mode === 'undo') redos.push(inv);
  else if (mode === 'redo') undos.push(inv);

  marks = [...marks.filter(m => !c.remove?.includes(m.id)), ...(c.add ?? [])];
  c.hide?.forEach(id => off.add(id));
  c.show?.forEach(id => off.delete(id));
  syncRingButtons();
  tool.setUndoState(undos.length > 0, redos.length > 0);
  renderMarksTab();

  unsaved.push(c);
  void saveMarks();
  return anchors();
}

// 标注一笔一笔按顺序送；没送成的留在队里，点“重试”或下次再画时一起补上
const unsaved: Change[] = [];
let savingMarks: Promise<boolean> | null = null;
function saveMarks(): Promise<boolean> {
  return savingMarks ??= (async () => {
    try {
      while (unsaved.length) {
        const body = JSON.stringify({ ...unsaved[0], bookId: app.bookId });
        // keepalive 的请求体不能超过 64 KB，长笔迹会直接被浏览器拒掉
        const r = await call('/marks', { method: 'POST', body, keepalive: body.length < 20000 });
        if (!r.ok) throw Object.assign(new Error((await r.text()) || String(r.status)), { refused: r.status < 500 });
        unsaved.shift();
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

function doUndo() {
  const c = undos.pop();
  if (!c) return;
  void tool.update({ anchors: change(c, 'undo') });
  toast('已撤销');
}
function doRedo() {
  const c = redos.pop();
  if (!c) return;
  void tool.update({ anchors: change(c, 'redo') });
  toast('已重做');
}

// ── 圈完浮出小框 ──
let mouse = { x: innerWidth * 0.4, y: innerHeight * 0.4 };
let settle: ((v: null) => void) | null = null;
let early: { id: string; anchor: any; crop: Promise<string | null> } | null = null;
let asking: { anchor: any; page: number; lookId: string } | null = null;
let justOpenedAsk = 0;

addEventListener('pointerup', e => { mouse = { x: e.clientX, y: e.clientY }; }, true);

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
  askText.value = '';
  askText.style.height = 'auto';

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

$('#cancel').onclick = () => closeAsk(true);
askForm.onsubmit = e => {
  e.preventDefault();
  const at = asking;
  const q = askText.value.trim() || '讲讲这里';
  closeAsk(false);
  if (at) void send(q, at.page, at.anchor, at.lookId);
};
$('#ask-chips').addEventListener('click', e => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-q]');
  if (!btn || !asking) return;
  askText.value = btn.dataset.q!;
  askForm.requestSubmit();
});
askText.addEventListener('input', () => autoGrow(askText, 120));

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
  mine: (page, inner) => change({ add: [{ id: crypto.randomUUID(), page, inner }] }, 'new'),
  erase: ids => change({
    remove: ids.filter(id => marks.some(m => m.id === id)),
    hide: ids.filter(id => items.some(i => i.id === id)),
  }, 'new'),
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
  onTagClick(id) {
    jumpToCard(id);
  },
  onTocToggle() {
    const nextOpen = tocDrawer.hidden;
    tocDrawer.hidden = !nextOpen;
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

function renderMarksTab() {
  tocMarksEl.replaceChildren();
  const rows: { page: number; type: 'qa' | 'self'; tag: string; text: string; id: string; anchor: any }[] = [];
  for (const i of items) {
    rows.push({ page: i.page, type: 'qa', tag: tagOf(i), text: i.q, id: i.id, anchor: i.anchor ?? { kind: 'page', page: i.page } });
  }
  const selfByPage = new Map<number, Mark[]>();
  for (const m of marks) {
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
    tocMarksEl.append(empty);
    return;
  }
  for (const r of rows) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mark-row';
    const badge = document.createElement('span');
    badge.className = `mark-badge${r.type === 'self' ? ' is-self' : ''}`;
    badge.textContent = r.tag;
    const txt = document.createElement('span');
    txt.className = 'mark-row-text';
    txt.textContent = r.text;
    const pg = document.createElement('span');
    pg.className = 'mark-row-page';
    pg.textContent = `P.${r.page}`;
    btn.append(badge, txt, pg);
    btn.onclick = () => {
      tool.anchors.reveal({ id: r.id, anchor: r.anchor, by: 'owner', audience: r.type === 'self' ? 'self' : 'ling', version: 1 });
      if (r.type === 'qa') jumpToCard(r.id);
    };
    tocMarksEl.append(btn);
  }
}

// ── 问答渲染与交互 ──
function enhanceCodeBlocks(container: HTMLElement) {
  for (const pre of container.querySelectorAll('pre')) {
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

function jumpToCard(id: string) {
  const card = listEl.querySelector<HTMLElement>(`article.qa-item[data-id="${CSS.escape(id)}"]`);
  if (!card) return;
  if (card.hidden) {
    filterMode = 'all';
    searchQuery = '';
    searchInput.value = '';
    applyFilters();
  }
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  card.classList.remove('is-highlight');
  void card.offsetWidth;
  card.classList.add('is-highlight');
}

function updateTagNumbers() {
  for (const item of items) {
    const card = listEl.querySelector<HTMLElement>(`article.qa-item[data-id="${CSS.escape(item.id)}"]`);
    const tag = card?.querySelector('.meta-tag');
    if (tag) tag.textContent = tagOf(item);
  }
}

function buildCard(i: Item): { el: HTMLElement; body: HTMLDivElement; cropHost: HTMLDivElement } {
  const el = document.createElement('article');
  el.className = 'qa-item';
  el.dataset.id = i.id;
  el.dataset.page = String(i.page);

  const revealThis = () => tool.anchors.reveal({
    id: i.id,
    anchor: i.anchor ?? { kind: 'page', page: i.page },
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
  delBtn.onclick = () => void removeItem(i, el);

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
  if (i.a) {
    body.innerHTML = marked.parse(i.a) as string;
    enhanceCodeBlocks(body);
  }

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

async function removeItem(item: Item, cardEl: HTMLElement) {
  const key = `del-${item.id}`;
  cardEl.classList.add('is-removing');
  try {
    if (answering?.id === item.id) await stopAnswer();
    const r = await call(`/items/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    if (!r.ok && r.status !== 404) throw new Error((await r.text()) || String(r.status)); // 404：磁盘上本来就没有
  } catch (e) {
    cardEl.classList.remove('is-removing');
    const why = e instanceof TypeError ? '连不上圈问的服务' : (e as Error).message;
    showWarn(key, `「${item.q.slice(0, 20)}」没删掉（${why}），它还在。`, ['重试', () => void removeItem(item, cardEl)], ['算了', () => clearWarn(key)]);
    return;
  }
  clearWarn(key);
  const idx = items.indexOf(item);
  if (idx >= 0) items.splice(idx, 1);
  off.delete(item.id);
  cardEl.remove();
  updateTagNumbers();
  updateFilterCounts();
  applyFilters();
  renderMarksTab();
  void tool.update({ anchors: anchors() });
  toast('已删除这条问答');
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
  for (const item of items) {
    const card = listEl.querySelector<HTMLElement>(`article.qa-item[data-id="${CSS.escape(item.id)}"]`);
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

// 回到底部按钮
qaScroll.addEventListener('scroll', () => {
  const dist = qaScroll.scrollHeight - qaScroll.scrollTop - qaScroll.clientHeight;
  toBottomBtn.hidden = dist < 180 || items.length === 0;
}, { passive: true });
toBottomBtn.onclick = () => qaScroll.scrollTo({ top: qaScroll.scrollHeight, behavior: 'smooth' });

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
  let error = '', kept = false, saved = false, raf = 0;
  cardEl.classList.remove('is-error');
  body.classList.remove('is-streaming');
  body.innerHTML = `<div class="thinking"><span class="thinking-dots"><i></i><i></i><i></i></span><span>正在看第 ${item.page} 页…</span></div>`;
  cardEl.scrollIntoView({ behavior: 'smooth', block: 'start' });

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
    const paint = () => {
      raf = 0;
      body.innerHTML = marked.parse(item.a) as string;
      body.classList.add('is-streaming');
    };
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
          raf ||= requestAnimationFrame(paint);
        }
        if (m.fresh) seen.clear();
        if (m.saved) {
          saved = true;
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
    if (raf) cancelAnimationFrame(raf);
    body.classList.remove('is-streaming');
    if (error && old.a) {
      Object.assign(item, old);
      error += '。原来的回答还在，没有动';
    } else if (error && !saved) item.partial = true;
    body.innerHTML = item.a ? marked.parse(item.a) as string : '';
    enhanceCodeBlocks(body);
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
  const item: Item = { id: crypto.randomUUID(), page, anchor, q, a: '' };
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
  moreText.style.height = 'auto';
  void send(q, currentPage, null);
};
moreText.addEventListener('input', () => autoGrow(moreText, 148));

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
      if (b.id === app.bookId || !(await readyToSwitch())) return;
      const r = await call('/switch-book', { method: 'POST', body: JSON.stringify({ id: b.id }) });
      const data = await r.json();
      if (r.ok && data.state) {
        await applyBookState(data.state);
        toast(`已切换到《${data.state.title}》`);
      } else {
        toast(data.error ?? '打不开这本书');
      }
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
    void updateSettings({ [settingKey]: val } as Partial<Settings>);
    if (settingKey === 'model') toast(`已切换模型：${btn.textContent}`);
    else if (settingKey === 'effort') toast(`思考深度：${btn.textContent}`);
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

/** 换书以前先把没存上的标注送完，不然就对不上书了 */
async function readyToSwitch() {
  if (!unsaved.length || await saveMarks()) return true;
  toast('还有标注没存上，存好了再换书');
  return false;
}

async function openBookFlow() {
  bookPop.hidden = true;
  if (!(await readyToSwitch())) return;
  if (app.canPickFile) {
    const r = await call('/open-book', { method: 'POST' });
    const data = await r.json();
    if (data.ok && data.state) {
      await applyBookState(data.state);
      toast(`已打开《${data.state.title}》`);
      return;
    }
    if (data.cancelled) return;
  }
  fileInput.value = '';
  fileInput.click();
}
openPdfBtn.onclick = () => void openBookFlow();
$('#welcome-open').onclick = () => void openBookFlow();

async function uploadPdfFile(file: File) {
  if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
    toast('请选择 PDF 文件');
    return;
  }
  if (!(await readyToSwitch())) return;
  toast(`正在打开《${file.name.replace(/\.pdf$/i, '')}》…`);
  try {
    const r = await call('/upload-book', {
      method: 'POST',
      headers: { 'content-type': 'application/pdf', 'x-filename': encodeURIComponent(file.name) },
      body: file,
    });
    const data = await r.json();
    if (r.ok && data.state) {
      await applyBookState(data.state);
      toast(`已打开《${data.state.title}》`);
    } else {
      toast(data.error ?? '打开 PDF 失败');
    }
  } catch (e) {
    toast(`打开失败：${(e as Error).message}`);
  }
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
  app = st;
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

  listEl.replaceChildren();
  for (const i of items) showItem(i);
  updateFilterCounts();
  applyFilters();
  renderOutlineTab();
  renderMarksTab();

  clearWarn();
  st.notices.forEach((text, n) => showWarn(`notice-${n}`, text, ['知道了', () => clearWarn(`notice-${n}`)]));
  if (!st.claudeAvailable) {
    showWarn('claude', '未检测到本机 Claude Code（claude 命令），PDF 阅读与标注仍可正常使用；问答需先安装并登录 Claude Code。', ['知道了', () => clearWarn('claude')]);
  }

  if (!st.bookId) {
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

  const bookRes = await call('/book');
  if (bookRes.ok) {
    await tool.update({ content: new Uint8Array(await bookRes.arrayBuffer()), anchors: anchors(), error: null });
  } else {
    await tool.update({ error: { summary: await bookRes.text() } });
  }

  if (items.length) listEl.lastElementChild?.scrollIntoView();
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

// ── 启动加载 & 保活 ──
await applyBookState(app);
new EventSource(`/alive?k=${encodeURIComponent(key)}`);
