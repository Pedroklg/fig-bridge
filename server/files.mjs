import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

export const safeName = s => {
  const clean = String(s).replace(/[^\w.-]+/g, '_');
  return /^\.+$/.test(clean) ? '_' : clean;
};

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
