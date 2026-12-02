import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      figma: { type: 'string' },
      page: { type: 'string' },
      root: { type: 'string' },
      threshold: { type: 'string' },
      viewport: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  }));
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
if (!args.figma || !args.page) {
  console.error('usage: node measure.mjs --figma <node-rest.json> --page <file.html|url> [--root "#root"] [--threshold 2] [--viewport 1440x900] [--json]');
  process.exit(1);
}
const threshold = args.threshold !== undefined ? (String(args.threshold).trim() === '' ? NaN : Number(args.threshold)) : 2;
if (!Number.isFinite(threshold) || threshold < 0) {
  console.error(`invalid --threshold: ${args.threshold}`);
  process.exit(1);
}
const [vw, vh] = String(args.viewport || '1440x900').split('x').map(Number);

const raw = JSON.parse(fs.readFileSync(args.figma, 'utf8'));
const root = raw.document || Object.values(raw.nodes || {})[0]?.document || raw;
const origin = root.absoluteBoundingBox;
if (!origin) {
  console.error('error: root Figma node has no absoluteBoundingBox');
  process.exit(1);
}
const norm = s => s.replace(/\s+/g, ' ').trim();
const toHex = c => '#' + [c.r, c.g, c.b].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

const figmaTexts = [];
(function walk(n) {
  if (n.visible === false) return;
  if (n.type === 'TEXT' && norm(n.characters || '') && n.absoluteBoundingBox) {
    const b = n.absoluteBoundingBox, fill = (n.fills || []).find(f => f.type === 'SOLID' && f.visible !== false);
    figmaTexts.push({ text: norm(n.characters), x: b.x - origin.x, y: b.y - origin.y, w: b.width, h: b.height, size: n.style?.fontSize, weight: n.style?.fontWeight, family: n.style?.fontFamily, color: fill?.color ? toHex(fill.color) : null });
  }
  (n.children || []).forEach(walk);
})(root);

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
let pageTexts;
try {
  const page = await browser.newPage({ viewport: { width: vw, height: vh } });
  const targetUrl = /^(?:https?|file):/i.test(args.page) ? args.page : pathToFileURL(path.resolve(args.page)).href;
  await page.goto(targetUrl, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  pageTexts = await page.evaluate(sel => {
    const rootEl = (sel && document.querySelector(sel)) || document.body;
    const o = rootEl.getBoundingClientRect();
    const hex = rgb => {
      const m = String(rgb || '').match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
      return m ? '#' + [m[1], m[2], m[3]].map(v => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase() : null;
    };
    const out = [];
    for (const el of rootEl.querySelectorAll('*')) {
      const text = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      if (!r.width || cs.visibility === 'hidden' || cs.display === 'none') continue;
      out.push({ text, x: r.x - o.x, y: r.y - o.y, w: r.width, h: r.height, size: parseFloat(cs.fontSize), weight: Number(cs.fontWeight), family: cs.fontFamily.split(',')[0].replace(/["']/g, '').trim(), color: hex(cs.color) });
    }
    return out;
  }, args.root);
} finally {
  await browser.close();
}

const used = new Set();
const rows = [];
for (const f of figmaTexts) {
  const candidates = pageTexts.map((p, i) => ({ p, i })).filter(({ p, i }) => !used.has(i) && p.text === f.text);
  if (!candidates.length) { rows.push({ text: f.text, issue: 'missing on page' }); continue; }
  const { p, i } = candidates.sort((a, b) => Math.hypot(a.p.x - f.x, a.p.y - f.y) - Math.hypot(b.p.x - f.x, b.p.y - f.y))[0];
  used.add(i);
  const d = { x: p.x - f.x, y: p.y - f.y, w: p.w - f.w, h: p.h - f.h };
  const issues = [];
  const big = Object.entries(d).filter(([, v]) => Math.abs(v) > threshold);
  if (big.length) issues.push(big.map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${Math.round(v)}`).join(' '));
  if (f.size && Math.abs(p.size - f.size) > 0.5) issues.push(`font ${p.size}px (Figma ${f.size}px)`);
  if (f.weight && p.weight !== f.weight) issues.push(`weight ${p.weight} (Figma ${f.weight})`);
  if (f.family && p.family.toLowerCase() !== f.family.toLowerCase()) issues.push(`family ${p.family} (Figma ${f.family})`);
  if (f.color && p.color && p.color !== f.color) issues.push(`color ${p.color} (Figma ${f.color})`);
  rows.push({ text: f.text, issue: issues.join(' · ') || null, delta: d });
}
const extra = pageTexts.filter((_, i) => !used.has(i)).map(p => p.text);

if (args.json) { console.log(JSON.stringify({ threshold, rows, extra }, null, 1)); process.exit(0); }
const bad = rows.filter(r => r.issue);
const maxDelta = Math.max(0, ...rows.filter(r => r.delta).map(r => Math.max(...Object.values(r.delta).map(Math.abs))));
console.log(`${figmaTexts.length} texts in Figma · ${bad.length} differ (threshold ${threshold}px) · max offset ${Math.round(maxDelta)}px`);
for (const r of bad) console.log(`- "${r.text.slice(0, 50)}": ${r.issue}`);
if (extra.length) console.log(`only on page: ${extra.slice(0, 15).map(t => `"${t.slice(0, 30)}"`).join(', ')}${extra.length > 15 ? '…' : ''}`);
if (!bad.length && !extra.length) console.log('all within threshold');
