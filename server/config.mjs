import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.7.1';
export const log = (...parts) => process.stderr.write(`[fig-bridge] ${parts.join(' ')}\n`);

const present = v => (v !== undefined && String(v).trim() !== '' ? v : undefined);
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_SKIP_PAGES = 'capa|cover|thumbnail|descartad|discard|archiv|deprecat|lixeira|trash|rascunho|draft|wireframe|bench|refer[eê]nc|inspira|moodboard';

const home = present(process.env.FIG_BRIDGE_HOME) || path.join(os.homedir(), '.fig-bridge');
const envFile = present(process.env.FIG_BRIDGE_ENV) || path.join(home, '.env');
const configFile = present(process.env.FIG_BRIDGE_CONFIG) || path.join(home, 'config.json');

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

const TOP_KEYS = new Set(['$comment', 'port', 'host', 'out', 'timeoutMs', 'maxText', 'previewMax', 'dedupe', 'restCacheHours', 'snapshot', 'open']);
const SNAPSHOT_KEYS = new Set(['scale', 'cssDepth', 'limit', 'screenTypes', 'componentMinSize', 'skipPages', 'pluginWaitSec']);
const OPEN_KEYS = new Set(['app', 'args', 'timeoutSec', 'userDataDir', 'duplicate', 'duplicateTeam']);

function readConfigFile(file) {
  if (!fs.existsSync(file)) return {};
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    log(`invalid JSON in ${file} (${e.message}); using defaults`);
    return {};
  }
  if (!isPlainObject(parsed)) {
    log(`invalid config in ${file}: expected a JSON object; using defaults`);
    return {};
  }
  const unknown = Object.keys(parsed).filter(k => !TOP_KEYS.has(k));
  const section = (name, allowed) => {
    const val = parsed[name];
    if (val === undefined) return {};
    if (!isPlainObject(val)) {
      log(`invalid ${name}=${JSON.stringify(val)} in ${file}; using defaults`);
      return {};
    }
    for (const k of Object.keys(val)) if (!allowed.has(k)) unknown.push(`${name}.${k}`);
    return val;
  };
  const snapshot = section('snapshot', SNAPSHOT_KEYS);
  const open = section('open', OPEN_KEYS);
  if (unknown.length) log(`unknown key(s) in ${file}: ${unknown.join(', ')}`);
  return { ...parsed, snapshot, open };
}

export const parseScreenTypes = raw => (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
  .map(s => String(s).trim().toUpperCase())
  .filter(Boolean);

const fileEnv = readEnvFile(envFile);
const ignoredEnvKeys = Object.keys(fileEnv).filter(k => k.startsWith('FIG_BRIDGE_') && k !== 'FIG_BRIDGE_SECRET');
if (ignoredEnvKeys.length) {
  log(`ignoring non-secret key(s) in ${envFile}: ${ignoredEnvKeys.join(', ')}; settings moved to config.json (see docs/configuration.md)`);
}

const fileCfg = readConfigFile(configFile);
export const configPaths = { home, configFile, envFile };
export const configEntries = [];

function resolve(key, envKey, fallback, validate) {
  const envVal = present(process.env[envKey]);
  let raw, source, label;
  if (envVal !== undefined) {
    raw = envVal;
    source = 'env';
    label = envKey;
  } else {
    const [head, tail] = key.split('.');
    const bag = tail ? fileCfg[head] : fileCfg;
    const prop = tail || head;
    if (bag && Object.hasOwn(bag, prop) && bag[prop] !== undefined) {
      raw = bag[prop];
      source = 'config.json';
      label = key;
    } else {
      configEntries.push({ key, envKey, value: fallback, source: 'default' });
      return fallback;
    }
  }
  const res = validate(raw, source);
  if (res.ok) {
    configEntries.push({ key, envKey, value: res.value, source });
    return res.value;
  }
  const defText = typeof fallback === 'string' || Array.isArray(fallback) ? JSON.stringify(fallback) : fallback;
  log(res.msg ? res.msg(label, raw) : `invalid ${label}=${JSON.stringify(raw)}; using default ${defText}`);
  configEntries.push({ key, envKey, value: fallback, source: 'default' });
  return fallback;
}

const numRule = ({ min, max, int, gt } = {}) => raw => {
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  const valid = Number.isFinite(n)
    && (gt === undefined || n > gt)
    && (min === undefined || n >= min)
    && (max === undefined || n <= max)
    && (!int || Number.isInteger(n));
  return valid ? { ok: true, value: n } : { ok: false };
};

const hostRule = raw => {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false };
  const normalized = raw.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return { ok: true, value: normalized };
  return { ok: false, msg: (label, v) => `non-loopback ${label}=${JSON.stringify(v)} is not allowed; using 127.0.0.1` };
};

const nonEmptyStr = (map = v => v) => raw =>
  (typeof raw === 'string' && raw.trim() ? { ok: true, value: map(raw.trim()) } : { ok: false });

const dedupeRule = (raw, source) => {
  if (source === 'env') return { ok: true, value: String(raw).trim() !== '0' };
  return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false };
};

