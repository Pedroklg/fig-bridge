import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import ssimMod from 'ssim.js';

const ssim = ssimMod.ssim || ssimMod.default?.ssim || ssimMod;
const [refF, outF, diffDir = path.join(path.dirname(outF || '.'), 'diff')] = process.argv.slice(2);
if (!refF || !outF) { console.error('usage: node compare.mjs <figma.png> <render.png> [diff-dir]'); process.exit(1); }

const read = f => PNG.sync.read(fs.readFileSync(f));
const flatten = (img, w, h) => {
  const out = Buffer.alloc(w * h * 4, 255);
  const ox = Math.floor((w - img.width) / 2), oy = Math.floor((h - img.height) / 2);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const i = (y * img.width + x) * 4, o = ((y + oy) * w + x + ox) * 4, a = img.data[i + 3] / 255;
    for (let k = 0; k < 3; k++) out[o + k] = Math.round(img.data[i + k] * a + 255 * (1 - a));
  }
  return out;
};

const a = read(refF), b = read(outF);
const w = Math.max(a.width, b.width), h = Math.max(a.height, b.height);
const A = flatten(a, w, h), B = flatten(b, w, h);
const diff = new PNG({ width: w, height: h });
const n = pixelmatch(A, B, diff.data, w, h, { threshold: 0.1 });
const s = ssim({ data: A, width: w, height: h }, { data: B, width: w, height: h }, { ssim: 'weber' }).mssim;
fs.mkdirSync(diffDir, { recursive: true });
const base = path.basename(outF, '.png');
fs.writeFileSync(path.join(diffDir, `${base}-diff.png`), PNG.sync.write(diff));
const sbs = new PNG({ width: w * 3, height: h });
for (let y = 0; y < h; y++) for (const [src, off] of [[A, 0], [B, w], [diff.data, 2 * w]]) src.copy(sbs.data, (y * w * 3 + off) * 4, y * w * 4, (y + 1) * w * 4);
fs.writeFileSync(path.join(diffDir, `${base}-side-by-side.png`), PNG.sync.write(sbs));
console.log(JSON.stringify({
  figma: `${a.width}x${a.height}`, render: `${b.width}x${b.height}`, sameSize: a.width === b.width && a.height === b.height,
  diffPixelsPct: +(100 * n / (w * h)).toFixed(3), ssim: +s.toFixed(4),
  sideBySide: path.join(diffDir, `${base}-side-by-side.png`)
}, null, 2));
