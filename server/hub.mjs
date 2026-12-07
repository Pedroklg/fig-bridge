import crypto from 'node:crypto';
import http from 'node:http';
import { config, log, VERSION } from './config.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'X-Fig-Bridge-Secret',
  'Access-Control-Allow-Private-Network': 'true',
};
const ACTIVE_MS = 30_000;
const POLL_MS = 20_000;
const MAX_BODY_BYTES = 1 * 1024 * 1024;
const MAX_RESULT_BYTES = 512 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 300;
const MAX_CACHE_BYTES = 50 * 1024 * 1024;
const UNCACHED = new Set([
  'get_selection', 'info', 'get_tokens', 'resolve_tokens',
  'snapshot_screen', 'snapshot_list',
  'export_png', 'export_png_bytes', 'export_batch', 'export_section_overview', 'export_svg', 'get_node_json',
]);
export const NO_FILE_MSG = 'no Figma file connected. In Figma Desktop open the file and run Plugins → Development → fig-bridge (keep its window open).';

export function compareVersions(a, b) {
  const parse = v => {
    const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
    return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' } : null;
  };
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre === pb.pre ? 0 : (pa.pre > pb.pre ? 1 : -1);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function approxBytes(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return value.length;
  try { return JSON.stringify(value)?.length || 0; } catch { return 0; }
}

function isConnError(e) {
  if (!e || e.remote) return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return false;
  if (e.cause?.name === 'TimeoutError' || e.cause?.name === 'AbortError') return false;
  const code = e.cause?.code || e.code || '';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || code === 'UND_ERR_SOCKET') return true;
  return e instanceof TypeError && /fetch failed/i.test(e.message);
}

function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let total = 0, done = false;
    const fail = err => { if (done) return; done = true; parts.length = 0; reject(err); };
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > max) {
      req.resume();
      return fail(Object.assign(new Error('payload too large'), { status: 413 }));
    }
    req.on('data', d => {
      if (done) return;
      total += d.length;
      if (total > max) return fail(Object.assign(new Error('payload too large'), { status: 413 }));
      parts.push(d);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
    req.on('error', fail);
    req.on('close', () => { if (!done && !req.complete) fail(new Error('request aborted')); });
  });
}

export class Hub {
  role = 'starting';
  error = null;
  server = null;
  clients = new Map();
  pending = new Map();
  cache = new Map();
  cacheBytes = 0;
  maxCacheBytes = MAX_CACHE_BYTES;
  seq = 0;
  becameLeaderAt = 0;
  takeoverPromise = null;
  leaderVersion = null;
  handoffVersion = null;
  steppingDown = false;
  stepDownPromise = null;
  activeHttp = 0;

  constructor({ version = VERSION, port, host } = {}) {
    this.version = version;
    this._port = port;
    this._host = host;
  }

  get port() { return this._port ?? config.port; }
  get host() { return this._host ?? config.host; }
  get allowedHosts() { return new Set([`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`]); }

  staleLeaderNote() {
    if (this.role !== 'follower' || !this.leaderVersion) return null;
    if (compareVersions(this.version, this.leaderVersion) <= 0) return null;
    return `leader is v${this.leaderVersion}, this session is v${this.version}; close old Claude Code sessions`;
  }

  async start() {
    if (!config.secret) {
      this.role = 'error';
      this.error = 'FIG_BRIDGE_SECRET is not set. Run the installer again (it generates one) and re-open the plugin.';
      log(this.error);
      return;
    }
    if (await this.listen()) return;
    if (await this.leaderAlive()) {
      this.role = 'follower';
      const note = this.staleLeaderNote();
      log(note ? `follower: ${note}` : `follower: using leader at ${this.base}`);
      return;
    }
    this.role = 'error';
    this.error = `port ${this.port} is used by another program. Free it, or set "port" in ~/.fig-bridge/config.json, run the installer again and re-import the plugin.`;
    log(this.error);
  }

  get base() {
    const h = this.host.includes(':') ? `[${this.host}]` : this.host;
    return `http://${h}:${this.port}`;
  }

