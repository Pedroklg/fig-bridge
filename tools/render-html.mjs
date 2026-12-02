import path from 'node:path';
import { chromium } from 'playwright';

const [target, out, selector = 'body > *', scale = '2'] = process.argv.slice(2);
if (!target || !out) { console.error('usage: node render-html.mjs <file.html|http://url> <output.png> [selector] [scale]'); process.exit(1); }
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const page = await browser.newPage({ deviceScaleFactor: Number(scale), viewport: { width: 1600, height: 1200 } });
await page.goto(/^https?:/.test(target) ? target : 'file://' + path.resolve(target), { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
await page.locator(selector).first().screenshot({ path: out });
await browser.close();
console.log(out);
