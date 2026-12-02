import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.mjs';
import { OPEN_KINDS, parseFigmaUrl } from './figma-url.mjs';
import { cleanTitle, waitForPlugin } from './wait.mjs';

export { waitForPlugin };
export const parseOpenUrl = raw => parseFigmaUrl(raw, { allowKinds: OPEN_KINDS });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const userDataDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'figma-linux-next');
const portFile = () => path.join(userDataDir(), 'DevToolsActivePort');
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isPidAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
};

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

export async function findDevtoolsPort() {
  let raw;
  try { raw = fs.readFileSync(portFile(), 'utf8'); } catch { return null; }
  const port = Number(raw.split(/\r?\n/)[0]?.trim());
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  try {
    await fetchJson(`http://127.0.0.1:${port}/json/version`, 2000);
    return port;
  } catch { return null; }
}

function resolveBinary(binary) {
  const dirs = binary.includes('/') || binary.includes('\\')
    ? ['']
    : String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    try { return fs.realpathSync(dir ? path.join(dir, binary) : binary); } catch {}
  }
  return null;
}

export function singletonLockPid(
  lockPath = path.join(userDataDir(), 'SingletonLock'),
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

export function findRunningPids(
  binary,
  { procDir = '/proc', lockPath = path.join(userDataDir(), 'SingletonLock'), readlink = fs.readlinkSync, isAlive = isPidAlive } = {},
) {
  const pids = new Set();
  const exe = resolveBinary(binary);
  if (exe) {
    let entries = [];
    try { entries = fs.readdirSync(procDir); } catch {}
    for (const name of entries) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      try {
        const target = readlink(path.join(procDir, name, 'exe')).replace(/ \(deleted\)$/, '');
        if (target === exe) pids.add(Number(name));
      } catch {}
    }
  }
  const lockPid = singletonLockPid(lockPath, { readlink, isAlive });
  if (lockPid) pids.add(lockPid);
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

  const existing = await findDevtoolsPort();
  if (existing) {
    await forwardToRunning(binary, [...extraArgs, url]);
    return existing;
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

  try { fs.rmSync(portFile(), { force: true }); } catch {}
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
    const port = await findDevtoolsPort();
    if (port) return port;
    await new Promise(r => {
      const t = setTimeout(() => { wake = null; r(); }, 300);
      wake = () => { clearTimeout(t); wake = null; r(); };
    });
  }
  if (spawnErr) throw new Error(`failed to launch ${binary}: ${spawnErr.message}`);
  if (exitFailure) throw new Error(`${binary} exited immediately (${exitFailure})`);
  throw new Error(`${binary} did not expose remote debugging within 30s`);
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

export async function openAndRunPlugin({ port, key, pluginName = 'fig-bridge', devMode = false, timeoutMs = config.openTimeoutSec * 1000 }) {
  assertOpenSupported();
  const cdpPort = port ?? await findDevtoolsPort();
  if (!cdpPort) throw new Error('figma-linux-next remote debugging port is not reachable');

  const fileTabRe = new RegExp(`figma\\.com/(?:design|file)/${escapeRegex(key)}(?:[/?#]|$)`);
  const deadline = Date.now() + timeoutMs;
  let loginSeenAt = 0;
  let sentDevMode = false;

  while (Date.now() < deadline) {
    let targets = [];
    try { targets = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`); } catch { await sleep(400); continue; }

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
      cdp = await connectCdp(target.webSocketDebuggerUrl, { deadline });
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

      // Validated Quick Actions sequence in figma-linux-next
      const startedAt = Date.now();
      await cdp.send('Page.bringToFront');
      await cdp.send('Runtime.evaluate', { expression: 'document.querySelector("canvas")?.focus(); window.focus()' });
      await dispatchKey(cdp, 'Escape', 'Escape', 27);
      await sleep(300);
      if (devMode && !sentDevMode) {
        sentDevMode = true;
        await dispatchKey(cdp, 'D', 'KeyD', 68, 8);
        await sleep(800);
      }
      await dispatchKey(cdp, '/', 'Slash', 191, 2);
      await sleep(900);
      await cdp.send('Input.insertText', { text: pluginName });
      await sleep(1200);
      await dispatchKey(cdp, 'Enter', 'Enter', 13);

      return { title, startedAt };
    } catch (e) {
      if (e.fatal || Date.now() >= deadline) throw e;
      await sleep(400);
    } finally {
      cdp?.close();
    }
  }

  if (loginSeenAt) throw new Error('log in to Figma in figma-linux-next first');
  throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s waiting for Figma file tab (${key})`);
}

export async function openFigmaFile(hub, { url, restart = false, devMode = false, pluginName = 'fig-bridge', onTick }) {
  const parsed = parseOpenUrl(url);
  assertOpenSupported();
  if (hub.role === 'error') throw new Error(hub.error);
  const port = await launch({ url: parsed.url, restart });
  const attempts = 3;
  let file, title;
  for (let i = 1; !file; i++) {
    // the editor can accept keys before Quick Actions is ready, so retry
    let startedAt;
    ({ title, startedAt } = await openAndRunPlugin({ port, key: parsed.key, pluginName, devMode: devMode && i === 1 }));
    try { file = await waitForPlugin(hub, title, i < attempts ? 30 : config.pluginWaitSec, onTick, startedAt); }
    catch (e) { if (i >= attempts) throw e; }
  }
  return { file, title, url: parsed.url, key: parsed.key, converted: parsed.converted };
}