  listen() {
    return new Promise(resolve => {
      const server = http.createServer((req, res) => this.route(req, res).catch(e => {
        const status = e.status || 500;
        if (!res.headersSent) res.writeHead(status, status === 413 ? { ...CORS, Connection: 'close' } : CORS);
        res.end(String(e.message));
        if (status === 413) req.socket?.destroySoon?.();
      }));
      server.once('error', () => resolve(false));
      try {
        server.listen(this.port, this.host, () => {
          this.server = server;
          this.role = 'leader';
          this.error = null;
          this.leaderVersion = null;
          this.handoffVersion = null;
          this.steppingDown = false;
          this.becameLeaderAt = Date.now();
          log(`v${this.version} leader at ${this.base}; outputs in ${config.out}`);
          resolve(true);
        });
      } catch (e) {
        log(`failed to listen on ${this.base}: ${e.message}`);
        resolve(false);
      }
    });
  }

  async leaderAlive() {
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(2000) });
      const data = await r.json();
      if (data?.name !== 'fig-bridge') return false;
      this.leaderVersion = typeof data.version === 'string' ? data.version : null;
      return true;
    } catch { return false; }
  }

  cacheDelete(key) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    this.cacheBytes -= entry.bytes;
  }

  cacheClearClient(clientId, keepV = null) {
    for (const [k, entry] of this.cache) {
      if (entry.clientId === clientId && (keepV === null || entry.v !== keepV)) this.cacheDelete(k);
    }
  }

  cacheSet(key, clientId, v, value) {
    this.cacheClearClient(clientId, v);
    this.cacheDelete(key);
    const bytes = approxBytes(value);
    if (bytes > this.maxCacheBytes) return;
    while (this.cache.size && (this.cache.size >= MAX_CACHE_ENTRIES || this.cacheBytes + bytes > this.maxCacheBytes)) {
      this.cacheDelete(this.cache.keys().next().value);
    }
    this.cache.set(key, { clientId, v, value, bytes });
    this.cacheBytes += bytes;
  }

  activeClients() {
    const now = Date.now();
    const busy = c => c.waiter || c.inflight.size;
    for (const [, c] of this.clients) if (now - c.lastSeen > 2 * ACTIVE_MS && !busy(c)) this.dropClient(c);
    return [...this.clients.values()].filter(c => now - c.lastSeen < ACTIVE_MS || busy(c));
  }

  async status() {
    if (this.role === 'follower') {
      const res = (await this.rpc('__status', {})).value;
      const note = this.staleLeaderNote();
      if (note && !res.warning) return { ...res, warning: note };
      return res;
    }
    return {
      role: this.role,
      error: this.error,
      version: this.version,
      files: this.activeClients().map(c => ({ id: c.id, file: c.file, page: c.page, fileKey: c.fileKey || undefined, since: c.firstSeen })),
    };
  }

  async pickClient(file, clientId) {
    let active = this.activeClients();
    if (!active.length && Date.now() - this.becameLeaderAt < 10_000) {
      for (let i = 0; i < 16 && !active.length; i++) { await sleep(500); active = this.activeClients(); }
    }
    if (!active.length) throw new Error(NO_FILE_MSG);
    if (clientId) {
      const exact = active.find(c => c.id === clientId);
      if (exact) return exact;
      throw new Error(`plugin client "${clientId}" is not connected. Connected: ${active.map(c => `"${c.file}"`).join(', ')}`);
    }
    if (file) {
      const q = file.toLowerCase();
      const hit = active.filter(c => c.fileKey === file || c.file.toLowerCase() === q);
      const loose = hit.length ? hit : active.filter(c => c.file.toLowerCase().includes(q));
      if (loose.length === 1) return loose[0];
      throw new Error(`file "${file}" ${loose.length ? 'is ambiguous' : 'is not connected'}. Connected: ${active.map(c => `"${c.file}"`).join(', ')}`);
    }
    if (active.length === 1) return active[0];
    throw new Error(`there are ${active.length} files connected; pass "file". Connected: ${active.map(c => `"${c.file}"`).join(', ')}`);
  }

  async call(cmd, args = {}, file, opts = {}) {
    if (this.role === 'error') throw new Error(this.error);
    const noCache = typeof opts === 'boolean' ? opts : Boolean(opts?.noCache);
    const timeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : undefined;
    const clientId = opts?.clientId || undefined;
    if (this.role === 'follower') return this.rpc(cmd, args, file, { noCache, timeoutMs, clientId });
    if (cmd === '__status') return { value: await this.status() };
    const client = await this.pickClient(file, clientId);
    if (cmd === '__wait_selection') return { value: await this.waitSelection(client, args.timeoutSec), client };
    if (UNCACHED.has(cmd) || client.v === '-1') return { value: await this.dispatch(client, cmd, args, timeoutMs), client, cached: false };
    const key = `${client.id}|${cmd}|${JSON.stringify(args)}`;
    const hit = this.cache.get(key);
    if (!noCache && hit && hit.v === client.v) return { value: hit.value, client, cached: true };
    const vBefore = client.v;
    const value = await this.dispatch(client, cmd, args, timeoutMs);
    if (client.v === vBefore && client.v !== '-1') this.cacheSet(key, client.id, client.v, value);
    else this.cacheClearClient(client.id, client.v);
    return { value, client, cached: false };
  }

  dispatch(client, cmd, args, timeoutMs = config.timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = String(++this.seq);
      const finish = fn => val => { clearTimeout(timer); client.inflight.delete(id); fn(val); this.maybeStepDown(); };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        client.inflight.delete(id);
        this.maybeStepDown();
        reject(new Error(`timed out after ${timeoutMs / 1000}s waiting for plugin (${cmd})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
      client.queue.push({ id, cmd, args });
      client.waiter?.();
    });
  }

  waitSelection(client, timeoutSec = 120) {
    if (this.clients.get(client.id) !== client) return Promise.resolve(null);
    return new Promise(resolve => {
      const fn = val => { clearTimeout(timer); resolve(val); };
      const timer = setTimeout(() => { client.selWaiters.delete(fn); resolve(null); }, timeoutSec * 1000);
      client.selWaiters.add(fn);
    });
  }

  maybeStepDown() {
    if (!this.handoffVersion || this.role !== 'leader' || this.steppingDown) return;
    if (this.activeHttp > 0 || this.pending.size > 0) return;
    this.stepDown(this.handoffVersion);
  }

  stepDown(nextVersion) {
    if (this.role !== 'leader' || this.steppingDown) return;
    this.steppingDown = true;
    this.handoffVersion = null;
    this.role = 'follower';
    this.leaderVersion = nextVersion || null;
    const srv = this.server;
    this.server = null;
    const clients = [...this.clients.values()];
    this.clients.clear();
    this.cache.clear();
    this.cacheBytes = 0;
    for (const c of clients) {
      if (c.waiter) { const w = c.waiter; c.waiter = null; w(); }
      for (const w of [...c.selWaiters]) { c.selWaiters.delete(w); w(null); }
    }
    log(`stepped down for newer follower v${nextVersion}; now follower`);
    if (srv) {
      this.stepDownPromise = new Promise(resolve => {
        srv.close(() => { this.steppingDown = false; this.stepDownPromise = null; resolve(); });
        srv.closeAllConnections();
      });
    } else {
      this.steppingDown = false;
    }
  }

  async takeOver() {
    if (this.role === 'leader') return true;
    if (!this.takeoverPromise) {
      this.takeoverPromise = (async () => {
        log('leader did not respond; trying to take over');
        for (let i = 0; i < 5; i++) {
          if (await this.listen()) return true;
          if (await this.leaderAlive()) return false;
          if (i < 4) await sleep(50);
        }
        return false;
      })().finally(() => { this.takeoverPromise = null; });
    }
    return this.takeoverPromise;
  }

  async rpc(cmd, args, file, opts = {}, retried = false) {
    if (this.role === 'leader') return this.call(cmd, args, file, opts);
    const noCache = typeof opts === 'boolean' ? opts : Boolean(opts?.noCache);
    const reqTimeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : undefined;
    const clientId = opts?.clientId || undefined;
    const timeoutMs = Math.max(reqTimeoutMs || config.timeoutMs, (Number(args?.timeoutSec) || 0) * 1000) + 15_000;
    try {
      const r = await fetch(`${this.base}/rpc`, {
        method: 'POST',
        headers: { 'X-Fig-Bridge-Secret': config.secret, 'X-Fig-Bridge-Version': this.version },
        body: JSON.stringify({ cmd, args, file, clientId, noCache, timeoutMs: reqTimeoutMs }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.status === 401) throw Object.assign(new Error('unauthorized (401): secret mismatch with leader; run the installer again and restart'), { remote: true });
      if (!r.ok) throw Object.assign(new Error(`leader HTTP ${r.status}: ${await r.text()}`), { remote: true });
      const out = await r.json();
      if (!out.ok) throw Object.assign(new Error(out.error), { remote: true });
      return { value: out.kind === 'bin' ? Buffer.from(out.data, 'base64') : out.data, client: out.client, cached: out.cached };
    } catch (e) {
      if (isConnError(e) && !retried) {
        if (await this.takeOver() || this.role === 'leader') return this.call(cmd, args, file, opts);
        return this.rpc(cmd, args, file, opts, true);
      }
      const note = this.staleLeaderNote();
      if (note && !String(e?.message || '').includes(note)) {
        e.message = `${e.message} (${note})`;
      }
      throw e;
    }
  }

  clientFor(url) {
    const id = url.searchParams.get('client') || 'default';
    let c = this.clients.get(id);
    if (!c) {
      c = {
        id, file: '', page: '', fileKey: '', v: '0',
        queue: [], inflight: new Set(), waiter: null, activeRes: null,
        selection: [], selectionAt: 0, selWaiters: new Set(),
        lastSeen: 0, firstSeen: Date.now(),
      };
      this.clients.set(id, c);
    }
    const prevV = c.v;
    for (const k of ['file', 'page', 'v']) if (url.searchParams.has(k)) c[k] = url.searchParams.get(k);
    if (c.v !== prevV) this.cacheClearClient(c.id, c.v);
    if (url.searchParams.get('key')) c.fileKey = url.searchParams.get('key');
    const started = Number(url.searchParams.get('started'));
    if (Number.isFinite(started) && started > 0) c.firstSeen = started;
    c.lastSeen = Date.now();
    return c;
  }

  async route(req, res) {
    const host = String(req.headers.host || '').toLowerCase();
    if (!this.allowedHosts.has(host)) { res.writeHead(403); return res.end('forbidden'); }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null') { res.writeHead(403); return res.end('forbidden'); }

    const url = new URL(req.url, this.base);
    const json = (code, obj) => { res.writeHead(code, { ...CORS, 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (url.pathname === '/health') return json(200, { name: 'fig-bridge', version: this.version });

    if (!secretMatches(req.headers['x-fig-bridge-secret'], config.secret)) {
      res.writeHead(401, CORS);
      return res.end('unauthorized');
    }

    if (req.method !== 'GET' || url.pathname !== '/next') {
      this.activeHttp++;
      let httpDone = false;
      const finishHttp = () => {
        if (httpDone) return;
        httpDone = true;
        this.activeHttp--;
        setImmediate(() => this.maybeStepDown());
      };
      res.once('finish', finishHttp);
      res.once('close', finishHttp);
    }

    if (req.method === 'GET' && url.pathname === '/next') {
      const c = this.clientFor(url);
      c.activeRes = res;
      if (c.waiter) { const prev = c.waiter; c.waiter = null; prev(); }
      res.on('close', () => { if (!res.writableEnded && c.activeRes === res) this.dropClient(c); });
      if (!c.queue.length) await new Promise(r => {
        const wake = () => { clearTimeout(t); if (c.waiter === wake) c.waiter = null; r(); };
        const t = setTimeout(wake, POLL_MS);
        c.waiter = wake;
      });
      if (res.writableEnded || res.destroyed || this.clients.get(c.id) !== c || c.activeRes !== res) {
        if (!res.writableEnded && !res.destroyed) return json(200, null);
        return;
      }
      c.lastSeen = Date.now();
      const job = c.queue.shift() || null;
      if (job) c.inflight.add(job.id);
      return json(200, job);
    }

    if (req.method === 'POST' && url.pathname === '/result') {
      const id = url.searchParams.get('id');
      const p = this.pending.get(id);
      let body;
      try { body = await readBody(req, MAX_RESULT_BYTES); }
      catch (e) { if (p) { this.pending.delete(id); p.reject(e); } throw e; }
      for (const c of this.clients.values()) if (c.inflight.has(id)) c.lastSeen = Date.now();
      if (p) {
        const kind = url.searchParams.get('kind');
        if (kind === 'error') {
          this.pending.delete(id);
          p.reject(new Error(body.toString()));
        } else if (kind === 'bin') {
          this.pending.delete(id);
          p.resolve(body);
        } else {
          let parsed;
          try { parsed = JSON.parse(body.toString()); }
          catch (e) {
            this.pending.delete(id);
            p.reject(new Error(`bad result from plugin: ${e.message}`));
            res.writeHead(400, CORS);
            return res.end('bad result');
          }
          this.pending.delete(id);
          p.resolve(parsed);
        }
      }
      res.writeHead(204, CORS); return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/event') {
      const ev = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString() || '{}');
      const c = this.clientFor(url);
      if (ev.type === 'selection') { c.selection = ev.nodes || []; c.selectionAt = Date.now(); for (const w of [...c.selWaiters]) { c.selWaiters.delete(w); w(c.selection); } }
      res.writeHead(204, CORS); return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      const followerVer = String(req.headers['x-fig-bridge-version'] || '').trim();
      if (followerVer && compareVersions(followerVer, this.version) > 0) {
        if (!this.handoffVersion || compareVersions(followerVer, this.handoffVersion) > 0) {
          this.handoffVersion = followerVer;
        }
      }
      const { cmd, args, file, clientId, noCache, timeoutMs } = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString());
      try {
        const r = await this.call(cmd, args, file, { noCache, timeoutMs, clientId });
        const bin = Buffer.isBuffer(r.value);
        return json(200, { ok: true, kind: bin ? 'bin' : 'json', data: bin ? r.value.toString('base64') : r.value, cached: r.cached, client: r.client && { id: r.client.id, file: r.client.file, page: r.client.page, fileKey: r.client.fileKey } });
      } catch (e) { return json(200, { ok: false, error: e.message }); }
    }

    res.writeHead(404, CORS); res.end();
  }

  dropClient(c) {
    if (this.clients.get(c.id) !== c) return;
    this.clients.delete(c.id);
    this.cacheClearClient(c.id);
    c.activeRes = null;
    if (c.waiter) {
      const w = c.waiter;
      c.waiter = null;
      w();
    }
    for (const w of [...c.selWaiters]) {
      c.selWaiters.delete(w);
      w(null);
    }
    const err = new Error(`the fig-bridge plugin in "${c.file}" closed`);
    for (const job of c.queue.splice(0)) {
      const p = this.pending.get(job.id);
      if (p) { this.pending.delete(job.id); p.reject(err); }
    }
    for (const id of [...c.inflight]) {
      c.inflight.delete(id);
      const p = this.pending.get(id);
      if (p) { this.pending.delete(id); p.reject(err); }
    }
    this.maybeStepDown();
  }

  stop() {
    this.handoffVersion = null;
    for (const c of [...this.clients.values()]) {
      if (c.waiter) {
        const w = c.waiter;
        c.waiter = null;
        w();
      }
      for (const w of [...c.selWaiters]) {
        c.selWaiters.delete(w);
        w(null);
      }
    }
    this.clients.clear();
    this.cache.clear();
    this.cacheBytes = 0;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(new Error('hub stopped'));
    }
    if (this.server) {
      this.server.closeAllConnections();
      this.server.close();
      this.server = null;
    }
  }
}
