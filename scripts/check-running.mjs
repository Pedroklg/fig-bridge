import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const present = v => (v !== undefined && String(v).trim() !== '' ? String(v).trim() : undefined);
const home = present(process.env.FIG_BRIDGE_HOME) || path.join(os.homedir(), '.fig-bridge');
const cfgPath = present(process.env.FIG_BRIDGE_CONFIG) || path.join(home, 'config.json');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

let port = 3790;
let host = '127.0.0.1';
try {
  if (fs.existsSync(cfgPath)) {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (Number.isInteger(cfg?.port) && cfg.port >= 1 && cfg.port <= 65535) port = cfg.port;
    const h = typeof cfg?.host === 'string' ? cfg.host.trim().toLowerCase() : '';
    if (LOOPBACK.has(h)) host = h;
  }
} catch {}

const envPort = Number(present(process.env.FIG_BRIDGE_PORT));
if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) port = envPort;
const envHost = (present(process.env.FIG_BRIDGE_HOST) || '').toLowerCase();
if (LOOPBACK.has(envHost)) host = envHost;

const req = http.get({ host, port, path: '/health', timeout: 1000 }, res => {
  if (res.statusCode !== 200) { res.resume(); return; }
  const chunks = [];
  res.on('data', c => chunks.push(c));
  res.on('end', () => {
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (data?.name === 'fig-bridge') {
        const ver = data.version ? ` v${data.version}` : '';
        console.log(`! Warning: fig-bridge${ver} is running on ${host}:${port}. Restart open Claude Code sessions after installing so they use the new version.`);
      }
    } catch {}
  });
});
req.on('timeout', () => req.destroy());
req.on('error', () => {});
