import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

export const safeName = s => String(s).replace(/[^\w.-]+/g, '_');

export function save(relPath, data) {
  const file = path.join(config.out, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

export const kb = file => `${(fs.statSync(file).size / 1024).toFixed(0)} KB`;
