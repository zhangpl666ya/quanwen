// 手画的一笔交给灵前化简（主人试用问题 2：圈一块"给灵"，几百个点超过锚点的 4 KB，消息发不出去）。PDF、图片查看器共用。
/** 一笔最多留几个点（4 位小数一个点约 16 字节，160 个约 2.6 KB，留出锚点里别的字段） */
export const MAX_POINTS = 160;
/** 折线化简：离首尾连线都不到 (ex, ey)（页面比例）的点去掉 */
export function simplify(p: [number, number][], ex: number, ey: number): [number, number][] {
  if (p.length < 3) return p;
  const keep = new Uint8Array(p.length); keep[0] = keep[p.length - 1] = 1;
  const stack: [number, number][] = [[0, p.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [x0, y0] = p[a], [x1, y1] = p[b];
    const dx = (x1 - x0) / ex, dy = (y1 - y0) / ey, len = Math.hypot(dx, dy) || 1;
    let far = -1, best = 1;
    for (let i = a + 1; i < b; i++) { const u = (p[i][0] - x0) / ex, v = (p[i][1] - y0) / ey; const dist = len > 1e-9 ? Math.abs(dx * v - dy * u) / len : Math.hypot(u, v); if (dist > best) { best = dist; far = i; } }
    if (far > 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  return p.filter((_, i) => keep[i]);
}
