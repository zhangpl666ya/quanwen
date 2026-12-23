// PDF 查看器：官方工具插件 official.tool-pdf（契约 10；《思想统领》第六章"轻做 · 文档工具 · PDF：按图片的方式圈画，也可选中文字；不改原件"）。
// 字节类、轻做、不交候选（清单不申请 write-candidate）：灵打开 PDF 只给只读这一挡（talk.ts），要改的地方写在回复里。
//   - pdf.js（pdfjs-dist 6.5.438，Apache-2.0）在后台线程里解析，一页一张画布；只画看得到的几页，离远了的放掉（大文件不占内存）。
//   - 每页上面一层 pdf.js 的文字层：能选中文字，选中了浮出书桌的"标注"（和文稿一样，锚点是 text）。
//   - "框一块""圈一圈"：在页面上拖，锚点是 page + region / stroke（点一下是 point），坐标 0–1 归一化（契约 7）。
//     画完交给书桌（host.point），书桌在松手的地方浮出"标注"：给灵还是自记、附一句话。
//   - 指着的地方都画在页面上：主人的实线、灵的虚线、自记的颜色；对话里引的原文（灵的 ⟦ ⟧、主人选中的字）按文字层的位置框出来。
import type * as Pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export const PDF_TOOL_ID = 'official.tool-pdf';

type Bytes = Uint8Array;
// region 的 shape（契约 7）：rect 框（默认）、ellipse 框内切的椭圆、circle 以框中心为圆心、宽的一半（按页宽）为半径的圆——灵画的记号用
type Inner = { kind: 'point'; x: number; y: number } | { kind: 'region'; x: number; y: number; w: number; h: number; shape?: 'rect' | 'ellipse' | 'circle' } | { kind: 'stroke'; points: [number, number][] };
type Anchor = { kind: string; [k: string]: unknown };
interface AnchorRef { id: string; anchor: Anchor; by: 'owner' | 'ling'; audience: 'ling' | 'self'; version: number; stale?: boolean; note?: string; tag?: string }
interface View {
  content: Bytes | null; readOnly: boolean;
  peek: { version: number; label: string } | null;
  anchors: AnchorRef[]; ling: 'absent' | 'idle' | 'working';
  error: { summary: string } | null; overflow: { bytes: number; max: number } | null;
}
export type PdfMode = 'ask' | 'mine' | 'erase' | 'select';
export interface OutlineNode { title: string; page: number | null; items: OutlineNode[] }

interface Host {
  t(key: string, vars?: Record<string, string | number>): string;
  point(anchor: Anchor, opts?: { audience?: 'ling' | 'self'; note?: string }): Promise<{ id: string } | null>;
  /** 标注笔画完一笔 / 橡皮碰到几处：记下来，马上交回新的一份记号（要同步，不然会闪一下） */
  mine(page: number, inner: Inner): AnchorRef[];
  /** gesture：橡皮从按下到抬起是同一个号，撤销时算一步 */
  erase(ids: string[], gesture: number): AnchorRef[];
  store: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<unknown> };
  onPageChange?(page: number, total: number): void;
  onModeChange?(mode: PdfMode): void;
  onTagClick?(id: string, at: { x: number; y: number }): void;
  onTocToggle?(): void;
  onUndo?(): void;
  onRedo?(): void;
  onOpen?(info: { numPages: number; outline: OutlineNode[] }): void;
}

// pdf.js 用到时才载入（书桌启动不背它）；附带的 CMap（中文 PDF 要）、标准字体、解码器由构建放在 out/shell/pdfjs/
let lib: Promise<typeof Pdfjs> | null = null;
const pdfjs = () => (lib ??= import('pdfjs-dist').then(m => { m.GlobalWorkerOptions.workerSrc = workerUrl; return m; }));
const asset = (dir: string) => new URL(`./pdfjs/${dir}/`, document.baseURI).href;

/** 文字层里的一段字在页面上的位置（0–1，左上角是 0, 0） */
interface Run { str: string; x0: number; y0: number; x1: number; y1: number }
interface Slot {
  n: number; w: number; h: number;              // 第几页；页面在缩放 1 时的大小（pt）
  el: HTMLDivElement; text: HTMLDivElement; svg: SVGSVGElement; tags: HTMLDivElement;
  canvas: HTMLCanvasElement | null; drawn: number; task: { cancel(): void } | null; layer: { cancel(): void } | null;
  /** 文字层排版时的比例（--total-scale-factor 就停在它上面）；宽度变了只给文字层一个 transform 缩放，不重排 */
  textScale?: number | null;
}
interface Hit { n: number; boxes: [number, number, number, number][] }
const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  toc: 'M3.5 5.5h13M3.5 10h9M3.5 14.5h11',
  ask: 'M10 3.5c4 0 7 2.6 7 6s-3 6-7 6c-.8 0-1.600-.1-2.300-.3L4 16.500l.9-2.900C3.700 12.500 3 11.100 3 9.500c0-3.400 3-6 7-6ZM8.300 8a1.800 1.800 0 1 1 2.600 1.600c-.6.3-.9.600-.9 1.100M10 12.600v.1',
  mine: 'M4 16l.8-3.400L13.200 4.200a1.600 1.600 0 0 1 2.300 0l.3.3a1.600 1.600 0 0 1 0 2.300L7.400 15.200 4 16ZM11.800 5.600l2.600 2.600',
  erase: 'M8 16.500 3.700 12.200a1.500 1.500 0 0 1 0-2.100l6-6a1.500 1.500 0 0 1 2.100 0l4.200 4.200a1.500 1.500 0 0 1 0 2.100L9.900 16.500H8ZM6.800 7l6.200 6.200M9.900 16.500H17',
  select: 'M7 3.500c1.500 0 3 .5 3 2v9c0 1.500-1.500 2-3 2M13 3.500c-1.500 0-3 .5-3 2M10 14.500c0 1.500 1.500 2 3 2M8 10h4',
  undo: 'M7.5 5 4 8.5 7.5 12M4.5 8.5h7a3.5 3.5 0 0 1 0 7H9',
  redo: 'M12.5 5 16 8.5 12.5 12M15.5 8.5h-7a3.5 3.5 0 0 0 0 7H11',
  prev: 'M12 5.5 7.5 10l4.5 4.5',
  next: 'M8 5.5 12.5 10 8 14.5',
};
import { simplify, MAX_POINTS } from './stroke';
const pct = (v: number) => Math.round(v * 100);
const clamp = (v: number) => Math.min(1, Math.max(0, v));
const strip = (s: string) => s.replace(/\s+/g, '');

