// 找到正在开着的圈问。服务启动时在“数据”目录写 连接.json（端口、钥匙、进程号），退出时删掉；残留的旧文件这里认得出来。
import * as fs from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './store.mjs';

export const linkFile = data => join(data, '连接.json');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export function writeLink(data, link) {
  writeJsonAtomic(linkFile(data), link);
  try { fs.chmodSync(linkFile(data), 0o600); } catch { /* Windows 上靠用户目录自己的权限 */ }
}
export function removeLink(data, instance) {
  if (readJson(linkFile(data), null)?.instance === instance) fs.rmSync(linkFile(data), { force: true });
}

/**
 * state: 'none' 没开；'live' 开着（带 call、hello）；'stuck' 进程在、但不回话——这时谁也不能绕过它去写文件。
 * 残留的旧文件（进程没了、端口没人听、或者被别的程序占去了）当作没开，顺手清掉。
 */
export async function findServer(data) {
  const link = readJson(linkFile(data), null);
  if (!link?.port || !link.key || !link.instance) return { state: 'none' };
  const stale = () => { try { removeLink(data, link.instance); } catch { /* 下次再清 */ } return { state: 'none', stale: true }; };
  if (!alive(link.pid)) return stale();
  const origin = `http://127.0.0.1:${link.port}`;
  const call = (path, body, ms = 30000) => fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'x-key': link.key },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(ms),
  });
  let r;
  try { r = await call('/hello', undefined, 4000); }
  catch (e) { return e.cause?.code === 'ECONNREFUSED' ? stale() : { state: 'stuck', pid: link.pid }; }
  const hello = r.ok ? await r.json().catch(() => null) : null;
  if (hello?.app !== 'quanwen' || hello.instance !== link.instance) return stale();
  return { state: 'live', hello, call, url: `${origin}/?k=${link.key}` };
}
