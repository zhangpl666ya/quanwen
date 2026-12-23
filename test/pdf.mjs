// 测试用的 PDF 都是这里现做的，不碰任何人的书。也能直接跑：node test/pdf.mjs 输出.pdf 页数
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const lineOf = (page, n) => `Page ${page} line ${n}: the integral of f over this step is bounded by ${page * 7 + n}`;

/** n 页英文正文，每页一个标题、lines 行字、几条线；带目录 */
export function makePdf(n = 5, { lines = 24, seed = '' } = {}) {
  const objs = ['', '<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', ''];
  const add = body => objs.push(body) - 1;
  const pages = [];
  for (let p = 1; p <= n; p++) {
    const text = [`BT /F1 20 Tf 60 780 Td (Chapter page ${p} ${seed}) Tj ET`];
    for (let i = 1; i <= lines; i++) text.push(`BT /F1 11 Tf 60 ${750 - i * 26} Td (${lineOf(p, i).replace(/[()\\]/g, '\\$&')}) Tj ET`);
    text.push('0.6 w 60 762 m 535 762 l S');
    const s = text.join('\n');
    const c = add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    pages.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${c} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`));
  }
  objs[2] = `<< /Type /Pages /Count ${n} /Kids [${pages.map(x => `${x} 0 R`).join(' ')}] >>`;
  const marks = pages.filter((_, i) => i % 10 === 0);
  const first = objs.length;
  marks.forEach((pg, i) => add(`<< /Title (Section ${i + 1}) /Parent 4 0 R /Dest [${pg} 0 R /Fit]${i ? ` /Prev ${first + i - 1} 0 R` : ''}${i < marks.length - 1 ? ` /Next ${first + i + 1} 0 R` : ''} >>`));
  objs[4] = `<< /Type /Outlines /First ${first} 0 R /Last ${first + marks.length - 1} 0 R /Count ${marks.length} >>`;
  let out = '%PDF-1.4\n';
  const at = [];
  for (let i = 1; i < objs.length; i++) { at[i] = out.length; out += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${at.slice(1).map(x => `${String(x).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) writeFileSync(process.argv[2], makePdf(Number(process.argv[3] ?? 5)));