export function activate(host: Host) {
  const t = (k: string, v?: Record<string, string | number>) => host.t(k, v);
  let el: HTMLElement | null = null;
  let root: HTMLDivElement | null = null;
  let pagesEl: HTMLDivElement | null = null;
  let note: HTMLDivElement | null = null;
  let bar: HTMLDivElement | null = null;
  let v: View | null = null;
  let doc: Pdfjs.PDFDocumentProxy | null = null;
  let shown: Bytes | null = null;
  let slots: Slot[] = [];
  let zoom = 1;
  let mode: PdfMode = 'select';
  let lastReportedPage = 0;
  let lastReportedTotal = 0;
  let pageInput: HTMLInputElement | null = null;
  let pageTotalEl: HTMLSpanElement | null = null;
  let prevBtn: HTMLButtonElement | null = null;
  let nextBtn: HTMLButtonElement | null = null;
  let undoBtn: HTMLButtonElement | null = null;
  let redoBtn: HTMLButtonElement | null = null;
  let tocBtn: HTMLButtonElement | null = null;
  let io: IntersectionObserver | null = null;
  let ro: ResizeObserver | null = null;
  const near = new Set<Slot>();
  let queue: Promise<unknown> = Promise.resolve();
  let gen = 0;
  /** 每页的字（describe、找原文用）：要用时才取，取过的留着 */
  const texts = new Map<number, Promise<Run[]>>();

  // ── 记住看到哪（主人 12-03：几百页的书换去别的文件再回来就从头开始）：第几页、那一页的什么高度、放多大，跟着这份文件存 ──
  interface Place { page: number; f: number; zoom: number }
  let place: Place | null = null;
  let asked: Promise<void> | null = null;
  let saving: ReturnType<typeof setTimeout> | null = null;
  let resizing: ReturnType<typeof setTimeout> | null = null;  // 宽度正在变：页面高矮跟着变，这时的滚动不是主人翻的
  const save = () => { if (saving) clearTimeout(saving); saving = null; if (place) void host.store.put('place', place).catch(e => console.error('PDF 查看器', e)); };
  /** 看的是哪一条线：工具条下沿再往下一点（同 pageNo） */
  const eyeLine = () => (bar?.getBoundingClientRect().bottom ?? 0) + 8;
  const atTop = () => {
    // 页从上到下排好的：折半找，几百页的书滚动时不用一页页量
    const y = eyeLine();
    let lo = 0, hi = slots.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (slots[mid].el.getBoundingClientRect().bottom > y) hi = mid; else lo = mid + 1; }
    return slots[lo];
  };
  function notePlace() {
    // 换走文件时页面先撤下来，滚动条会跳回 0：那不是主人翻的
    if (resizing || !root?.isConnected || !slots.length || !el?.clientHeight || v?.peek) return;
    const s = atTop()!, r = s.el.getBoundingClientRect();
    if (!r.height) return;
    place = { page: s.n, f: Math.round(clamp((eyeLine() - r.top) / r.height) * 1e4) / 1e4, zoom };
    if (saving) clearTimeout(saving);
    saving = setTimeout(save, 400);
  }
  function goPlace() {
    const pane = paneOf(), s = place && slots[Math.min(place.page, slots.length) - 1];
    if (!pane || !s || !place || !el?.clientHeight) return;
    // 滚下去以后工具条贴到顶上，那条线跟着动：再对一次
    for (let i = 0; i < 2; i++) {
      const r = s.el.getBoundingClientRect();
      pane.scrollTop += r.top + place.f * r.height - eyeLine();
    }
  }
  async function recall() {
    const p = await host.store.get('place').catch(() => null) as Partial<Place> | null;
    if (place || !p || ![p.page, p.f, p.zoom].every(x => typeof x === 'number' && Number.isFinite(x)) || p.page! < 1) return;
    place = { page: Math.floor(p.page!), f: clamp(p.f!), zoom: Math.min(4, Math.max(0.5, p.zoom!)) };
    zoom = place.zoom;
    zoomLabel();
  }

  const say = (text: string, cls = '') => { if (!note) return; note.textContent = text; note.className = `pdf-note ${cls}`; note.hidden = !text; };

  /** 这一栏多宽，页面就画多宽（不超过原大的 1.5 倍）；放大缩小在这个基础上乘 */
  const cssWidth = (s: Slot) => {
    const col = Math.max(200, (el?.clientWidth ?? 800) - 32);
    return Math.max(120, Math.round(Math.min(col, s.w * 1.5) * zoom));
  };

  function size(s: Slot) {
    const w = cssWidth(s);
    s.el.style.width = `${w}px`;
    s.el.style.height = `${Math.round((w * s.h) / s.w)}px`;
    s.el.style.setProperty('--pen', `${Math.max(1.2, w / 420)}px`);  // 笔迹粗细跟着页面放大缩小
    // 文字层按 --total-scale-factor 排（pdf.js 的字号、位置、层的大小都乘它）。有字的页宽度变了不改它：
    // 改它要让几百个透明字块按新字号重排（离屏量到一帧 22–27 ms，段 6½ 补丁），只给文字层一个 transform 缩放，
    // 不排版；字和画面照样对齐，选字照样能用（pdf-reflow 走查核对）
    const f = w / s.w;
    if (s.text.childElementCount && s.textScale) { const k = f / s.textScale; s.text.style.transform = Math.abs(k - 1) < 1e-4 ? '' : `scale(${k})`; }
    else { s.el.style.setProperty('--total-scale-factor', String(f)); if (s.textScale) { s.textScale = f; s.text.style.transform = ''; } }
  }

  async function runsOf(n: number): Promise<Run[]> {
    let p = texts.get(n);
    if (!p) {
      const d = doc!;
      p = (async () => {
        const page = await d.getPage(n);
        const vp = page.getViewport({ scale: 1 });
        const tc = await page.getTextContent();
        const out: Run[] = [];
        for (const it of tc.items) {
          if (!('str' in it) || !it.str) continue;
          const [e, f] = [it.transform[4], it.transform[5]];
          const h = it.height || Math.hypot(it.transform[2], it.transform[3]);
          const [ax, ay] = vp.convertToViewportPoint(e, f);
          const [bx, by] = vp.convertToViewportPoint(e + it.width, f + h);
          out.push({ str: it.str, x0: clamp(Math.min(ax, bx) / vp.width), y0: clamp(Math.min(ay, by) / vp.height), x1: clamp(Math.max(ax, bx) / vp.width), y1: clamp(Math.max(ay, by) / vp.height) });
        }
        return out;
      })();
      texts.set(n, p);
    }
    return p;
  }

  /** 引的原文：知道在哪一页就只认那一页（page），不知道才整本找 */
  const quoteKey = (a: Anchor) => `${a.page ?? ''}|${String(a.quote ?? '')}`;
  const quoteBusy = new Map<string, Promise<Hit | null>>();
  function locate(a: Anchor): Promise<Hit | null> {
    const k = quoteKey(a);
    let p = quoteBusy.get(k);
    if (!p) {
      const g = gen;
      p = findQuote(String(a.quote ?? ''), a.page ? Number(a.page) : undefined).then(h => { if (g === gen) quoteBoxes.set(k, h); return h; });
      quoteBusy.set(k, p);
    }
    return p;
  }

  /** 原文在哪一页、占哪几块（去掉空白再比：PDF 的字里空格、换行常常和选中的不一样） */
  async function findQuote(quote: string, only?: number): Promise<Hit | null> {
    const q = strip(quote);
    if (!q || !doc || (only && only > doc.numPages)) return null;
    for (let n = only ?? 1; n <= (only ?? doc.numPages); n++) {
      const runs = await runsOf(n).catch(() => [] as Run[]);
      const idx: [number, number][] = [];
      let all = '';
      runs.forEach((r, i) => { for (let k = 0; k < r.str.length; k++) if (!/\s/.test(r.str[k])) { all += r.str[k]; idx.push([i, k]); } });
      const at = all.indexOf(q);
      if (at < 0) continue;
      const boxes: [number, number, number, number][] = [];
      let i = at;
      while (i < at + q.length) {
        const [ri, k0] = idx[i];
        let j = i;
        while (j + 1 < at + q.length && idx[j + 1][0] === ri) j++;
        const r = runs[ri];
        const len = Math.max(1, r.str.length);
        const k1 = idx[j][1] + 1;
        boxes.push([r.x0 + ((r.x1 - r.x0) * k0) / len, r.y0, r.x0 + ((r.x1 - r.x0) * k1) / len, r.y1]);
        i = j + 1;
      }
      return { n, boxes };
    }
    return null;
  }

  /** 画布上的画是攒着、等到摆上屏幕那一帧才一次画出来的（Chromium 的 2D 画布先记录、用到时才栅格化）：一整页攒到最后，
   *  摆上去那一帧要多花 16–28 ms（离屏量的），关掉旁边一块、拖线松手后正好撞上，那一帧 50 ms（段 6½ 补丁）。
   *  所以 pdf.js 每画完一段，就在两帧之间单独一个任务里把这一段画出来（读一个像素逼它画），最后摆上去时已经没有攒着的了 */
  const flush = (c: HTMLCanvasElement) => { try { c.getContext('2d')?.getImageData(0, 0, 1, 1); } catch { /* 画布已经放掉了 */ } };
  const between = () => new Promise<void>(r => setTimeout(r, 0));

  /** 一页画到画布上（只画看得到的；缩放变了重画），文字层跟着 */
  async function draw(s: Slot) {
    const d = doc;
    if (!d) return;
    const w = cssWidth(s);
    if (s.drawn === w && s.canvas) return;
    const g = gen;
    const page = await d.getPage(s.n);
    // 只是宽度变了（拖线、拉窗口）：画布重画，文字层留着（它跟着 transform 缩放走，见 size），记号是按比例画的也不用重画
    const redraw = !!s.canvas && !!s.layer;
    if (g !== gen || !near.has(s)) return;
    const scale = w / s.w;
    const vp = page.getViewport({ scale });
    const dpr = window.devicePixelRatio || 1;
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width * dpr);
    c.height = Math.floor(vp.height * dpr);
    c.className = 'pdf-canvas';
    s.task?.cancel();
    const task = page.render({ canvas: c, viewport: vp, ...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}) });
    s.task = task;
    task.onContinue = (cont: () => void) => { setTimeout(() => { flush(c); cont(); }, 0); };
    try { await task.promise; } catch { return; } // 换了缩放、离远了：取消了
    await between(); flush(c);
    await new Promise(r => requestAnimationFrame(r));
    if (g !== gen || !near.has(s)) return;
    s.task = null;
    if (g !== gen || !near.has(s)) return;
    if (s.canvas) s.canvas.replaceWith(c); else s.el.prepend(c);
    s.canvas = c;
    s.drawn = w;
    if (redraw) return;
    // 文字层：透明的字叠在画上，能选中
    s.layer?.cancel();
    s.text.replaceChildren();
    s.el.style.setProperty('--total-scale-factor', String(scale));
    s.text.style.transform = ''; s.textScale = scale;
    const { TextLayer } = await pdfjs();
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: s.text, viewport: vp });
    s.layer = layer;
    await layer.render().catch(() => {});
    paintMarks(s);
  }

  /** 离远了：画布和文字层放掉，只留一个一样大的空页 */
  function drop(s: Slot) {
    s.task?.cancel(); s.task = null;
    s.layer?.cancel(); s.layer = null;
    if (s.canvas) { s.canvas.width = 0; s.canvas.remove(); s.canvas = null; }
    s.text.replaceChildren(); s.svg.replaceChildren(); s.tags.replaceChildren();
    s.drawn = 0;
    s.textScale = null; s.text.style.transform = '';
    s.el.style.setProperty('--total-scale-factor', String(cssWidth(s) / s.w));
  }

  /** 宽度变了（拖线、拉窗口、放大缩小）：页面框和文字层马上跟上（只改样式，画布先拉伸着显示），
   *  画布按新宽度重画放到后面、一页一页来，不在拖动、动效的那几帧里做（第二棒量到松手后一帧 83–100 ms，段 6½ 第三棒改） */
  let redrawQ: Slot[] = [];
  let redrawing = false;
  const idle = (f: () => void) => { const w = window as unknown as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }; if (w.requestIdleCallback) w.requestIdleCallback(f, { timeout: 600 }); else setTimeout(f, 60); };
  function pump() {
    if (redrawing) return;
    const s = redrawQ.shift();
    if (!s) return;
    redrawing = true;
    idle(() => { requestAnimationFrame(() => { void (near.has(s) ? draw(s) : Promise.resolve()).finally(() => { redrawing = false; pump(); }); }); });
  }
  function relayout(now = false) {
    for (const s of slots) size(s);
    if (now) { for (const s of near) void draw(s); }
    else {
      // 缩小：画布比要的大，先接着用（缩着看不糊），也排进去慢慢重画（省内存）；放大：拉伸着先顶着，排进去重画清楚
      const visible = [...near].sort((a, b) => Math.abs(a.el.getBoundingClientRect().top) - Math.abs(b.el.getBoundingClientRect().top));
      redrawQ = visible.filter(s => s.canvas && s.drawn !== cssWidth(s));
      for (const s of near) if (!s.canvas) void draw(s);
      pump();
    }
    zoomLabel();
  }

  // ── 指着的地方：画在每一页上 ──
  const pending = new Map<number, Inner>();   // 刚画完、还在等主人在"标注"里决定的那一处
  const quoteBoxes = new Map<string, Hit | null>();

  function shape(svg: SVGSVGElement, inner: Inner | null, cls: string) {
    if (!inner) return null;
    let node: SVGElement;
    const ratio = () => { const s = svg.parentElement as HTMLElement; return s.clientWidth / Math.max(1, s.clientHeight); };
    if (inner.kind === 'region' && (inner.shape === 'ellipse' || inner.shape === 'circle')) {
      node = document.createElementNS(SVG, 'ellipse');
      const rx = inner.w / 2;
      node.setAttribute('cx', String(inner.x + rx)); node.setAttribute('cy', String(inner.y + inner.h / 2));
      node.setAttribute('rx', String(rx)); node.setAttribute('ry', String(inner.shape === 'circle' ? rx * ratio() : inner.h / 2));
    } else if (inner.kind === 'region') {
      node = document.createElementNS(SVG, 'rect');
      node.setAttribute('x', String(inner.x)); node.setAttribute('y', String(inner.y));
      node.setAttribute('width', String(inner.w)); node.setAttribute('height', String(inner.h));
    } else if (inner.kind === 'stroke') {
      // 过每两点的中点走曲线：手画的线不起棱角
      const p = inner.points, mid = (i: number) => `${(p[i][0] + p[i + 1][0]) / 2} ${(p[i][1] + p[i + 1][1]) / 2}`;
      let d = `M${p[0].join(' ')}`;
      if (p.length > 2) { d += `L${mid(0)}`; for (let i = 1; i < p.length - 1; i++) d += `Q${p[i].join(' ')} ${mid(i)}`; }
      node = document.createElementNS(SVG, 'path');
      node.setAttribute('d', `${d}L${p[p.length - 1].join(' ')}`);
    } else {
      node = document.createElementNS(SVG, 'ellipse');
      // 点在页面上画成一个小圆（页面不是正方形：横竖半径按宽高比换算）
      node.setAttribute('cx', String(inner.x)); node.setAttribute('cy', String(inner.y));
      const rad = cls.includes('is-self') ? 0.002 : 0.012;
      node.setAttribute('rx', String(rad)); node.setAttribute('ry', String(rad * ratio()));
      node.dataset.dot = '1';
    }
    node.setAttribute('class', `pdf-m ${cls}`);
    node.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.append(node);
    return node;
  }

  const innerOf = (a: Anchor): Inner | null => (a.kind === 'page' && a.inner && typeof a.inner === 'object' ? (a.inner as Inner) : null);
  const clsOf = (r: AnchorRef) => (r.audience === 'self' ? 'is-self' : r.by === 'ling' ? 'is-ling' : 'is-owner') + (r.stale ? ' is-stale' : '');
  const boxOf = (inner: Inner): [number, number, number, number] => {
    if (inner.kind === 'region' && inner.shape === 'circle') { const cy = inner.y + inner.h / 2, r = (inner.w / 2) * ((slots[0]?.w ?? 1) / (slots[0]?.h ?? 1)); return [inner.x, cy - r, inner.x + inner.w, cy + r]; }
    if (inner.kind === 'region') return [inner.x, inner.y, inner.x + inner.w, inner.y + inner.h];
    if (inner.kind === 'stroke') { const xs = inner.points.map(p => p[0]), ys = inner.points.map(p => p[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }
    return [inner.x, inner.y, inner.x, inner.y];
  };

  function tag(s: Slot, x: number, y: number, label: string, cls: string, id?: string, title?: string) {
    const d = document.createElement('div');
    d.className = `pdf-tag ${cls}${x > 0.82 ? ' is-left' : ''}${id && host.onTagClick ? ' is-clickable' : ''}`;
    d.style.left = `${pct(x)}%`;
    d.style.top = `${pct(y)}%`;
    d.textContent = label;
    if (title) d.title = title;
    if (id && host.onTagClick) {
      d.dataset.id = id;
      d.addEventListener('pointerdown', e => { if (mode !== 'erase') e.stopPropagation(); });
      d.addEventListener('click', e => {
        if (mode === 'erase') return;
        e.stopPropagation();
        host.onTagClick?.(id, { x: e.clientX, y: e.clientY });
      });
    }
    s.tags.append(d);
  }

  function paintMarks(s: Slot) {
    s.svg.replaceChildren();
    s.tags.replaceChildren();
    s.el.classList.remove('is-pointed');
    if (!v) return;
    for (const r of v.anchors) {
      const a = r.anchor;
      if (a.kind === 'page' && Number(a.page) === s.n) {
        const inner = innerOf(a);
        if (!inner) { s.el.classList.add('is-pointed'); continue; }
        const node = shape(s.svg, inner, clsOf(r));
        if (node) node.dataset.k = JSON.stringify(inner);
        if (node && r.note) { const tt = document.createElementNS(SVG, 'title'); tt.textContent = r.note; node.append(tt); }
        // 标签挂在记号的右上角外面，不压住记号里、记号上面的字
        const [, y0, x1] = boxOf(inner);
        if (r.tag) tag(s, x1, y0, r.tag, clsOf(r), r.id, r.note ? `#${r.tag} ${r.note}（点击定位到问答）` : undefined);
      } else if (a.kind === 'text') {
        const q = quoteKey(a);
        const hit = quoteBoxes.get(q);
        if (hit === undefined) { if (!a.page || Number(a.page) === s.n) void locate(a).then(h => { const ss = slots[(h?.n ?? Number(a.page ?? 0)) - 1]; if (ss && near.has(ss)) paintMarks(ss); }); continue; }
        if (!hit && a.page && Number(a.page) === s.n && r.tag) tag(s, 0.86, 0.03, r.tag, clsOf(r), r.id, r.note); // 这一页没找到原文：标签放在页角，不让它没影
        if (!hit || hit.n !== s.n) continue;
        for (const [x0, y0, x1, y1] of hit.boxes) {
          const node = shape(s.svg, { kind: 'region', x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, `${clsOf(r)} is-text`);
          if (node) node.dataset.q = q;
        }
        if (r.tag) tag(s, hit.boxes[0][2], hit.boxes[0][1], r.tag, clsOf(r), r.id, r.note ? `#${r.tag} ${r.note}（点击定位到问答）` : undefined);
      }
    }
    flashIn(s);
    const p = pending.get(s.n);
    if (p) shape(s.svg, p, 'is-owner is-pending');
  }
  const paintAll = () => { for (const s of near) paintMarks(s); };

  // ── 主人用笔在页面上画：点一下是一个点，拖着画是一笔（圈起来、划一道、打个勾都行） ──
  let drawing: { s: Slot; start: [number, number]; pts: [number, number][]; node: SVGElement | null; moved: boolean } | null = null;
  const posIn = (s: Slot, e: PointerEvent): [number, number] => {
    const r = s.el.getBoundingClientRect();
    return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
  };
  const innerNow = (d: NonNullable<typeof drawing>): Inner => {
    if (!d.moved) return { kind: 'point', x: d.start[0], y: d.start[1] };
    // 交给灵的锚点不超过 4 KB（契约 2）：手画一圈动辄几百个点，原来照存，圈一块再"给灵"就发不出去（主人试用问题 2）。
    // 先按页面上 1.5 像素的误差化简，还多就均匀抽到 MAX_POINTS 个；坐标留 4 位小数
    const r = d.s.el.getBoundingClientRect();
    const tol = mode === 'mine' ? 0.4 : 1.5;  // 自己写的字要留住笔锋
    let pts = simplify(d.pts, tol / Math.max(1, r.width), tol / Math.max(1, r.height));
    if (mode !== 'mine' && pts.length > MAX_POINTS) { const k = Math.ceil(pts.length / MAX_POINTS); const all = pts; pts = all.filter((_, i) => i % k === 0 || i === all.length - 1); }
    return { kind: 'stroke', points: pts.map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]) };
  };

  // ── 橡皮：碰到哪个记号就擦哪个（自己的标注、问过的圈都行） ──
  let gesture = 0;
  let rubbing: { s: Slot; at: [number, number] } | null = null;
  function touched(s: Slot, x: number, y: number): string[] {
    const W = s.el.clientWidth, H = s.el.clientHeight, reach = 9, px = x * W, py = y * H;
    const toSeg = (a: [number, number], b: [number, number]) => {
      const ax = a[0] * W, ay = a[1] * H, dx = b[0] * W - ax, dy = b[1] * H - ay, l = dx * dx + dy * dy;
      const u = l ? clamp(((px - ax) * dx + (py - ay) * dy) / l) : 0;
      return Math.hypot(px - ax - u * dx, py - ay - u * dy);
    };
    const inBox = ([a, b, c, d]: [number, number, number, number]) => px >= a * W - reach && px <= c * W + reach && py >= b * H - reach && py <= d * H + reach;
    return (v?.anchors ?? []).filter(r => {
      if (r.anchor.kind === 'text') { const h = quoteBoxes.get(quoteKey(r.anchor)); return !!h && h.n === s.n && h.boxes.some(inBox); }
      const inner = r.anchor.kind === 'page' && Number(r.anchor.page) === s.n ? innerOf(r.anchor) : null;
      if (!inner) return false;
      if (inner.kind !== 'stroke') return inBox(boxOf(inner));
      return inner.points.some((p, i) => toSeg(p, inner.points[i + 1] ?? p) <= reach);
    }).map(r => r.id);
  }
  function rub(to: [number, number]) {
    const { s, at } = rubbing!, W = s.el.clientWidth, H = s.el.clientHeight;
    const n = Math.max(1, Math.ceil(Math.hypot((to[0] - at[0]) * W, (to[1] - at[1]) * H) / 6));  // 划得快也不漏
    const ids = new Set<string>();
    for (let i = 1; i <= n; i++) for (const id of touched(s, at[0] + ((to[0] - at[0]) * i) / n, at[1] + ((to[1] - at[1]) * i) / n)) ids.add(id);
    rubbing!.at = to;
    if (ids.size && v) { v = { ...v, anchors: host.erase([...ids], gesture) }; paintAll(); }
  }

  function onDown(e: PointerEvent) {
    if (mode === 'select' || e.button !== 0 || !v || v.peek) return;
    const pageEl = (e.target as HTMLElement).closest('.pdf-page') as HTMLElement | null;
    const s = slots.find(x => x.el === pageEl);
    if (!s) return;
    e.preventDefault();
    s.el.setPointerCapture(e.pointerId);
    const p = posIn(s, e);
    if (mode === 'erase') { gesture++; rubbing = { s, at: p }; rub(p); return; }
    drawing = { s, start: p, pts: [p], node: null, moved: false };
  }
  function onMove(e: PointerEvent) {
    if (rubbing) return rub(posIn(rubbing.s, e));
    const d = drawing;
    if (!d) return;
    const r = d.s.el.getBoundingClientRect(), [gap, start] = mode === 'mine' ? [1, 2] : [2, 4];
    const all = e.getCoalescedEvents?.() ?? [];
    for (const one of all.length ? all : [e]) {
      const p = posIn(d.s, one), last = d.pts.at(-1)!;
      if (Math.hypot((p[0] - last[0]) * r.width, (p[1] - last[1]) * r.height) < gap) continue;
      d.pts.push(p);
      if (!d.moved && Math.hypot((p[0] - d.start[0]) * r.width, (p[1] - d.start[1]) * r.height) >= start) d.moved = true;
    }
    d.node?.remove();
    d.node = d.moved ? shape(d.s.svg, innerNow(d), mode === 'mine' ? 'is-self' : 'is-owner is-pending') : null;
  }
  async function onUp() {
    rubbing = null;
    const d = drawing;
    if (!d) return;
    drawing = null;
    d.node?.remove();
    const inner = innerNow(d);
    if (mode === 'mine') { if (v) { v = { ...v, anchors: host.mine(d.s.n, inner) }; paintMarks(d.s); } return; }
    pending.set(d.s.n, inner);
    paintMarks(d.s);
    try { await host.point({ kind: 'page', page: d.s.n, inner }); } catch (err) { console.error('PDF 查看器', err); }
    if (pending.get(d.s.n) === inner) pending.delete(d.s.n);  // 同一页又圈了一处：新的那一处留着
    paintMarks(d.s);
  }

  function setMode(m: PdfMode) {
    mode = m;
    root?.classList.toggle('is-draw', m !== 'select');
    root?.classList.toggle('is-erase', m === 'erase');
    for (const b of bar?.querySelectorAll<HTMLButtonElement>('[data-mode]') ?? []) { b.classList.toggle('is-on', b.dataset.mode === m); b.setAttribute('aria-pressed', String(b.dataset.mode === m)); }
    wideHint();
    host.onModeChange?.(m);
  }
  const zoomLabel = () => { const z = bar?.querySelector('.pdf-zoom-n'); if (z) z.textContent = `${Math.round(zoom * 100)}%`; wideHint(); };
  const paneOf = () => (el?.closest('.dt-doc') as HTMLElement | null) ?? null;
  /** 换倍数，并让 (x, y) 这一点（屏幕坐标）下面的那一处页面在换完以后还在 (x, y) 下面。
   *  页面窄于一栏时居中、宽了靠左（styles.css 的 safe center），不能简单按比例乘 scrollLeft：记下指针落在哪一页的什么比例，排好以后把那一点挪回指针下 */
  function zoomAt(to: number, x: number, y: number, now = false) {
    const pane = paneOf();
    const s = slots.find(q => { const r = q.el.getBoundingClientRect(); return y >= r.top - 8 && y <= r.bottom + 8; }) ?? null;
    const r0 = s?.el.getBoundingClientRect();
    const fx = r0 ? (x - r0.left) / r0.width : 0, fy = r0 ? (y - r0.top) / r0.height : 0;
    zoom = to;
    relayout(now);
    if (!pane || !s) return;
    const r1 = s.el.getBoundingClientRect();
    pane.scrollLeft += r1.left + fx * r1.width - x;
    pane.scrollTop += r1.top + fy * r1.height - y;
    notePlace();  // 在最顶上缩放可以一点不滚
  }
  const setZoom = (z: number) => {
    const to = Math.min(4, Math.max(0.5, Math.round(z * 100) / 100));
    const pr = paneOf()?.getBoundingClientRect();
    if (pr) zoomAt(to, pr.left + pr.width / 2, pr.top + pr.height / 2, true); else { zoom = to; relayout(true); }
  };
  /** 看得见的那一栏多宽、窗格左内边距多少：顶上工具条横着走时贴住用（styles.css 的 --pdf-col / --pdf-left） */
  function measure() {
    const pane = paneOf();
    if (!root || !el) return;
    root.style.setProperty('--pdf-col', `${el.clientWidth}px`);
    root.style.setProperty('--pdf-left', pane ? getComputedStyle(pane).paddingLeft : '0px');
  }
  /** 放大到比这一栏宽时，提示里加一句怎么横着走（不另加元素，用工具条上原来那一行提示） */
  function wideHint() {
    if (!paneOf()) return;
    // 宽不宽按页面算（不按 scrollWidth：右边补的那一点内边距会让它一直以为宽）
    const wide = !!el && slots.some(s => cssWidth(s) > el!.clientWidth);
    root?.classList.toggle('is-wide', wide);
  }

  // ── 横着走（段 7½）：放大后按住空格拖、按住滚轮键拖，页面跟着手走；横向滚轮、触控板两指横扫、Shift + 滚轮由窗格自己滚 ──
  let space = false, hover = false;
  let pan: { id: number; x: number; y: number; left: number; top: number } | null = null;
  const editable = (n: EventTarget | null) => n instanceof HTMLElement && (n.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName));
  function onKey(e: KeyboardEvent) {
    if ((e.code !== 'Space' && e.key !== ' ') || !root?.isConnected) return;
    if (e.type === 'keydown') {
      if (editable(e.target)) return;
      // 指针在 PDF 上时空格不再往下翻一屏（也不去按焦点所在的按钮）
      if (hover) e.preventDefault();
      if (!space) { space = true; root.classList.add('is-grab'); }
    } else if (space) { space = false; root.classList.remove('is-grab'); }
  }
  function onPanDown(e: PointerEvent) {
    if (!(e.button === 1 || (e.button === 0 && space))) return;
    const pane = paneOf();
    if (!pane || !root) return;
    e.preventDefault(); e.stopPropagation();
    getSelection()?.removeAllRanges();
    pan = { id: e.pointerId, x: e.clientX, y: e.clientY, left: pane.scrollLeft, top: pane.scrollTop };
    root.setPointerCapture(e.pointerId);
    root.classList.add('is-panning');
  }
  function onPanMove(e: PointerEvent) {
    if (!pan || e.pointerId !== pan.id) return;
    const pane = paneOf();
    if (!pane) return;
    e.preventDefault(); e.stopPropagation();
    pane.scrollLeft = pan.left - (e.clientX - pan.x);
    pane.scrollTop = pan.top - (e.clientY - pan.y);
  }
  function onPanUp(e: PointerEvent) {
    if (!pan || e.pointerId !== pan.id) return;
    e.stopPropagation();
    pan = null;
    root?.classList.remove('is-panning');
    if (root?.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId);
  }
  /** 滚轮键按下去 Chromium 默认是"自动滚动"（一个四向箭头，跟着鼠标漂）：PDF 里换成拖着走 */
  const noAutoScroll = (e: MouseEvent) => { if (e.button === 1) e.preventDefault(); };
  /** 按着空格切出了窗口：松开没收到，别一直停在"拖着走" */
  const onBlur = () => { space = false; root?.classList.remove('is-grab'); };
  // Ctrl + 滚轮、触控板捏合（Chromium 把捏合报成带 ctrlKey 的滚轮）：以指针所在处为中心放大缩小（主人试用问题 1：
  // 按住 Ctrl 滚滚轮没反应，以为没有放大缩小）。一帧最多换一次；页面框马上跟上（只改样式），画布空闲时再一页页重画清楚（同拉宽窗口那条路，连续帧 ≤ 33 ms）。
  // 记号、圈画都按页面的比例存（0–1），放大缩小以后照样落在原处
  let wheelTo: number | null = null, wheelAt = { x: 0, y: 0 }, wheelRaf = 0;
  function onWheel(e: WheelEvent) {
    if (!e.ctrlKey || !doc) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    wheelTo = Math.min(4, Math.max(0.5, (wheelTo ?? zoom) * Math.exp(-dy * 0.0015)));
    wheelAt = { x: e.clientX, y: e.clientY };
    if (!wheelRaf) wheelRaf = requestAnimationFrame(applyWheel);
  }
  function applyWheel() {
    wheelRaf = 0;
    if (wheelTo == null) return;
    const pane = el?.closest('.dt-doc') as HTMLElement | null;
    const to = Math.round(wheelTo * 100) / 100;
    wheelTo = null;
    if (Math.abs(to - zoom) < 0.005) return;
    if (!pane) { zoom = to; relayout(); return; }
    zoomAt(to, wheelAt.x, wheelAt.y);
  }

  function goToPage(n: number, smooth = true) {
    if (!slots.length) return;
    const clamped = Math.min(slots.length, Math.max(1, Math.floor(n)));
    const s = slots[clamped - 1];
    const pane = paneOf();
    if (!pane || !s) return;
    const r = s.el.getBoundingClientRect();
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    pane.scrollTo({ top: pane.scrollTop + r.top - eyeLine(), behavior: smooth && !reduce ? 'smooth' : 'auto' });
  }

  function makeBar() {
    const b = document.createElement('div');
    b.className = 'pdf-bar';

    const iconBtn = (icon: keyof typeof ICONS, title: string, cls: string, f: () => void) => {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = cls;
      x.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${ICONS[icon]}"/></svg>`;
      x.title = title;
      x.setAttribute('aria-label', title);
      x.addEventListener('click', f);
      return x;
    };

    const group = document.createElement('div');
    group.className = 'pdf-group';

    if (host.onTocToggle) {
      tocBtn = iconBtn('toc', t('pdf.toc'), 'bar-icon', () => host.onTocToggle?.());
      group.append(tocBtn);
      const sep0 = document.createElement('span'); sep0.className = 'bar-sep';
      group.append(sep0);
    }

    const seg = document.createElement('div');
    seg.className = 'seg-mini';
    for (const m of ['ask', 'mine', 'erase', 'select'] as const) {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'seg-btn';
      x.dataset.mode = m;
      x.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${ICONS[m]}"/></svg><span>${t(`pdf.mode.${m}`)}</span>`;
      x.title = t(`pdf.hint.${m}`);
      x.addEventListener('click', () => setMode(m));
      seg.append(x);
    }
    group.append(seg);

    if (host.onUndo || host.onRedo) {
      const sep1 = document.createElement('span'); sep1.className = 'bar-sep';
      const hist = document.createElement('div'); hist.className = 'pdf-hist';
      undoBtn = iconBtn('undo', t('pdf.undo'), 'bar-icon', () => host.onUndo?.());
      redoBtn = iconBtn('redo', t('pdf.redo'), 'bar-icon', () => host.onRedo?.());
      undoBtn.disabled = true;
      redoBtn.disabled = true;
      hist.append(undoBtn, redoBtn);
      group.append(sep1, hist);
    }

    const sep2 = document.createElement('span'); sep2.className = 'bar-sep';
    const pageWrap = document.createElement('div');
    pageWrap.className = 'pdf-pageno';
    prevBtn = iconBtn('prev', t('pdf.prev'), 'bar-icon bar-icon-sm', () => goToPage((atTop()?.n ?? 1) - 1));
    nextBtn = iconBtn('next', t('pdf.next'), 'bar-icon bar-icon-sm', () => goToPage((atTop()?.n ?? 1) + 1));
    pageInput = document.createElement('input');
    pageInput.type = 'text';
    pageInput.inputMode = 'numeric';
    pageInput.className = 'pdf-page-input';
    pageInput.title = t('pdf.jump');
    pageInput.setAttribute('aria-label', t('pdf.jump'));
    pageInput.addEventListener('focus', () => pageInput?.select());
    pageInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        const val = parseInt(pageInput!.value, 10);
        if (Number.isFinite(val)) goToPage(val);
        else pageNo();
        pageInput!.blur();
      } else if (e.key === 'Escape') {
        pageNo();
        pageInput!.blur();
      }
    });
    pageInput.addEventListener('blur', () => pageNo());
    pageTotalEl = document.createElement('span');
    pageTotalEl.className = 'pdf-page-total';
    pageWrap.append(prevBtn, pageInput, pageTotalEl, nextBtn);

    const sep3 = document.createElement('span'); sep3.className = 'bar-sep';
    const zoomBox = document.createElement('div');
    zoomBox.className = 'pdf-zoom';
    const btn = (label: string, title: string, f: () => void) => { const x = document.createElement('button'); x.type = 'button'; x.className = 'btn btn-quiet'; x.textContent = label; x.title = title; x.setAttribute('aria-label', title); x.addEventListener('click', f); return x; };
    const n = document.createElement('button');
    n.type = 'button';
    n.className = 'btn btn-quiet pdf-zoom-n';
    n.title = t('pdf.zoom.fit');
    n.addEventListener('click', () => setZoom(1));
    zoomBox.append(btn('−', t('pdf.zoom.out'), () => setZoom(zoom / 1.25)), n, btn('+', t('pdf.zoom.in'), () => setZoom(zoom * 1.25)));

    group.append(sep2, pageWrap, sep3, zoomBox);
    b.append(group);
    return b;
  }

  /** 现在看到第几页（顶上那一页） */
  function pageNo() {
    if (!slots.length) {
      if (pageInput) pageInput.value = '';
      if (pageTotalEl) pageTotalEl.textContent = '';
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;
      return;
    }
    const cur = atTop()!;
    if (pageInput && document.activeElement !== pageInput) pageInput.value = String(cur.n);
    if (pageTotalEl) pageTotalEl.textContent = `/ ${slots.length}`;
    if (prevBtn) prevBtn.disabled = cur.n <= 1;
    if (nextBtn) nextBtn.disabled = cur.n >= slots.length;
    if (cur.n !== lastReportedPage || slots.length !== lastReportedTotal) {
      lastReportedPage = cur.n;
      lastReportedTotal = slots.length;
      host.onPageChange?.(cur.n, slots.length);
    }
  }

  async function resolveOutline(d: Pdfjs.PDFDocumentProxy): Promise<OutlineNode[]> {
    const raw = await d.getOutline().catch(() => null);
    if (!raw?.length) return [];
    const pageOfDest = async (dest: unknown): Promise<number | null> => {
      try {
        const arr = typeof dest === 'string' ? await d.getDestination(dest) : Array.isArray(dest) ? dest : null;
        if (!arr || !arr[0]) return null;
        if (typeof arr[0] === 'number') return arr[0] + 1;
        const idx = await d.getPageIndex(arr[0]);
        return idx + 1;
      } catch { return null; }
    };
    const walk = async (list: any[]): Promise<OutlineNode[]> => {
      const out: OutlineNode[] = [];
      for (const it of list) {
        const page = it.dest ? await pageOfDest(it.dest) : null;
        const items = it.items?.length ? await walk(it.items) : [];
        out.push({ title: String(it.title ?? '').trim() || '未命名章节', page, items });
      }
      return out;
    };
    return walk(raw);
  }

  async function open(bytes: Bytes) {
    const g = ++gen;
    io?.disconnect();
    near.clear();
    for (const s of slots) drop(s);
    slots = [];
    texts.clear();
    quoteBoxes.clear();
    quoteBusy.clear();
    pagesEl!.replaceChildren();
    const old = doc;
    doc = null;
    void old?.loadingTask.destroy();
    if (bytes.byteLength === 0) { say(t('pdf.empty')); return; }
    say(t('pdf.loading'));
    const lib = await pdfjs();
    let d: Pdfjs.PDFDocumentProxy;
    try {
      // 字节要复制一份交给后台线程（它会拿走那块内存）
      d = await lib.getDocument({
        data: new Uint8Array(bytes), cMapUrl: asset('cmaps'), cMapPacked: true, standardFontDataUrl: asset('standard_fonts'), wasmUrl: asset('wasm'), iccUrl: asset('iccs'),
        enableXfa: false,
      }).promise;
    } catch (e) {
      if (g !== gen) return;
      const name = (e as Error)?.name;
      say(name === 'PasswordException' ? t('pdf.password') : t('pdf.broken', { msg: String((e as Error)?.message ?? e).slice(0, 120) }), 'is-error');
      return;
    }
    await (asked ??= recall());
    if (g !== gen) { void d.loadingTask.destroy(); return; }
    doc = d;
    const first = (await d.getPage(1)).getViewport({ scale: 1 });
    if (g !== gen) return;
    io = new IntersectionObserver(es => {
      for (const e of es) {
        const s = slots[Number((e.target as HTMLElement).dataset.page) - 1];
        if (s?.el !== e.target) continue;
        if (e.isIntersecting) { near.add(s); void draw(s); } else { near.delete(s); drop(s); }
      }
      pageNo();
    }, { rootMargin: '150% 0px' });
    // 先在外面摆好再一次放上去：边放边量栏宽，每放一页都要把前面的全部重排，500 页要卡 80 多毫秒
    const all = document.createDocumentFragment();
    for (let n = 1; n <= d.numPages; n++) {
      const el2 = document.createElement('div');
      el2.className = 'pdf-page';
      el2.dataset.page = String(n);
      const text = document.createElement('div');
      text.className = 'textLayer';
      const svg = document.createElementNS(SVG, 'svg');
      svg.setAttribute('class', 'pdf-marks');
      svg.setAttribute('viewBox', '0 0 1 1');
      svg.setAttribute('preserveAspectRatio', 'none');
      const tags = document.createElement('div');
      tags.className = 'pdf-tags';
      el2.append(text, svg, tags);
      const s: Slot = { n, w: first.width, h: first.height, el: el2, text, svg, tags, canvas: null, drawn: 0, task: null, layer: null };
      size(s);
      slots.push(s);
      all.append(el2);
    }
    pagesEl!.append(all);
    for (const s of slots) io.observe(s.el);
    say(v?.peek ? t('pdf.peek', { label: v.peek.label }) : '');
    goPlace();
    pageNo();
    if (host.onOpen) {
      void resolveOutline(d).then(outline => { if (g === gen) host.onOpen?.({ numPages: d.numPages, outline }); });
    }
    // 每页的真实大小（页和页可以不一样大）：在后台一页页取，取到了改占位
    void (async () => {
      for (const s of slots) {
        if (g !== gen) return;
        const vp = (await d.getPage(s.n)).getViewport({ scale: 1 });
        if (g !== gen) return;
        if (vp.width !== s.w || vp.height !== s.h) { s.w = vp.width; s.h = vp.height; size(s); s.drawn = 0; if (near.has(s)) void draw(s); }
      }
    })();
  }

  async function render() {
    if (!el || !pagesEl || !v) return;
    root?.classList.toggle('is-peek', !!v.peek);
    if (v.peek && mode !== 'select') setMode('select');
    if (v.error) { await reset(); say(v.error.summary, 'is-error'); return; }
    if (v.overflow) { await reset(); say(t('pdf.overflow', { size: mb(v.overflow.bytes), max: mb(v.overflow.max) })); return; }
    if (v.content == null) { await reset(); say(''); return; }  // 正在读：书桌那一层说过了
    if (v.content !== shown) { shown = v.content; await open(v.content); }
    paintAll();
  }
  async function reset() { shown = null; gen++; io?.disconnect(); for (const s of slots) drop(s); slots = []; pagesEl?.replaceChildren(); const d = doc; doc = null; await d?.loadingTask.destroy(); }

  const apply = (patch: Partial<View>) => {
    v = { ...v!, ...patch };
    return render();
  };

  const onScroll = () => { pageNo(); notePlace(); };

  /** 回到那一处：滚过去，闪一下 */
  async function reveal(ref: AnchorRef) {
    await queue;
    const a = ref.anchor;
    let n = 0, box: [number, number, number, number] | null = null;
    if (a.kind === 'page') { n = Number(a.page); const inner = innerOf(a); if (inner) box = boxOf(inner); }
    else if (a.kind === 'text') { const h = await locate(a); if (h) { n = h.n; box = h.boxes[0]; } else n = Number(a.page ?? 0); }
    const s = slots[n - 1];
    if (!s) return;
    const r = s.el.getBoundingClientRect();
    const pane = (el?.closest('.dt-doc') as HTMLElement | null) ?? null;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (pane) {
      const pr = pane.getBoundingClientRect();
      const y = box ? r.top + ((box[1] + box[3]) / 2) * r.height : r.top;
      pane.scrollTo({ top: pane.scrollTop + y - pr.top - (box ? pr.height / 2 : 8), behavior: reduce ? 'auto' : 'smooth' });
    } else s.el.scrollIntoView({ block: 'center' });
    // 滚过去以后那一页可能重画（画布、标记都换新的）：闪的那一处记 1.5 秒，重画时照样闪
    flashing = { n, key: innerOf(a) ? JSON.stringify(innerOf(a)) : '', q: a.kind === 'text' ? quoteKey(a) : '', until: Date.now() + 1500 };
    paintMarks(s);
    if (!s.svg.querySelector('.pdf-m.is-flash')) { s.el.classList.remove('is-flash'); void s.el.offsetWidth; s.el.classList.add('is-flash'); }
  }
  let flashing: { n: number; key: string; q: string; until: number } | null = null;
  function flashIn(s: Slot) {
    const f = flashing;
    if (!f || f.n !== s.n || Date.now() > f.until) return;
    for (const m of s.svg.querySelectorAll<SVGElement>('.pdf-m')) if ((f.q && m.dataset.q === f.q) || (f.key && m.dataset.k === f.key)) m.classList.add('is-flash');
  }

  /** 给灵看的一句话：第几页、哪儿、多大。**不替灵读那里的字**（主人决定，S3-11）：现在的灵都看得懂图，
   *  书桌把字念给它反而框住了它——它自己读页面去看主人画的是什么 */
  async function describe(a: Anchor): Promise<string> {
    if (a.kind === 'text') return `「${String(a.quote ?? '').slice(0, 200)}」`;
    if (a.kind !== 'page') return '';
    const n = Number(a.page);
    const inner = innerOf(a);
    if (!inner) return t('pdf.at.page', { n });
    const [x0, y0, x1, y1] = boxOf(inner);
    const where = t(`pdf.where.${Math.min(2, Math.floor(((y0 + y1) / 2) * 3))}${Math.min(2, Math.floor(((x0 + x1) / 2) * 3))}`);
    const span = { n, where, x0: pct(x0), x1: pct(x1), y0: pct(y0), y1: pct(y1) };
    if (inner.kind === 'point') return t('pdf.at.point', { n, where, x: pct(inner.x), y: pct(inner.y) });
    if (inner.kind === 'stroke') {
      // 首尾挨着就是圈起来了；不然是画了一笔（划线、打勾、箭头），说从哪画到哪
      const ar = slots[n - 1] ? slots[n - 1].h / slots[n - 1].w : 1.414;
      const [p0, p1] = [inner.points[0], inner.points[inner.points.length - 1]];
      const gap = Math.hypot(p1[0] - p0[0], (p1[1] - p0[1]) * ar);
      const diag = Math.hypot(x1 - x0, (y1 - y0) * ar);
      if (inner.points.length > 8 && gap < Math.max(0.03, diag * 0.3)) return t('pdf.at.stroke', span);
      return t('pdf.at.line', { n, where, x0: pct(p0[0]), y0: pct(p0[1]), x1: pct(p1[0]), y1: pct(p1[1]) });
    }
    return t('pdf.at.region', span);
  }

  /** 把指着的一处画成图给灵看（契约 7 look；主人决定 S3-12）：默认裁那一块（四周留些上下文），whole 给整页；
   *  主人画的笔迹用主人的颜色叠在上面（整页时这一页上对话里给灵的都叠上：主人实线、灵虚线；自记不叠）。长边 ≤ 1600 像素，WebP（PNG 一张 500 KB，三张要传半分钟） */
  async function look(a: Anchor | null, opts?: { whole?: boolean }): Promise<Uint8Array | null> {
    if (!doc || !a || a.kind !== 'page') return null;
    const n = Number(a.page);
    if (!Number.isInteger(n) || n < 1 || n > doc.numPages) return null;
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const W = base.width, H = base.height;
    const inner = innerOf(a);
    // 记号的外框（circle 的半径按页宽算：竖向换成页高的比例）
    const boxIn = (q: Inner): [number, number, number, number] => {
      if (q.kind === 'region' && q.shape === 'circle') { const cy = q.y + q.h / 2, r = (q.w / 2) * (W / H); return [q.x, cy - r, q.x + q.w, cy + r]; }
      if (q.kind === 'region') return [q.x, q.y, q.x + q.w, q.y + q.h];
      if (q.kind === 'stroke') { const xs = q.points.map(p => p[0]), ys = q.points.map(p => p[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }
      return [q.x, q.y, q.x, q.y];
    };
    let [x0, y0, x1, y1] = [0, 0, 1, 1];
    if (!opts?.whole && inner) {
      const [a0, b0, a1, b1] = boxIn(inner);
      // 四周留上下文：记号大小的一半，至少页宽的 12%（竖向按页高换算）
      const pad = Math.max(0.12 * W, 0.5 * Math.max((a1 - a0) * W, (b1 - b0) * H));
      x0 = clamp(a0 - pad / W); x1 = clamp(a1 + pad / W); y0 = clamp(b0 - pad / H); y1 = clamp(b1 + pad / H);
    }
    const cw = (x1 - x0) * W, ch = (y1 - y0) * H;
    const scale = Math.min(1600 / Math.max(cw, ch), 4);
    const vp = page.getViewport({ scale, offsetX: -x0 * W * scale, offsetY: -y0 * H * scale });
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(cw * scale)); c.height = Math.max(1, Math.round(ch * scale));
    const g = c.getContext('2d')!;
    await page.render({ canvas: c, viewport: vp }).promise;
    const css = getComputedStyle(el ?? document.documentElement);
    const X = (u: number) => (u - x0) * W * scale, Y = (v2: number) => (v2 - y0) * H * scale;
    const paint = (q: Inner, who: 'owner' | 'ling') => {
      g.save();
      g.strokeStyle = css.getPropertyValue(`--mark-${who}`).trim(); // 颜色只来自设计基础（契约 2）
      g.lineWidth = Math.max(3, Math.round(c.width / 400)); g.lineJoin = g.lineCap = 'round';
      if (who === 'ling') g.setLineDash([g.lineWidth * 3, g.lineWidth * 2]);
      g.beginPath();
      if (q.kind === 'region' && (q.shape === 'ellipse' || q.shape === 'circle')) {
        const rx = (q.w / 2) * W * scale, ry = q.shape === 'circle' ? rx : (q.h / 2) * H * scale;
        g.ellipse(X(q.x + q.w / 2), Y(q.y + q.h / 2), rx, ry, 0, 0, Math.PI * 2);
      } else if (q.kind === 'region') g.rect(X(q.x), Y(q.y), q.w * W * scale, q.h * H * scale);
      else if (q.kind === 'stroke') q.points.forEach(([u, w2], i) => (i ? g.lineTo(X(u), Y(w2)) : g.moveTo(X(u), Y(w2))));
      else g.arc(X(q.x), Y(q.y), Math.max(8, g.lineWidth * 3), 0, Math.PI * 2);
      g.stroke();
      g.restore();
    };
    if (opts?.whole) {
      for (const r of v?.anchors ?? []) {
        const q = r.anchor.kind === 'page' && Number(r.anchor.page) === n ? innerOf(r.anchor) : null;
        // 自记不给灵（《思想统领》3.2）：整页上只叠主人给灵的、灵画的
        if (q && !r.stale && r.audience !== 'self') paint(q, r.by);
      }
    }
    if (inner) paint(inner, 'owner');
    const blob = await new Promise<Blob | null>(res => c.toBlob(res, 'image/webp', 0.7));
    c.width = c.height = 0;
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  }

  return {
    mount(target: HTMLElement, view: View) {
      el = target;
      v = view;
      root = document.createElement('div');
      root.className = 'pdf-tool';
      bar = makeBar();
      note = document.createElement('div');
      note.hidden = true;
      pagesEl = document.createElement('div');
      pagesEl.className = 'pdf-pages';
      pagesEl.addEventListener('pointerdown', onDown);
      pagesEl.addEventListener('pointermove', onMove);
      pagesEl.addEventListener('pointerup', () => void onUp());
      pagesEl.addEventListener('pointercancel', () => { drawing?.node?.remove(); drawing = null; rubbing = null; });
      root.append(bar, note, pagesEl);
      root.addEventListener('wheel', onWheel, { passive: false });
      // 拖着走：在捕获阶段先拿到，按着空格 / 滚轮键时画笔、选字都不接
      root.addEventListener('pointerdown', onPanDown, true);
      root.addEventListener('pointermove', onPanMove, true);
      root.addEventListener('pointerup', onPanUp, true);
      root.addEventListener('pointercancel', onPanUp, true);
      root.addEventListener('mousedown', noAutoScroll);
      root.addEventListener('pointerenter', () => { hover = true; });
      root.addEventListener('pointermove', () => { hover = true; }, { passive: true });
      root.addEventListener('pointerleave', () => { hover = false; });
      window.addEventListener('keydown', onKey);
      window.addEventListener('keyup', onKey);
      window.addEventListener('blur', onBlur);
      el.append(root);
      measure();
      setMode('select');
      zoomLabel();
      el.closest('.dt-doc')?.addEventListener('scroll', onScroll, { passive: true });
      let w = el.clientWidth;
      // 宽度变了：停手 120 ms 后页面框跟上（只改样式、文字层先藏），画布和文字层再一页一页换；工具条的宽度马上跟上
      ro = new ResizeObserver(() => { if (!el || el.clientWidth === w) return; w = el.clientWidth; measure(); if (resizing) clearTimeout(resizing); resizing = setTimeout(() => { relayout(); goPlace(); resizing = null; }, 120); });
      ro.observe(el);
      queue = queue.then(render);
    },
    update(patch: Partial<View>) { queue = queue.then(() => apply(patch)).catch(e => console.error('PDF 查看器', e)); return queue; },
    unmount() {
      if (saving) save();
      if (resizing) clearTimeout(resizing);
      resizing = null;
      ro?.disconnect(); io?.disconnect();
      if (wheelRaf) cancelAnimationFrame(wheelRaf);
      wheelRaf = 0; wheelTo = null;
      el?.closest('.dt-doc')?.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', onBlur);
      space = false; pan = null;
      for (const s of slots) drop(s);
      void doc?.loadingTask.destroy();
      doc = null; slots = []; gen++;
      el?.replaceChildren(); el = root = pagesEl = note = bar = null;
    },
    operations: {},
    anchors: { describe, look, locate, reveal: (ref: AnchorRef) => void reveal(ref) },
    goToPage,
    setMode,
    setZoom,
    zoomBy: (factor: number) => setZoom(zoom * factor),
    fitWidth: () => setZoom(1),
    getPage: () => ({ page: atTop()?.n ?? 1, total: slots.length }),
    setUndoState: (canUndo: boolean, canRedo: boolean) => {
      if (undoBtn) undoBtn.disabled = !canUndo;
      if (redoBtn) redoBtn.disabled = !canRedo;
    },
    setTocActive: (active: boolean) => {
      tocBtn?.classList.toggle('is-on', active);
      tocBtn?.setAttribute('aria-pressed', String(active));
    },
    resetPlace: () => {
      if (saving) clearTimeout(saving);
      saving = null;
      place = null;
      asked = null;
      zoom = 1;
      lastReportedPage = 0;
      lastReportedTotal = 0;
      zoomLabel();
    },
    diff: {
      // PDF 不交候选（不改原件）：这里只是照契约给个数
      async count(base: Bytes, text: Bytes) { return { changes: base.byteLength === text.byteLength && base.every((b, i) => b === text[i]) ? 0 : 1, conflicts: 0 }; },
    },
  };
}

function mb(n: number) { return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`; }
