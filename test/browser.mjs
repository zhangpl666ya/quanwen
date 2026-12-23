// 当作 QW_BROWSER 用：无界面的浏览器开着圈问的窗口，直到服务退出。QW_SHOT 给了路径就每秒存一张截图
import { chromium } from 'playwright';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto(process.argv[2]);
const origin = new URL(process.argv[2]).origin;
const end = Date.now() + Number(process.env.QW_BROWSER_MS ?? 20 * 60000);
while (Date.now() < end) {
  await new Promise(r => setTimeout(r, 1000));
  if (process.env.QW_SHOT) await page.screenshot({ path: process.env.QW_SHOT }).catch(() => {});
  if (!(await fetch(origin).catch(() => null))) break;
}
await browser.close();
