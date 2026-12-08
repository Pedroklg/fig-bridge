import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.mjs';
import { OPEN_KINDS, parseFigmaUrl } from './figma-url.mjs';
import { copiesPath, readCopies, recordCopy } from './files.mjs';
import { cleanTitle, waitForPlugin, waitForPluginClient } from './wait.mjs';

export { waitForPlugin, waitForPluginClient };
export const parseOpenUrl = raw => parseFigmaUrl(raw, { allowKinds: OPEN_KINDS });

const RECENT_PORT_MS = 24 * 3600 * 1000;
const VIEW_ONLY_FALLBACK_SEC = 10;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toPosix = p => String(p || '').replace(/\\/g, '/');
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FLATPAK_ID_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,}$/;
const isPidAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
};

function expandHome(raw, homeDir = os.homedir()) {
  if (!raw) return raw;
  if (raw === '~') return homeDir;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(homeDir, raw.slice(2));
  return raw;
}

function uniquePaths(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const key = toPosix(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function detectInstallFromPath(p) {
  const posix = toPosix(p);
  let m = posix.match(/(?:^|\/)(?:var\/lib\/snapd\/)?snap\/bin\/([^/]+)$/);
  if (m) return { type: 'snap', snapName: m[1] };
  m = posix.match(/(?:^|\/)(?:var\/lib\/snapd\/)?snap\/([^/]+)\//);
  if (m && m[1] !== 'bin' && m[1] !== 'snapd' && m[1] !== 'core') return { type: 'snap', snapName: m[1] };
  m = posix.match(/(?:^|\/)(?:var\/lib\/flatpak|.*?\/\.local\/share\/flatpak)\/(?:app|exports\/bin)\/([^/]+)(?:\/|$)/);
  if (m) return { type: 'flatpak', flatpakId: m[1] };
  m = posix.match(/(?:^|\/)\.var\/app\/([^/]+)(?:\/|$)/);
  if (m) return { type: 'flatpak', flatpakId: m[1] };
  return null;
}

function resolveBinaryInfo(binary = config.figmaApp, {
  pathEnv = process.env.PATH || '',
  pathSep = path.delimiter,
  args = config.figmaArgs,
  env = process.env,
  readlink = fs.readlinkSync,
  realpath = fs.realpathSync,
  exists = fs.existsSync,
} = {}) {
  const bin = String(binary || '').trim();
  if (!bin) return { raw: '', real: null, chain: [], snapName: null, flatpakId: null };

  const hasSlash = bin.includes('/') || bin.includes('\\');
  const search = hasSlash
    ? [bin]
    : String(pathEnv).split(pathSep).filter(Boolean).map(d => path.join(d, bin));

  let raw = hasSlash ? bin : null;
  let real = null;
  for (const cand of search) {
    let resolvedReal = null;
    try { resolvedReal = realpath(cand); } catch {}
    if (resolvedReal || exists(cand)) {
      raw = cand;
      real = resolvedReal;
      break;
    }
  }

  const chain = [];
  if (raw) {
    chain.push(raw);
    let cur = raw;
    for (let i = 0; i < 8; i++) {
      try {
        const target = String(readlink(cur));
        const next = path.posix.isAbsolute(toPosix(target)) ? target : path.posix.resolve(path.posix.dirname(toPosix(cur)), toPosix(target));
        if (chain.some(x => toPosix(x) === toPosix(next))) break;
        chain.push(next);
        cur = next;
      } catch {
        break;
      }
    }
    if (real && !chain.some(x => toPosix(x) === toPosix(real))) chain.push(real);
  }

  let snapName = null;
  let flatpakId = null;
  for (const p of chain) {
    const info = detectInstallFromPath(p);
    if (info?.type === 'snap' && !snapName) snapName = info.snapName;
    if (info?.type === 'flatpak' && !flatpakId) flatpakId = info.flatpakId;
  }
  if (!snapName && real && toPosix(real) === '/usr/bin/snap' && raw) {
    snapName = path.posix.basename(toPosix(raw));
  }
  if (!flatpakId && raw) {
    const base = path.posix.basename(toPosix(raw));
    if (base === 'flatpak' && Array.isArray(args)) {
      const idx = args.indexOf('run');
      for (let i = idx >= 0 ? idx + 1 : 0; i < args.length; i++) {
        if (FLATPAK_ID_RE.test(args[i])) { flatpakId = args[i]; break; }
      }
    } else if (FLATPAK_ID_RE.test(base) && !/\.(?:appimage|sh|exe)$/i.test(base)) {
      flatpakId = base;
    }
  }
  if (!flatpakId && env?.FLATPAK_ID && (!chain.length || chain.some(p => toPosix(p).startsWith('/app/')))) {
    flatpakId = env.FLATPAK_ID;
  }

  return { raw, real, chain, snapName, flatpakId };
}

function extractUserDataDirArg(cmdline) {
  for (let i = 0; i < cmdline.length; i++) {
    const a = cmdline[i];
    if (a.startsWith('--user-data-dir=')) {
      const val = a.slice('--user-data-dir='.length).trim();
      if (val) return val;
    }
    if (a === '--user-data-dir' && cmdline[i + 1]) {
      const val = cmdline[i + 1].trim();
      if (val) return val;
    }
  }
  return null;
}

function scanRunningProcesses(binary, opts = {}) {
  const {
    procDir = '/proc',
    readlink = fs.readlinkSync,
    readdir = fs.readdirSync,
    readFile = fs.readFileSync,
  } = opts;
  const binInfo = resolveBinaryInfo(binary, opts);
  const binPosixReal = binInfo.real ? toPosix(binInfo.real) : null;
  const binPosixRaw = binInfo.raw ? toPosix(binInfo.raw) : null;
  const baseName = path.posix.basename(toPosix(binary || 'figma-linux-next'));
  const pids = new Set();
  const exes = [];
  let cmdlineUserDataDir = null;

  let entries = [];
  try { entries = readdir(procDir); } catch {}
  for (const name of entries) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let exe = '';
    try { exe = toPosix(String(readlink(path.join(procDir, name, 'exe'))).replace(/ \(deleted\)$/, '')); } catch {}
    let cmdline = [];
    try { cmdline = String(readFile(path.join(procDir, name, 'cmdline'), 'utf8')).split('\0').filter(Boolean); } catch {}

    let matched = false;
    if (binInfo.snapName) {
      matched = exe.startsWith(`/snap/${binInfo.snapName}/`) || exe.startsWith(`/var/lib/snapd/snap/${binInfo.snapName}/`);
    } else if (binInfo.flatpakId) {
      matched = exe.startsWith(`/var/lib/flatpak/app/${binInfo.flatpakId}/`)
        || exe.includes(`/.local/share/flatpak/app/${binInfo.flatpakId}/`)
        || ((exe === '/usr/bin/flatpak' || exe === '/usr/bin/bwrap' || exe.startsWith('/app/')) && cmdline.includes(binInfo.flatpakId));
    } else if (binPosixReal && binPosixReal !== '/usr/bin/snap') {
      matched = exe === binPosixReal;
    } else if (binPosixRaw && binPosixRaw !== '/usr/bin/snap') {
      matched = exe === binPosixRaw;
    } else if (baseName) {
      matched = exe.startsWith(`/snap/${baseName}/`) || exe.startsWith(`/var/lib/snapd/snap/${baseName}/`);
    }

    if (!matched) continue;
    pids.add(Number(name));
    if (exe) exes.push(exe);
    if (!cmdlineUserDataDir && cmdline.length) {
      cmdlineUserDataDir = extractUserDataDirArg(cmdline);
    }
  }
  return { binInfo, pids, exes, cmdlineUserDataDir };
}

function discoverCandidateDirs({ homeDir, xdgConfigHome, readdir = fs.readdirSync }) {
  const dirs = [
    xdgConfigHome ? path.join(xdgConfigHome, 'figma-linux-next') : null,
    path.join(homeDir, '.config', 'figma-linux-next'),
    path.join(homeDir, 'snap', 'figma-linux-next', 'current', '.config', 'figma-linux-next'),
  ];
  try {
    for (const entry of readdir(path.join(homeDir, 'snap'))) {
      if (entry.includes('figma')) dirs.push(path.join(homeDir, 'snap', entry, 'current', '.config', 'figma-linux-next'));
    }
  } catch {}
  try {
    for (const entry of readdir(path.join(homeDir, '.var', 'app'))) {
      dirs.push(path.join(homeDir, '.var', 'app', entry, 'config', 'figma-linux-next'));
    }
  } catch {}
  return uniquePaths(dirs);
}

export function resolveUserDataDir(binary = config.figmaApp, opts = {}) {
  const {
    homeDir = os.homedir(),
    xdgConfigHome = process.env.XDG_CONFIG_HOME || '',
    userDataDir: override = config.figmaUserDataDir,
    exists = fs.existsSync,
    stat = fs.statSync,
    now = Date.now(),
    recentMs = RECENT_PORT_MS,
  } = opts;

  if (override) {
    const dir = expandHome(override, homeDir);
    return { dir, source: 'config', candidates: [dir] };
  }

  const proc = scanRunningProcesses(binary, opts);
  const discovered = discoverCandidateDirs({ homeDir, xdgConfigHome, readdir: opts.readdir });

  if (proc.cmdlineUserDataDir) {
    const dir = expandHome(proc.cmdlineUserDataDir, homeDir);
    return { dir, source: 'cmdline', candidates: uniquePaths([dir, ...discovered]) };
  }

  let installType = null;
  if (proc.binInfo.snapName) installType = { type: 'snap', snapName: proc.binInfo.snapName };
  else if (proc.binInfo.flatpakId) installType = { type: 'flatpak', flatpakId: proc.binInfo.flatpakId };
  else {
    for (const exe of proc.exes) {
      const det = detectInstallFromPath(exe);
      if (det) { installType = det; break; }
    }
  }

  if (installType?.type === 'snap') {
    const dir = path.join(homeDir, 'snap', installType.snapName, 'current', '.config', 'figma-linux-next');
    return { dir, source: 'snap', candidates: uniquePaths([dir, ...discovered]) };
  }
  if (installType?.type === 'flatpak') {
    const dir = path.join(homeDir, '.var', 'app', installType.flatpakId, 'config', 'figma-linux-next');
    return { dir, source: 'flatpak', candidates: uniquePaths([dir, ...discovered]) };
  }

  const nativeDir = path.join(xdgConfigHome || path.join(homeDir, '.config'), 'figma-linux-next');
  const candidates = uniquePaths([nativeDir, ...discovered]);
  const hasRecentPort = d => {
    try {
      const st = stat(path.join(d, 'DevToolsActivePort'));
      return now - st.mtimeMs <= recentMs;
    } catch { return false; }
  };

  if (hasRecentPort(nativeDir) || exists(path.join(nativeDir, 'SingletonLock'))) {
    return { dir: nativeDir, source: 'native', candidates };
  }
  for (const cand of candidates) {
    if (hasRecentPort(cand)) return { dir: cand, source: 'recent-port', candidates };
  }
  return { dir: nativeDir, source: 'native', candidates };
}

export function assertOpenSupported() {
  if (process.platform !== 'linux') {
    throw new Error('open is only supported on Linux with figma-linux-next; on Windows/macOS open the link in Figma Desktop and run the plugin manually');
  }
  if (typeof WebSocket !== 'function') {
    throw new Error('the open command needs Node.js 22 or newer');
  }
}

async function fetchJson(url, timeoutMs = 3000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function findDevtoolsPortInfo(opts = {}) {
  const {
    binary = config.figmaApp,
    fetchJson: fj = fetchJson,
    readFile = fs.readFileSync,
  } = opts;
  const resolved = resolveUserDataDir(binary, opts);
  const checked = [];
  for (const dir of resolved.candidates) {
    const pFile = path.join(dir, 'DevToolsActivePort');
    checked.push(pFile);
    let raw;
    try { raw = readFile(pFile, 'utf8'); } catch { continue; }
    const port = Number(raw.split(/\r?\n/)[0]?.trim());
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    try {
      const ver = await fj(`http://127.0.0.1:${port}/json/version`, 2000);
      if (ver && typeof ver === 'object') return { port, dir, portFile: pFile, checked };
    } catch {}
  }
  return { port: null, dir: resolved.dir, portFile: null, checked };
}

export async function findDevtoolsPort(opts = {}) {
  return (await findDevtoolsPortInfo(opts)).port;
}

export function singletonLockPid(
  lockPath = path.join(resolveUserDataDir().dir, 'SingletonLock'),
  { readlink = fs.readlinkSync, isAlive = isPidAlive } = {},
) {
  try {
    const m = String(readlink(lockPath)).match(/-(\d+)$/);
    if (!m) return null;
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
    return isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function findRunningPids(binary, opts = {}) {
  const { readlink = fs.readlinkSync, isAlive = isPidAlive } = opts;
  const { pids } = scanRunningProcesses(binary, opts);
  if (opts.lockPath) {
    const lockPid = singletonLockPid(opts.lockPath, { readlink, isAlive });
    if (lockPid) pids.add(lockPid);
  } else {
    const { candidates } = resolveUserDataDir(binary, opts);
    for (const dir of candidates) {
      const lockPid = singletonLockPid(path.join(dir, 'SingletonLock'), { readlink, isAlive });
      if (lockPid) pids.add(lockPid);
    }
  }
  return [...pids];
}

function forwardToRunning(binary, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: 'ignore' });
    let done = false;
    const finish = fn => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => { child.unref(); finish(resolve); }, 10_000);
    child.once('error', err => finish(() => reject(new Error(`failed to run ${binary}: ${err.message}`))));
    child.once('close', () => finish(resolve));
  });
}

