import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../server/config.mjs';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: node scripts/build-plugin.mjs <outDir>');
  process.exit(1);
}

const port = config.port;
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`invalid FIG_BRIDGE_PORT: ${port} (expected integer 1-65535)`);
  process.exit(1);
}

const secret = config.secret;
if (!secret) {
  console.error('FIG_BRIDGE_SECRET is not set; run the installer');
  process.exit(1);
}

const jsEsc = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/</g, '\\x3c').replace(/\r/g, '\\r').replace(/\n/g, '\\n');

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin');
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(path.join(src, 'code.js'), path.join(outDir, 'code.js'));
fs.writeFileSync(
  path.join(outDir, 'manifest.json'),
  fs.readFileSync(path.join(src, 'manifest.template.json'), 'utf8').replaceAll('__PORT__', () => String(port)),
);
const uiPath = path.join(outDir, 'ui.html');
fs.writeFileSync(
  uiPath,
  fs.readFileSync(path.join(src, 'ui.html'), 'utf8')
    .replaceAll('__PORT__', () => String(port))
    .replaceAll('__SECRET__', () => jsEsc(secret)),
  { mode: 0o600 },
);
try { fs.chmodSync(uiPath, 0o600); } catch {}
console.log(`plugin built for port ${port} in ${outDir}`);
