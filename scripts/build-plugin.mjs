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

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin');
fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(path.join(src, 'code.js'), path.join(outDir, 'code.js'));
for (const [from, to] of [['manifest.template.json', 'manifest.json'], ['ui.html', 'ui.html']]) {
  fs.writeFileSync(path.join(outDir, to), fs.readFileSync(path.join(src, from), 'utf8').replaceAll('__PORT__', String(port)));
}
console.log(`plugin built for port ${port} in ${outDir}`);
