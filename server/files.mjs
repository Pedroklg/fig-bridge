import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

const COPY_SUFFIX_RE = /\s*(?:\((?:copy|c[oó]pia|copie|kopie|copia)(?:\s+\d+)?\)|[-–—]\s*(?:copy|c[oó]pia|copie|kopie|copia)(?:\s+\d+)?|\s+(?:copy|c[oó]pia|copie|kopie|copia)(?:\s+\d+)?)$/i;

export const slug = s => String(s).normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 50) || 'unnamed';

export const safeName = s => {
  const clean = String(s).replace(/[^\w.-]+/g, '_');
  return /^\.+$/.test(clean) ? '_' : clean;
};

export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  fs.writeFileSync(tmp, data);
  try { fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
}

export const copiesPath = (homeDir = config.home) => path.join(homeDir, 'copies.json');

export function readCopies(file = copiesPath()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function recordCopy(originalKey, entry, file = copiesPath()) {
  const copies = readCopies(file);
  copies[originalKey] = entry;
  writeAtomic(file, JSON.stringify(copies, null, 2) + '\n');
  return copies[originalKey];
}

function urlSlug(rawUrl) {
  try {
    const segs = new URL(rawUrl).pathname.split('/').filter(Boolean);
    return segs.length >= 3 ? decodeURIComponent(segs[2]) : '';
  } catch {
    return '';
  }
}

export function findRecordedCopy(fileName, fileKey = '', source = copiesPath()) {
  const copies = typeof source === 'string' ? readCopies(source) : (source || {});
  const name = String(fileName || '').trim();
  const stripped = name.replace(COPY_SUFFIX_RE, '').trim();
  const hadSuffix = Boolean(name) && stripped !== name;
  const nameSlug = slug(name);
  const strippedSlug = slug(stripped);

  const matches = [];
  for (const [originalKey, entry] of Object.entries(copies)) {
    if (!entry || typeof entry !== 'object') continue;
    const origName = String(entry.originalName || '').trim();
    const copyName = String(entry.copyName || '').trim();
    const byKey = Boolean(fileKey && entry.copyKey === fileKey);
    const byCopyName = Boolean(copyName && name && copyName.toLowerCase() === name.toLowerCase() && (!origName || copyName.toLowerCase() !== origName.toLowerCase()));
    const bySuffix = Boolean(hadSuffix && origName && strippedSlug === slug(origName));
    const uSlug = entry.copyUrl ? urlSlug(entry.copyUrl) : '';
    const byUrlSlug = Boolean(uSlug && name && slug(uSlug) === nameSlug && (!origName || slug(uSlug) !== slug(origName)));
    if (byKey || byCopyName || bySuffix || byUrlSlug) {
      matches.push({
        originalKey,
        copyKey: entry.copyKey,
        copyUrl: entry.copyUrl,
        createdAt: entry.createdAt,
        originalName: origName || name,
        originalUrl: entry.originalUrl || `https://www.figma.com/design/${originalKey}`,
        rank: byKey ? 3 : byCopyName ? 2 : 1,
      });
    }
  }
  if (!matches.length) return null;
  matches.sort((a, b) => b.rank - a.rank || (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
  return matches[0];
}

export function save(relPath, data) {
  const outRoot = path.resolve(config.out);
  const file = path.resolve(outRoot, relPath);
  const rel = path.relative(outRoot, file);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`refusing to write outside output directory: ${relPath}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

export const kb = file => `${(fs.statSync(file).size / 1024).toFixed(0)} KB`;
