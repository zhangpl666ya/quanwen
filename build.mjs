import { build } from 'esbuild';
import { cpSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)), out = join(here, 'dist'), pdfjs = join(here, 'node_modules/pdfjs-dist');
rmSync(out, { recursive: true, force: true });
await build({
  absWorkingDir: here, entryPoints: ['src/page.ts'], outdir: out, bundle: true, format: 'esm', splitting: true, minify: true, target: 'chrome120',
  loader: { '.woff2': 'file', '.woff': 'empty', '.ttf': 'empty' },
  plugins: [{ name: 'url', setup(b) {
    b.onResolve({ filter: /\?url$/ }, a => ({ path: join(here, 'node_modules', a.path.slice(0, -4)), namespace: 'url' }));
    b.onLoad({ filter: /.*/, namespace: 'url' }, a => { cpSync(a.path, join(out, basename(a.path))); return { contents: `export default new URL('./${basename(a.path)}', import.meta.url).href` }; });
  } }],
});
for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) cpSync(join(pdfjs, d), join(out, 'pdfjs', d), { recursive: true });
cpSync(join(here, 'src/index.html'), join(out, 'index.html'));
console.log('好了');
