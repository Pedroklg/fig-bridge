import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.5.0';
export const log = (...parts) => process.stderr.write(`[fig-bridge] ${parts.join(' ')}\n`);

const home = process.env.FIG_BRIDGE_HOME || path.join(os.homedir(), '.fig-bridge');

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const values = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) values[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

const fileEnv = readEnvFile(process.env.FIG_BRIDGE_ENV || path.join(home, '.env'));
const get = (key, fallback) => process.env[key] ?? fileEnv[key] ?? fallback;
const num = (key, fallback) => {
  const raw = get(key, fallback);
  const n = typeof raw === 'number' ? raw : String(raw).trim() === '' ? NaN : Number(raw);
  if (Number.isFinite(n)) return n;
  log(`invalid ${key}=${JSON.stringify(raw)}; using default ${fallback}`);
  return fallback;
};

export const config = {
  home,
  port: num('FIG_BRIDGE_PORT', 3790),
  host: get('FIG_BRIDGE_HOST', '127.0.0.1'),
  out: path.resolve(get('FIG_BRIDGE_OUT', path.join(process.cwd(), 'figma-exports'))),
  timeoutMs: num('FIG_BRIDGE_TIMEOUT_MS', 120_000),
  maxText: num('FIG_BRIDGE_MAX_TEXT', 20_000),
  previewMax: num('FIG_BRIDGE_PREVIEW_MAX', 1200),
  dedupe: get('FIG_BRIDGE_DEDUPE', '1') !== '0',
  figmaToken: get('FIGMA_TOKEN', ''),
  restCacheHours: num('FIG_BRIDGE_REST_CACHE_HOURS', 24),
  skipPages: get('FIG_BRIDGE_SKIP_PAGES', 'capa|cover|thumbnail|descartad|discard|archiv|deprecat|lixeira|trash|rascunho|draft|wireframe|bench|refer[eê]nc|inspira|moodboard'),
  snapshotScale: num('FIG_BRIDGE_SNAPSHOT_SCALE', 2),
  snapshotCssDepth: num('FIG_BRIDGE_SNAPSHOT_CSS_DEPTH', 2),
  snapshotLimit: num('FIG_BRIDGE_SNAPSHOT_LIMIT', 40),
  pluginWaitSec: num('FIG_BRIDGE_PLUGIN_WAIT_SEC', 120),
};