const screenTypesRule = raw => {
  if (typeof raw !== 'string' && (!Array.isArray(raw) || !raw.every(x => typeof x === 'string'))) return { ok: false };
  const parsed = parseScreenTypes(raw);
  return parsed.length ? { ok: true, value: parsed } : { ok: false };
};

const skipPagesRule = raw => {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false };
  try { new RegExp(raw, 'i'); return { ok: true, value: raw }; }
  catch { return { ok: false }; }
};

const argsRule = raw => {
  if (typeof raw === 'string') return { ok: true, value: raw.trim().split(/\s+/).filter(Boolean) };
  if (Array.isArray(raw) && raw.every(x => typeof x === 'string')) return { ok: true, value: raw.filter(s => s.trim() !== '') };
  return { ok: false };
};

const optionalStrRule = raw => (raw === null
  ? { ok: true, value: null }
  : (typeof raw === 'string' && raw.trim() ? { ok: true, value: raw.trim() } : { ok: false }));

const duplicateRule = (raw, source) => {
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'auto') return { ok: true, value: 'auto' };
    if (source === 'env') {
      if (s === 'true' || s === '1') return { ok: true, value: true };
      if (s === 'false' || s === '0') return { ok: true, value: false };
    }
  }
  return { ok: false };
};

function resolveSecret(envKey) {
  for (const [src, raw] of [['env', process.env[envKey]], ['.env', fileEnv[envKey]]]) {
    if (present(raw) === undefined) continue;
    configEntries.push({ key: envKey, envKey, value: 'set', source: src, secret: true });
    return String(raw).trim();
  }
  configEntries.push({ key: envKey, envKey, value: 'not set', source: 'default', secret: true });
  return '';
}

export const config = {
  home,
  port: resolve('port', 'FIG_BRIDGE_PORT', 3790, numRule({ min: 1, max: 65535, int: true })),
  host: resolve('host', 'FIG_BRIDGE_HOST', '127.0.0.1', hostRule),
  out: resolve('out', 'FIG_BRIDGE_OUT', path.resolve(process.cwd(), 'figma-exports'), nonEmptyStr(v => path.resolve(v))),
  timeoutMs: resolve('timeoutMs', 'FIG_BRIDGE_TIMEOUT_MS', 120_000, numRule({ gt: 0 })),
  maxText: resolve('maxText', 'FIG_BRIDGE_MAX_TEXT', 20_000, numRule({ min: 0 })),
  previewMax: resolve('previewMax', 'FIG_BRIDGE_PREVIEW_MAX', 1200, numRule({ min: 0 })),
  dedupe: resolve('dedupe', 'FIG_BRIDGE_DEDUPE', true, dedupeRule),
  restCacheHours: resolve('restCacheHours', 'FIG_BRIDGE_REST_CACHE_HOURS', 24, numRule({ min: 0 })),
  snapshotScale: resolve('snapshot.scale', 'FIG_BRIDGE_SNAPSHOT_SCALE', 2, numRule({ gt: 0 })),
  snapshotCssDepth: resolve('snapshot.cssDepth', 'FIG_BRIDGE_SNAPSHOT_CSS_DEPTH', 4, numRule({ min: 0, int: true })),
  snapshotLimit: resolve('snapshot.limit', 'FIG_BRIDGE_SNAPSHOT_LIMIT', 40, numRule({ min: 0 })),
  screenTypes: resolve('snapshot.screenTypes', 'FIG_BRIDGE_SCREEN_TYPES', ['FRAME', 'GROUP'], screenTypesRule),
  componentScreenMinSize: resolve('snapshot.componentMinSize', 'FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE', 320, numRule({ min: 0 })),
  skipPages: resolve('snapshot.skipPages', 'FIG_BRIDGE_SKIP_PAGES', DEFAULT_SKIP_PAGES, skipPagesRule),
  pluginWaitSec: resolve('snapshot.pluginWaitSec', 'FIG_BRIDGE_PLUGIN_WAIT_SEC', 120, numRule({ gt: 0 })),
  figmaApp: resolve('open.app', 'FIG_BRIDGE_FIGMA_APP', 'figma-linux-next', nonEmptyStr()),
  figmaArgs: resolve('open.args', 'FIG_BRIDGE_FIGMA_ARGS', [], argsRule),
  openTimeoutSec: resolve('open.timeoutSec', 'FIG_BRIDGE_OPEN_TIMEOUT_SEC', 90, numRule({ gt: 0 })),
  figmaUserDataDir: resolve('open.userDataDir', 'FIG_BRIDGE_FIGMA_USER_DATA_DIR', null, optionalStrRule),
  openDuplicate: resolve('open.duplicate', 'FIG_BRIDGE_OPEN_DUPLICATE', 'auto', duplicateRule),
  openDuplicateTeam: resolve('open.duplicateTeam', 'FIG_BRIDGE_OPEN_DUPLICATE_TEAM', null, optionalStrRule),
  secret: resolveSecret('FIG_BRIDGE_SECRET'),
  figmaToken: resolveSecret('FIGMA_TOKEN'),
};