export async function launch({ url, restart = false }) {
  assertOpenSupported();
  const binary = config.figmaApp;
  const extraArgs = config.figmaArgs;

  const existing = await findDevtoolsPortInfo({ binary });
  if (existing.port) {
    await forwardToRunning(binary, [...extraArgs, url]);
    return existing.port;
  }

  const pids = findRunningPids(binary);
  if (pids.length) {
    if (!restart) {
      throw new Error('figma-linux-next is running without remote debugging; close it or pass --restart (it restores your tabs)');
    }
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    const stopDeadline = Date.now() + 10_000;
    while (Date.now() < stopDeadline && findRunningPids(binary).length) await sleep(250);
    if (findRunningPids(binary).length) {
      throw new Error('figma-linux-next did not exit within 10s; close it manually and try again');
    }
  }

  for (const p of existing.checked) { try { fs.rmSync(p, { force: true }); } catch {} }
  const allChecked = new Set(existing.checked);
  let spawnErr = null;
  let exitFailure = null;
  let wake = null;
  const child = spawn(binary, [...extraArgs, '--remote-debugging-port=0', url], { detached: true, stdio: 'ignore' });
  child.once('error', err => { spawnErr = err; wake?.(); });
  child.once('exit', (code, signal) => {
    if (signal || (code !== null && code !== 0)) {
      exitFailure = signal ? `signal ${signal}` : `code ${code}`;
      wake?.();
    }
  });
  child.unref();

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (spawnErr) throw new Error(`failed to launch ${binary}: ${spawnErr.message}`);
    if (exitFailure) throw new Error(`${binary} exited immediately (${exitFailure})`);
    const info = await findDevtoolsPortInfo({ binary });
    for (const p of info.checked) allChecked.add(p);
    if (info.port) return info.port;
    await new Promise(r => {
      const t = setTimeout(() => { wake = null; r(); }, 300);
      wake = () => { clearTimeout(t); wake = null; r(); };
    });
  }
  if (spawnErr) throw new Error(`failed to launch ${binary}: ${spawnErr.message}`);
  if (exitFailure) throw new Error(`${binary} exited immediately (${exitFailure})`);
  throw new Error(`${binary} did not expose remote debugging within 30s (checked: ${[...allChecked].join(', ')})`);
}

