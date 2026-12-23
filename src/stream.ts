// 流式回答：写完的段落定下来不再动，只更新还在长的最后一段。这样长回答不会越来越慢，选中的文字也不会没。
import { marked, type Token } from 'marked';

/** 把 from 改成和 to 一样，能不换的节点就不换（换掉节点，上面选中的文字就没了） */
function morph(from: Node, to: Node) {
  if (from.isEqualNode(to)) return;
  if (from instanceof Text && to instanceof Text) {
    if (to.data.startsWith(from.data)) from.appendData(to.data.slice(from.length)); else from.data = to.data;
    return;
  }
  if (!(from instanceof HTMLElement) || !(to instanceof HTMLElement) || from.tagName !== to.tagName || to.classList.contains('katex')) {
    (from as ChildNode).replaceWith(to);
    return;
  }
  for (const a of [...from.attributes]) if (!to.hasAttribute(a.name)) from.removeAttribute(a.name);
  for (const a of to.attributes) from.setAttribute(a.name, a.value);
  morphChildren(from, 0, to);
}
function morphChildren(parent: Node, start: number, src: Node) {
  const want = [...src.childNodes];
  want.forEach((n, i) => { const old = parent.childNodes[start + i]; if (old) morph(old, n); else parent.appendChild(n); });
  while (parent.childNodes.length > start + want.length) parent.lastChild!.remove();
}

export function streamInto(body: HTMLElement, settle: (el: HTMLElement) => void) {
  let text = '';
  let fixed = 0;                 // text 的前多少个字已经定下来
  const blocks: string[] = [];   // 定下来的每一段原文，最后对一遍用
  let nodes = 0;                 // 它们占了 body 的前几个节点
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cost = 0, started = false;

  const html = (tokens: Token[]) => {
    const t = document.createElement('template');
    t.innerHTML = marked.parser(tokens as Parameters<typeof marked.parser>[0]);
    // <template> 里的节点属于另一个文档，搬过来才好比较
    return document.importNode(t.content, true);
  };
  function paint(all: boolean) {
    timer = null;
    const t0 = performance.now();
    if (!started) { started = true; body.replaceChildren(); body.classList.add('is-streaming'); }
    const tokens = marked.lexer(text.slice(fixed));
    // 最后一段可能还没写完；它前面的不会再变
    let done = all ? tokens.length : tokens.findLastIndex(t => t.type !== 'space');
    if (done > 0) {
      const part = tokens.slice(0, done);
      morphChildren(body, nodes, html(part));
      const fresh = [...body.children].filter(el => !el.hasAttribute('data-ok'));
      nodes = body.childNodes.length;
      for (const p of part) { blocks.push(p.raw); fixed += p.raw.length; }
      for (const el of fresh) { el.toggleAttribute('data-ok', true); settle(el as HTMLElement); }
    } else done = 0;
    morphChildren(body, nodes, html(tokens.slice(done)));
    cost = performance.now() - t0;
  }
  return {
    get started() { return started; },
    add(t: string) {
      text += t.replace(/\r\n?/g, '\n');
      // 一段特别长时解析也会变慢：画一次歇四倍的时间，不占满页面
      timer ??= setTimeout(() => paint(false), Math.max(16, cost * 4));
    },
    /** 答完了：把剩下的定下来。分段和整篇一起解析的结果不同（比如中间有没闭合的公式）才整篇重画 */
    end() {
      if (timer) clearTimeout(timer);
      if (!text) return;
      paint(true);
      const whole = marked.lexer(text);
      if (Object.keys(whole.links).length || whole.length !== blocks.length || whole.some((t, i) => t.raw !== blocks[i])) {
        body.replaceChildren(html(whole));
        settle(body);
      }
      for (const el of body.children) el.removeAttribute('data-ok');
      body.classList.remove('is-streaming');
    },
    stop() { if (timer) clearTimeout(timer); body.classList.remove('is-streaming'); },
  };
}
