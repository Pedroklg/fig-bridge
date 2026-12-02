import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.6.0';
export const log = (...parts) => process.stderr.write(`[fig-bridge] ${parts.join(' ')}\n`);

const home = process.env.FIG_BRIDGE_HOME || path.join(os.homedir(), '.fig-bridge');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const values = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const raw = m[2];
    const qm = raw.match(/^(['"])(.*?)\1(?:\s*(?:#.*)?)?$/);
    values[m[1]] = qm ? qm[2] : raw.replace(/(?:^|\s+)#.*$/, '').trim();
  }
  return values;
}

export const parseScreenTypes = raw => (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
  .map(s => String(s).trim().toUpperCase())
  .filter(Boolean);

const fileEnv = readEnvFile(process.env.FIG_BRIDGE_ENV || path.join(home, '.env'));
const present = v => (v !== undefined && String(v).trim() !== '' ? v : undefined);
const get = (key, fallback) => present(process.env[key]) ?? present(fileEnv[key]) ?? fallback;
const num = (key, fallback, { min, max, int, gt } = {}) => {
  const raw = get(key, fallback);
  const n = typeof raw === 'number' ? raw : Number(raw);
  const valid = Number.isFinite(n)
    && (gt === undefined || n > gt)
    && (min === undefined || n >= min)
    && (max === undefined || n <= max)
    && (!int || Number.isInteger(n));
  if (valid) return n;
  log(`invalid ${key}=${JSON.stringify(raw)}; using default ${fallback}`);
  return fallback;
};

const host = () => {
  const raw = String(get('FIG_BRIDGE_HOST', '127.0.0.1')).trim();
  const normalized = raw.toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return normalized;
  log(`non-loopback FIG_BRIDGE_HOST=${JSON.stringify(raw)} is not allowed; using 127.0.0.1`);
  return '127.0.0.1';
};

export const config = {
  home,
  port: num('FIG_BRIDGE_PORT', 3790, { min: 1, max: 65535, int: true }),
  host: host(),
  secret: String(get('FIG_BRIDGE_SECRET', '')).trim(),
  out: path.resolve(get('FIG_BRIDGE_OUT', path.join(process.cwd(), 'figma-exports'))),
  timeoutMs: num('FIG_BRIDGE_TIMEOUT_MS', 120_000, { gt: 0 }),
  maxText: num('FIG_BRIDGE_MAX_TEXT', 20_000, { min: 0 }),
  previewMax: num('FIG_BRIDGE_PREVIEW_MAX', 1200, { min: 0 }),
  dedupe: String(get('FIG_BRIDGE_DEDUPE', '1')).trim() !== '0',
  figmaToken: String(get('FIGMA_TOKEN', '')).trim(),
  restCacheHours: num('FIG_BRIDGE_REST_CACHE_HOURS', 24, { min: 0 }),
  skipPages: get('FIG_BRIDGE_SKIP_PAGES', 'capa|cover|thumbnail|descartad|discard|archiv|deprecat|lixeira|trash|rascunho|draft|wireframe|bench|refer[eê]nc|inspira|moodboard'),
  screenTypes: parseScreenTypes(get('FIG_BRIDGE_SCREEN_TYPES', 'FRAME,GROUP')),
  componentScreenMinSize: num('FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE', 320, { min: 0 }),
  snapshotScale: num('FIG_BRIDGE_SNAPSHOT_SCALE', 2, { gt: 0 }),
  snapshotCssDepth: num('FIG_BRIDGE_SNAPSHOT_CSS_DEPTH', 4, { min: 0, int: true }),
  snapshotLimit: num('FIG_BRIDGE_SNAPSHOT_LIMIT', 40, { min: 0 }),
  pluginWaitSec: num('FIG_BRIDGE_PLUGIN_WAIT_SEC', 120, { gt: 0 }),
  figmaApp: String(get('FIG_BRIDGE_FIGMA_APP', 'figma-linux-next')).trim(),
  figmaArgs: String(get('FIG_BRIDGE_FIGMA_ARGS', '')).trim().split(/\s+/).filter(Boolean),
  openTimeoutSec: num('FIG_BRIDGE_OPEN_TIMEOUT_SEC', 90, { gt: 0 }),
};