export async function connectCdp(wsUrl, { deadline = Date.now() + 15_000, openTimeoutMs = 10_000, sendTimeoutMs = 15_000 } = {}) {
  const openMs = Math.min(openTimeoutMs, deadline - Date.now());
  if (openMs <= 0) throw new Error('CDP WebSocket open timed out');
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  const failAll = err => {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  await new Promise((resolve, reject) => {
    let settled = false;
    const done = fn => val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(done(() => {
      try { ws.close(); } catch {}
      reject(new Error(`CDP WebSocket open timed out after ${openMs}ms`));
    }), openMs);
    ws.addEventListener('open', done(resolve), { once: true });
    ws.addEventListener('error', done(() => reject(new Error('CDP WebSocket connection failed'))), { once: true });
    ws.addEventListener('close', done(() => reject(new Error('CDP WebSocket closed'))), { once: true });
  });
  ws.addEventListener('message', ev => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    msg.error ? p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`)) : p.resolve(msg.result);
  });
  ws.addEventListener('close', () => failAll(new Error('CDP WebSocket closed')));
  ws.addEventListener('error', () => failAll(new Error('CDP WebSocket error')));
  return {
    send(method, params = {}) {
      if (closed) return Promise.reject(new Error('CDP WebSocket closed'));
      const waitMs = Math.min(sendTimeoutMs, deadline - Date.now());
      if (waitMs <= 0) return Promise.reject(new Error(`CDP ${method} timed out`));
      const id = ++nextId;
      let timer;
      const req = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try { ws.send(JSON.stringify({ id, method, params })); }
        catch (e) { pending.delete(id); reject(e); }
      });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out`));
        }, waitMs);
      });
      return Promise.race([req, timeout]).finally(() => clearTimeout(timer));
    },
    close() {
      failAll(new Error('CDP WebSocket closed'));
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) try { ws.close(); } catch {}
    },
  };
}

