import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const [target, out, selector = 'body > *', scale = '2'] = process.argv.slice(2);
if (!target || !out) { console.error('usage: node render-html.mjs <file.html|http://url> <output.png> [selector] [scale]'); process.exit(1); }
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
try {
  const page = await browser.newPage({ deviceScaleFactor: Number(scale), viewport: { width: 1600, height: 1200 } });
  const targetUrl = /^(?:https?|file):/i.test(target) ? target : pathToFileURL(path.resolve(target)).href;
  await page.goto(targetUrl, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.locator(selector).first().screenshot({ path: out });
  console.log(out);
} finally {
  await browser.close();
}