async function dispatchKey(cdp, key, code, vk, modifiers = 0) {
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// 'view' or 'edit' once the toolbar shows either; '' while the editor UI is still loading
const VIEW_ONLY_PROBE = `(() => {
  if (document.querySelector('[data-testid*="view-only" i], [data-testid*="view_only" i], [data-testid*="request-edit" i], [data-testid*="ask-to-edit" i]')) return 'view';
  const re = /^(?:view only|can view|ask to edit|request edit access|get admin access|request sent|somente visualiza[cç][aã]o|somente leitura|pedir acesso para editar|solicitar edi[cç][aã]o|s[oó]lo lectura|solo lectura)$/i;
  for (const el of document.querySelectorAll('button, [role="button"], [aria-label]')) {
    const aria = (el.getAttribute('aria-label') || '').trim();
    const text = (el.textContent || '').trim();
    if ((aria && aria.length <= 40 && re.test(aria)) || (text && text.length <= 40 && re.test(text))) return 'view';
  }
  if (document.querySelector('[data-testid="Rectangle-tool"], [data-testid="Pen-tool"], [data-testid="Frame-tool"]')) return 'edit';
  return '';
})()`;

export async function detectViewOnly(cdp, { waitMs = 10_000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const res = await cdp.send('Runtime.evaluate', { expression: VIEW_ONLY_PROBE, returnByValue: true });
    const state = res?.result?.value;
    if (state === 'view') return true;
    if (state === 'edit' || Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

const FILE_KEY_RE = /figma\.com\/(?:design|file)\/([A-Za-z0-9]+)(?:[/?#]|$)/;

function withNodeId(rawUrl, nodeIdParam) {
  if (!nodeIdParam) return rawUrl;
  const u = new URL(rawUrl);
  u.searchParams.set('node-id', nodeIdParam);
  return u.toString();
}

function stripNodeId(rawUrl) {
  const u = new URL(rawUrl);
  u.searchParams.delete('node-id');
  return u.toString();
}

function nameFromUrl(rawUrl) {
  try {
    const segs = new URL(rawUrl).pathname.split('/').filter(Boolean);
    return segs[2] ? decodeURIComponent(segs[2]).replace(/-/g, ' ') : '';
  } catch {
    return '';
  }
}

export function formatCopyAge(createdAt, now = Date.now()) {
  const ts = Date.parse(createdAt || '');
  if (!Number.isFinite(ts)) return 'unknown age';
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

async function waitForFileTarget({ port, key, timeoutMs, fetchJson: fj = fetchJson, connectCdp: cdpConnect = connectCdp }) {
  const fileTabRe = new RegExp(`figma\\.com/(?:design|file)/${escapeRegex(key)}(?:[/?#]|$)`);
  const deadline = Date.now() + timeoutMs;
  let loginSeenAt = 0;

  while (Date.now() < deadline) {
    let targets = [];
    try { targets = await fj(`http://127.0.0.1:${port}/json/list`); } catch { await sleep(400); continue; }

    const pages = targets.filter(t => t.type === 'page');
    const target = pages.find(t => t.webSocketDebuggerUrl && fileTabRe.test(t.url || ''));
    if (pages.some(t => /figma\.com\/login/i.test(t.url || '')) && !loginSeenAt) loginSeenAt = Date.now();

    if (!target) {
      if (loginSeenAt && Date.now() - loginSeenAt >= 8_000) throw new Error('log in to Figma in figma-linux-next first');
      await sleep(400);
      continue;
    }

    let cdp;
    try {
      cdp = await cdpConnect(target.webSocketDebuggerUrl, { deadline });
      let title = '';
      let titleWaitUntil = 0;
      let ready = false;

      while (Date.now() < deadline) {
        const res = await cdp.send('Runtime.evaluate', {
          expression: '({ ready: document.readyState, hasCanvas: !!document.querySelector("canvas"), url: location.href, title: document.title })',
          returnByValue: true,
        });
        const val = res?.result?.value;
        if (val?.url && /figma\.com\/login/i.test(val.url)) {
          throw Object.assign(new Error('log in to Figma in figma-linux-next first'), { fatal: true });
        }
        if (val?.ready === 'complete' && val?.hasCanvas) {
          title = cleanTitle(val.title) || cleanTitle(target.title);
          if (!title || title.toLowerCase() === 'figma') {
            if (!titleWaitUntil) titleWaitUntil = Math.min(deadline, Date.now() + 5_000);
            if (Date.now() < titleWaitUntil) { await sleep(400); continue; }
            title = '';
          }
          ready = true;
          break;
        }
        await sleep(400);
      }

      if (!ready) throw Object.assign(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for Figma editor canvas to load`), { fatal: true });
      return { cdp, target, title, deadline };
    } catch (e) {
      cdp?.close();
      if (e.fatal || Date.now() >= deadline) throw e;
      await sleep(400);
    }
  }

  if (loginSeenAt) throw new Error('log in to Figma in figma-linux-next first');
  throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for Figma file tab (${key})`);
}

async function runQuickActions(cdp, text, { devMode = false } = {}) {
  // Validated Quick Actions sequence in figma-linux-next
  const startedAt = Date.now();
  await cdp.send('Page.bringToFront');
  await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("canvas")?.focus(); window.focus()' });
  await dispatchKey(cdp, 'Escape', 'Escape', 27);
  await sleep(300);
  if (devMode) {
    await dispatchKey(cdp, 'D', 'KeyD', 68, 8);
    await sleep(800);
  }
  await dispatchKey(cdp, '/', 'Slash', 191, 2);
  await sleep(900);
  await cdp.send('Input.insertText', { text });
  await sleep(1200);
  return startedAt;
}

export async function openAndRunPlugin({ port, key, pluginName = 'fig-bridge', devMode = false, timeoutMs = config.openTimeoutSec * 1000, _deps = {} }) {
  if (!_deps.skipPlatformCheck) assertOpenSupported();
  const cdpPort = port ?? await findDevtoolsPort();
  if (!cdpPort) throw new Error('figma-linux-next remote debugging port is not reachable');

  const { cdp, title } = await waitForFileTarget({ port: cdpPort, key, timeoutMs, fetchJson: _deps.fetchJson, connectCdp: _deps.connectCdp });
  try {
    const startedAt = await runQuickActions(cdp, pluginName, { devMode });
    await dispatchKey(cdp, 'Enter', 'Enter', 13);
    return { title, startedAt };
  } finally {
    cdp.close();
  }
}

const DUP_DIALOG_TITLE_RE = /where do you want your duplicate/i;

const DUP_DIALOG_SEL = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const DUP_CLICKABLE_SEL = 'button, [role="button"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], [role="link"], a[href], [tabindex]:not([tabindex="-1"])';

// mark: remember open dialogs, so a later picker level only accepts a dialog that is new or retitled
// otherwise: { found: true, title, options: [{ label, x, y }], cancel } or { found: false, visible: [panel names] }
export const dupDialogProbe = ({ mark = false, allowNew = false } = {}) => `(() => {
  const re = ${DUP_DIALOG_TITLE_RE};
  const sel = '${DUP_DIALOG_SEL}';
  const clickable = ${JSON.stringify(DUP_CLICKABLE_SEL)};
  const vis = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const text = el => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  const label = el => text(el) || (el.getAttribute('aria-label') || '').trim();
  const center = el => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; };
  const firstHeading = el => { const h = el.querySelector('h1, h2, h3, h4, [role="heading"]'); return h ? text(h) : ''; };
  const sidePanel = d => /^(comments|coment[aá]rios|layers|camadas|assets|recursos|properties|propriedades|design|prototype|protótipo|inspect|dev mode)$/i.test((d.getAttribute('aria-label') || '').trim());
  const dialogs = [...document.querySelectorAll(sel)].filter(vis);
  const seen = window.__figBridgeDupSeen || (window.__figBridgeDupSeen = new WeakMap());
  if (${mark}) { for (const d of dialogs) seen.set(d, firstHeading(d)); return null; }

  let heading = null;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (re.test(n.nodeValue || '') && n.parentElement && vis(n.parentElement)) { heading = n.parentElement; break; }
  }
  let dlg = heading ? heading.closest(sel) : null;
  let title = heading ? text(heading) : '';
  if (!heading && ${allowNew}) {
    // a wrapper around an already-open panel is not a new dialog, even if its first heading changed
    const fresh = dialogs.filter(d => !sidePanel(d) && (!seen.has(d) || seen.get(d) !== firstHeading(d))
      && !dialogs.some(o => o !== d && d.contains(o) && seen.has(o)));
    dlg = fresh.find(d => !fresh.some(o => o !== d && d.contains(o))) || null;
    title = dlg ? firstHeading(dlg) || text(dlg).slice(0, 80) : '';
  }
  if (!heading && !dlg) {
    return { found: false, visible: dialogs.map(d => (d.getAttribute('aria-label') || firstHeading(d)).slice(0, 60)).filter(Boolean) };
  }

  const isCancel = el => /^(cancel|cancelar)$/i.test(label(el));
  const isClose = t => /^(cancel|close|back|done|cancelar|fechar|voltar)$/i.test(t);
  // the modal box is the smallest ancestor of the title that holds a Cancel button, never wider than its dialog
  let box = heading || dlg;
  if (heading) {
    while (box !== dlg && box.parentElement && ![...box.querySelectorAll(clickable)].some(isCancel)) box = box.parentElement;
    if (![...box.querySelectorAll(clickable)].some(isCancel)) box = dlg || heading.parentElement;
  }
  // clickables inside another dialog (Comments, Layers, ...) belong to a side panel
  const cands = [...box.querySelectorAll(clickable)].filter(el => vis(el) && el.closest(sel) === dlg);
  let opts = cands.filter(el => label(el) && !isClose(label(el)) && label(el) !== title && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  opts = opts.filter(el => opts.filter(o => o !== el && el.contains(o)).length < 2);
  opts = opts.filter(el => !opts.some(o => o !== el && o.contains(el)));
  const labels = new Set();
  const options = [];
  for (const el of opts) { const l = label(el); if (!labels.has(l)) { labels.add(l); options.push({ label: l, ...center(el) }); } }
  const cancelEl = cands.find(isCancel);
  return { found: true, title, options, cancel: cancelEl ? center(cancelEl) : null };
})()`;

async function probeDupDialog(cdp, allowNew = false) {
  const res = await cdp.send('Runtime.evaluate', { expression: dupDialogProbe({ allowNew }), returnByValue: true }).catch(() => null);
  const v = res?.result?.value;
  if (v?.found === false) return { found: false, visible: Array.isArray(v.visible) ? v.visible : [] };
  return v?.found && Array.isArray(v.options) ? v : null;
}

async function clickAt(cdp, { x, y }) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

async function closeDupDialog(cdp, allowNew) {
  try {
    if (!(await probeDupDialog(cdp, allowNew))?.found) return;
    await dispatchKey(cdp, 'Escape', 'Escape', 27);
    await sleep(300);
    const still = await probeDupDialog(cdp, allowNew);
    if (still?.cancel) await clickAt(cdp, still.cancel);
  } catch {}
}

function chooseDuplicateDestination(options, team, level = 0) {
  if (team) {
    const t = team.trim().toLowerCase();
    const exact = options.filter(o => o.label.toLowerCase() === t);
    const hits = exact.length ? exact : options.filter(o => o.label.toLowerCase().includes(t));
    if (hits.length === 1) return hits[0];
  }
  if (options.length === 1) return options[0];
  if (level > 0) {
    const drafts = options.filter(o => /\bdrafts?\b|rascunhos?/i.test(o.label));
    if (drafts.length === 1) return drafts[0];
  }
  return null;
}

const quoteList = items => items.map(s => JSON.stringify(s)).join(', ');

async function duplicateInQuickActions({ port, key, title, timeoutMs, dupWaitMs = 20_000, team = config.openDuplicateTeam, fetchJson: fj = fetchJson, connectCdp: cdpConnect = connectCdp }) {
  let knownTargets = [];
  try { knownTargets = await fj(`http://127.0.0.1:${port}/json/list`); } catch {}
  const knownIds = new Set(knownTargets.filter(t => t.type === 'page').map(t => t.id));

  const { cdp, target, title: loadedTitle } = await waitForFileTarget({ port, key, timeoutMs, fetchJson: fj, connectCdp: cdpConnect });
  const origTitle = title || loadedTitle;
  const name = origTitle || key;
  try {
    await runQuickActions(cdp, 'Duplicate to your drafts');
    const menuCheck = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const items = [...document.querySelectorAll('[role="option"], [role="menuitem"]')].filter(el => el.offsetParent !== null);
        if (!items.length) return { seen: false };
        const hit = items.find(el => /duplicate to your drafts/i.test(el.textContent || ''));
        if (!hit) return { seen: true, available: false };
        const disabled = hit.getAttribute('aria-disabled') === 'true' || hit.hasAttribute('disabled');
        return { seen: true, available: !disabled };
      })()`,
      returnByValue: true,
    }).catch(() => null);
    const status = menuCheck?.result?.value;
    if (status?.seen && !status.available) {
      await dispatchKey(cdp, 'Escape', 'Escape', 27);
      throw new Error(`cannot duplicate "${name}": "Duplicate to your drafts" is unavailable (the file owner may have disallowed copying)`);
    }
    await dispatchKey(cdp, 'Enter', 'Enter', 13);

    const waitMs = Math.min(timeoutMs, dupWaitMs);
    const deadline = Date.now() + waitMs;
    let seen = null;
    let otherPanels = [];
    let lastSig = '';
    const picked = [];
    while (Date.now() < deadline) {
      let targets = [];
      try { targets = await fj(`http://127.0.0.1:${port}/json/list`); } catch {}
      for (const t of targets) {
        if (t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
        const m = (t.url || '').match(FILE_KEY_RE);
        if (!m || m[1] === key) continue;
        if (!knownIds.has(t.id) || t.id === target.id) {
          return { copyKey: m[1], copyUrl: t.url, origTitle };
        }
      }

      const dlg = await probeDupDialog(cdp, picked.length > 0);
      if (dlg?.found === false) otherPanels = dlg.visible;
      else if (dlg) {
        seen = dlg;
        const labels = dlg.options.map(o => o.label);
        const sig = `${dlg.title}\n${labels.join('\n')}`;
        if (sig !== lastSig) {
          lastSig = sig;
          const pick = chooseDuplicateDestination(dlg.options, team, picked.length);
          if (!pick) {
            await closeDupDialog(cdp, picked.length > 0);
            const why = team && !picked.length
              ? `open.duplicateTeam ${JSON.stringify(team)} matches none of the destinations Figma offers in "${dlg.title}": ${quoteList(labels)}`
              : `Figma asks "${dlg.title}" and offers ${labels.length ? `several destinations: ${quoteList(labels)}` : 'no destination fig-bridge can click'}`;
            throw new Error(`cannot duplicate "${name}": ${why}. Set open.duplicateTeam in ~/.fig-bridge/config.json (or FIG_BRIDGE_OPEN_DUPLICATE_TEAM) to one of these names and run open again.`);
          }
          picked.push(pick.label);
          await cdp.send('Runtime.evaluate', { expression: dupDialogProbe({ mark: true }) }).catch(() => {});
          await clickAt(cdp, pick);
        }
      }
      await sleep(400);
    }

    if (seen) await closeDupDialog(cdp, picked.length > 0);
    const onScreen = seen
      ? `last dialog seen: "${seen.title}" with options ${quoteList(seen.options.map(o => o.label)) || 'none'}${picked.length ? `; picked ${quoteList(picked)}` : ''}`
      : `no "Where do you want your duplicate?" dialog was seen after "Duplicate to your drafts"${otherPanels.length ? `; other open panels: ${quoteList(otherPanels)}` : ''}`;
    throw new Error(`cannot duplicate "${name}": no copy tab appeared within ${Math.round(waitMs / 1000)}s (${onScreen})`);
  } finally {
    cdp.close();
  }
}

async function runPluginWithRetries({ hub, port, key, devMode = false, pluginName, onTick, excludeIds, _deps = {} }) {
  const waitClient = _deps.waitForPluginClient || waitForPluginClient;
  const timeoutMs = _deps.timeoutMs ?? config.openTimeoutSec * 1000;
  const attempts = 3;
  for (let i = 1; ; i++) {
    // the editor can accept keys before Quick Actions is ready, so retry
    const { title, startedAt } = await openAndRunPlugin({ port, key, pluginName, devMode: devMode && i === 1, timeoutMs, _deps });
    try {
      const client = await waitClient(hub, title, i < attempts ? 30 : config.pluginWaitSec, onTick, startedAt, { excludeIds });
      return { client, title };
    } catch (e) {
      if (i >= attempts) throw e;
    }
  }
}

export async function openFigmaFile(hub, {
  url,
  restart = false,
  devMode = false,
  duplicate = config.openDuplicate,
  freshCopy = false,
  duplicateTeam = config.openDuplicateTeam,
  pluginName = 'fig-bridge',
  onTick,
  _deps = {},
}) {
  const parsed = parseOpenUrl(url);
  if (!_deps.skipPlatformCheck) assertOpenSupported();
  if (hub.role === 'error') throw new Error(hub.error);
  if (duplicate !== 'auto' && duplicate !== true && duplicate !== false) {
    throw new Error(`invalid duplicate option: ${JSON.stringify(duplicate)} (expected "auto", true, or false)`);
  }

  const origNodeIdParam = new URL(parsed.url).searchParams.get('node-id');
  const copiesFile = _deps.copiesFile || copiesPath();
  const launchFn = _deps.launch || launch;
  const fj = _deps.fetchJson || fetchJson;
  const cdpConnect = _deps.connectCdp || connectCdp;
  const waitClient = _deps.waitForPluginClient || waitForPluginClient;
  const viewOnlyWaitSec = _deps.viewOnlyWaitSec ?? VIEW_ONLY_FALLBACK_SEC;
  const dupWaitMs = _deps.dupWaitMs ?? 20_000;
  const timeoutMs = _deps.timeoutMs ?? config.openTimeoutSec * 1000;

  const knownClientIds = new Set(((await hub.status()).files || []).map(f => f.id).filter(Boolean));
  const shouldDuplicate = duplicate === true || (duplicate === 'auto' && !devMode);

  if (shouldDuplicate && !freshCopy) {
    const existingCopy = readCopies(copiesFile)[parsed.key];
    if (existingCopy?.copyKey && existingCopy?.copyUrl) {
      const targetUrl = withNodeId(existingCopy.copyUrl, origNodeIdParam);
      const copyAge = formatCopyAge(existingCopy.createdAt);
      const port = await launchFn({ url: targetUrl, restart });
      let client, title;
      try {
        ({ client, title } = await runPluginWithRetries({ hub, port, key: existingCopy.copyKey, pluginName, onTick, excludeIds: knownClientIds, _deps }));
      } catch (e) {
        throw new Error(`${e.message} (recorded copy ${existingCopy.copyKey} failed to open; pass --fresh-copy / freshCopy: true to duplicate again)`);
      }
      return {
        file: client.file,
        clientId: client.id,
        title,
        url: targetUrl,
        key: existingCopy.copyKey,
        originalKey: parsed.key,
        originalUrl: parsed.url,
        originalName: existingCopy.originalName || title,
        duplicated: true,
        reusedCopy: true,
        copyAge,
        converted: parsed.converted,
      };
    }
  }

  const port = await launchFn({ url: parsed.url, restart });

  const duplicateAndConnect = async origTitle => {
    const dup = await duplicateInQuickActions({ port, key: parsed.key, title: origTitle, timeoutMs, dupWaitMs, team: duplicateTeam, fetchJson: fj, connectCdp: cdpConnect });
    const { client, title: copyTitle } = await runPluginWithRetries({ hub, port, key: dup.copyKey, pluginName, onTick, excludeIds: knownClientIds, _deps });
    const copyLink = withNodeId(dup.copyUrl, origNodeIdParam);
    recordCopy(parsed.key, {
      copyKey: dup.copyKey,
      copyUrl: stripNodeId(dup.copyUrl),
      createdAt: new Date().toISOString(),
      originalName: dup.origTitle || nameFromUrl(parsed.url),
      ...(copyTitle ? { copyName: copyTitle } : {}),
    }, copiesFile);
    return {
      file: client.file,
      clientId: client.id,
      title: copyTitle,
      url: copyLink,
      key: dup.copyKey,
      originalKey: parsed.key,
      originalUrl: parsed.url,
      originalName: dup.origTitle || copyTitle,
      duplicated: true,
      reusedCopy: false,
      copyAge: null,
      converted: parsed.converted,
    };
  };

  if (duplicate === true) {
    const { cdp, title } = await waitForFileTarget({ port, key: parsed.key, timeoutMs, fetchJson: fj, connectCdp: cdpConnect });
    cdp.close();
    return duplicateAndConnect(title);
  }

  if (duplicate === 'auto' && !devMode) {
    const { cdp, title } = await waitForFileTarget({ port, key: parsed.key, timeoutMs, fetchJson: fj, connectCdp: cdpConnect });
    let viewOnly = false;
    let startedAt = 0;
    try {
      viewOnly = await detectViewOnly(cdp, _deps.viewOnlyProbe);
      if (!viewOnly) {
        startedAt = await runQuickActions(cdp, pluginName);
        await dispatchKey(cdp, 'Enter', 'Enter', 13);
      }
    } finally {
      cdp.close();
    }
    if (viewOnly) return duplicateAndConnect(title);
    try {
      const client = await waitClient(hub, title, viewOnlyWaitSec, onTick, startedAt, { excludeIds: knownClientIds });
      return { file: client.file, clientId: client.id, title, url: parsed.url, key: parsed.key, duplicated: false, reusedCopy: false, copyAge: null, converted: parsed.converted };
    } catch {
      // the view-only toolbar can render after the first check; never duplicate an editable file just because the plugin was slow
      const again = await waitForFileTarget({ port, key: parsed.key, timeoutMs, fetchJson: fj, connectCdp: cdpConnect });
      let lateViewOnly = false;
      try {
        lateViewOnly = await detectViewOnly(again.cdp, _deps.viewOnlyProbe);
      } finally {
        again.cdp.close();
      }
      if (lateViewOnly) return duplicateAndConnect(title);
      try {
        const { client, title: t } = await runPluginWithRetries({ hub, port, key: parsed.key, devMode, pluginName, onTick, excludeIds: knownClientIds, _deps });
        return { file: client.file, clientId: client.id, title: t, url: parsed.url, key: parsed.key, duplicated: false, reusedCopy: false, copyAge: null, converted: parsed.converted };
      } catch (e) {
        throw new Error(`${e.message.replace(/\.$/, '')}. If the file is view-only, run open again with --duplicate (MCP duplicate: true).`);
      }
    }
  }

  const { client, title } = await runPluginWithRetries({ hub, port, key: parsed.key, devMode, pluginName, onTick, excludeIds: knownClientIds, _deps });
  return { file: client.file, clientId: client.id, title, url: parsed.url, key: parsed.key, duplicated: false, reusedCopy: false, copyAge: null, converted: parsed.converted };
}

export function groupOpenUrls(urls) {
  const groups = [];
  const byKey = new Map();
  const invalid = [];
  for (const rawUrl of urls) {
    let parsed;
    try { parsed = parseOpenUrl(rawUrl); }
    catch (e) { invalid.push({ rawUrl, error: e.message }); continue; }
    let g = byKey.get(parsed.key);
    if (!g) {
      g = { key: parsed.key, primary: parsed, urls: [parsed] };
      byKey.set(parsed.key, g);
      groups.push(g);
    } else {
      g.urls.push(parsed);
    }
  }
  return { groups, invalid };
}

export async function openFigmaFiles(hub, urls, {
  restart = false,
  devMode = false,
  duplicate = config.openDuplicate,
  freshCopy = false,
  pluginName = 'fig-bridge',
  snapshotOpts = null,
  onTick,
  onResult,
  openOne = openFigmaFile,
  runSnapshot,
  skipPlatformCheck = false,
} = {}) {
  const { groups, invalid } = groupOpenUrls(urls);
  if (!groups.length && invalid.length === 1) throw new Error(invalid[0].error);
  if (!skipPlatformCheck) assertOpenSupported();

  const results = [];
  let canRestart = Boolean(restart);

  for (const group of groups) {
    try {
      const opened = await openOne(hub, {
        url: group.primary.url,
        restart: canRestart,
        devMode,
        duplicate,
        freshCopy,
        pluginName,
        onTick,
      });
      canRestart = false;
      let snapRes = null;
      if (snapshotOpts && runSnapshot) {
        snapRes = await runSnapshot(hub, { ...snapshotOpts, clientId: opened.clientId });
      }
      const item = {
        key: group.key,
        url: opened.url,
        linkCount: group.urls.length,
        ok: true,
        file: opened.file,
        clientId: opened.clientId,
        duplicated: Boolean(opened.duplicated),
        reusedCopy: Boolean(opened.reusedCopy),
        copyAge: opened.copyAge || null,
        converted: Boolean(group.primary.converted),
        snapshot: snapRes,
      };
      results.push(item);
      onResult?.(item);
    } catch (e) {
      const item = {
        key: group.key,
        url: group.primary.url,
        linkCount: group.urls.length,
        ok: false,
        error: e.message,
      };
      results.push(item);
      onResult?.(item);
    }
  }

  for (const bad of invalid) {
    const item = { key: bad.rawUrl, url: bad.rawUrl, linkCount: 1, ok: false, error: bad.error };
    results.push(item);
    onResult?.(item);
  }

  return { results, ok: results.every(r => r.ok) };
}
