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
const UNCACHED = new Set(['get_selection', 'info']);
const ALLOWED_HOSTS = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`, `[::1]:${config.port}`]);
export const NO_FILE_MSG = 'no Figma file connected. In Figma Desktop open the file and run Plugins → Development → fig-bridge (keep its window open).';

const sleep = ms => new Promise(r => setTimeout(r, ms));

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
  seq = 0;
  becameLeaderAt = 0;

  async start() {
    if (!config.secret) {
      this.role = 'error';
      this.error = 'FIG_BRIDGE_SECRET is not set. Run the installer again (it generates one) and re-open the plugin.';
      log(this.error);
      return;
    }
    if (await this.listen()) return;
    if (await this.leaderAlive()) { this.role = 'follower'; log(`follower: using leader at ${this.base}`); return; }
    this.role = 'error';
    this.error = `port ${config.port} is used by another program. Free it, or set FIG_BRIDGE_PORT in ~/.fig-bridge/.env, run the installer again and re-import the plugin.`;
    log(this.error);
  }

  get base() {
    const h = config.host.includes(':') ? `[${config.host}]` : config.host;
    return `http://${h}:${config.port}`;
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
      server.listen(config.port, config.host, () => {
        this.server = server;
        this.role = 'leader';
        this.error = null;
        this.becameLeaderAt = Date.now();
        log(`v${VERSION} leader at ${this.base}; outputs in ${config.out}`);
        resolve(true);
      });
    });
  }

  async leaderAlive() {
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(2000) });
      return (await r.json()).name === 'fig-bridge';
    } catch { return false; }
  }

  activeClients() {
    const now = Date.now();
    for (const [id, c] of this.clients) if (now - c.lastSeen > 2 * ACTIVE_MS && !c.waiter) this.clients.delete(id);
    return [...this.clients.values()].filter(c => now - c.lastSeen < ACTIVE_MS);
  }

  async status() {
    if (this.role === 'follower') return (await this.rpc('__status', {})).value;
    return { role: this.role, error: this.error, files: this.activeClients().map(c => ({ file: c.file, page: c.page, fileKey: c.fileKey || undefined, since: c.firstSeen })) };
  }

  async pickClient(file) {
    let active = this.activeClients();
    if (!active.length && Date.now() - this.becameLeaderAt < 10_000) {
      for (let i = 0; i < 16 && !active.length; i++) { await sleep(500); active = this.activeClients(); }
    }
    if (!active.length) throw new Error(NO_FILE_MSG);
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

  async call(cmd, args = {}, file) {
    if (this.role === 'error') throw new Error(this.error);
    if (this.role === 'follower') return this.rpc(cmd, args, file);
    if (cmd === '__status') return { value: await this.status() };
    const client = await this.pickClient(file);
    if (cmd === '__wait_selection') return { value: await this.waitSelection(client, args.timeoutSec), client };
    if (UNCACHED.has(cmd)) return { value: await this.dispatch(client, cmd, args), client, cached: false };
    const key = `${client.id}|${cmd}|${JSON.stringify(args)}`;
    const hit = this.cache.get(key);
    if (hit && hit.v === client.v) return { value: hit.value, client, cached: true };
    const value = await this.dispatch(client, cmd, args);
    if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, { v: client.v, value });
    return { value, client, cached: false };
  }

  dispatch(client, cmd, args) {
    return new Promise((resolve, reject) => {
      const id = String(++this.seq);
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timed out after ${config.timeoutMs / 1000}s waiting for plugin (${cmd})`)); }, config.timeoutMs);
      this.pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      client.queue.push({ id, cmd, args });
      client.waiter?.();
    });
  }

  waitSelection(client, timeoutSec = 120) {
    return new Promise(resolve => {
      const fn = () => { clearTimeout(timer); resolve(client.selection); };
      const timer = setTimeout(() => { client.selWaiters.delete(fn); resolve(null); }, timeoutSec * 1000);
      client.selWaiters.add(fn);
    });
  }

  async rpc(cmd, args, file, retried = false) {
    try {
      const r = await fetch(`${this.base}/rpc`, {
        method: 'POST',
        headers: { 'X-Fig-Bridge-Secret': config.secret },
        body: JSON.stringify({ cmd, args, file }),
        signal: AbortSignal.timeout(config.timeoutMs + 5000),
      });
      if (r.status === 401) throw Object.assign(new Error('unauthorized (401): secret mismatch with leader; run the installer again and restart'), { remote: true });
      if (!r.ok) throw Object.assign(new Error(`leader HTTP ${r.status}: ${await r.text()}`), { remote: true });
      const out = await r.json();
      if (!out.ok) throw Object.assign(new Error(out.error), { remote: true });
      return { value: out.kind === 'bin' ? Buffer.from(out.data, 'base64') : out.data, client: out.client, cached: out.cached };
    } catch (e) {
      if (e.remote || retried) throw e;
      log('leader did not respond; trying to take over');
      if (await this.listen()) return this.call(cmd, args, file);
      return this.rpc(cmd, args, file, true);
    }
  }

  clientFor(url) {
    const id = url.searchParams.get('client') || 'default';
    let c = this.clients.get(id);
    if (!c) { c = { id, file: '', page: '', fileKey: '', v: '0', queue: [], waiter: null, selection: [], selectionAt: 0, selWaiters: new Set(), lastSeen: 0, firstSeen: Date.now() }; this.clients.set(id, c); }
    for (const k of ['file', 'page', 'v']) if (url.searchParams.has(k)) c[k] = url.searchParams.get(k);
    if (url.searchParams.get('key')) c.fileKey = url.searchParams.get('key');
    const started = Number(url.searchParams.get('started'));
    if (Number.isFinite(started) && started > 0) c.firstSeen = started;
    c.lastSeen = Date.now();
    return c;
  }

  async route(req, res) {
    const host = String(req.headers.host || '').toLowerCase();
    if (!ALLOWED_HOSTS.has(host)) { res.writeHead(403); return res.end('forbidden'); }
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== 'null') { res.writeHead(403); return res.end('forbidden'); }

    const url = new URL(req.url, this.base);
    const json = (code, obj) => { res.writeHead(code, { ...CORS, 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }

    if (url.pathname === '/health') return json(200, { name: 'fig-bridge', version: VERSION });

    if (!secretMatches(req.headers['x-fig-bridge-secret'], config.secret)) {
      res.writeHead(401, CORS);
      return res.end('unauthorized');
    }

    if (req.method === 'GET' && url.pathname === '/next') {
      const c = this.clientFor(url);
      res.on('close', () => { if (!res.writableEnded) this.dropClient(c); });
      if (!c.queue.length) await new Promise(r => {
        const t = setTimeout(r, POLL_MS);
        c.waiter = () => { clearTimeout(t); r(); };
      });
      c.waiter = null;
      c.lastSeen = Date.now();
      return json(200, c.queue.shift() || null);
    }

    if (req.method === 'POST' && url.pathname === '/result') {
      const id = url.searchParams.get('id');
      const p = this.pending.get(id);
      let body;
      try { body = await readBody(req, MAX_RESULT_BYTES); }
      catch (e) { if (p) { this.pending.delete(id); p.reject(e); } throw e; }
      if (p) {
        this.pending.delete(id);
        const kind = url.searchParams.get('kind');
        kind === 'error' ? p.reject(new Error(body.toString())) : p.resolve(kind === 'bin' ? body : JSON.parse(body.toString()));
      }
      res.writeHead(204, CORS); return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/event') {
      const ev = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString() || '{}');
      const c = this.clientFor(url);
      if (ev.type === 'selection') { c.selection = ev.nodes || []; c.selectionAt = Date.now(); for (const w of [...c.selWaiters]) { c.selWaiters.delete(w); w(); } }
      res.writeHead(204, CORS); return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      const { cmd, args, file } = JSON.parse((await readBody(req, MAX_BODY_BYTES)).toString());
      try {
        const r = await this.call(cmd, args, file);
        const bin = Buffer.isBuffer(r.value);
        return json(200, { ok: true, kind: bin ? 'bin' : 'json', data: bin ? r.value.toString('base64') : r.value, cached: r.cached, client: r.client && { file: r.client.file, page: r.client.page, fileKey: r.client.fileKey } });
      } catch (e) { return json(200, { ok: false, error: e.message }); }
    }

    res.writeHead(404, CORS); res.end();
  }

  dropClient(c) {
    if (this.clients.get(c.id) !== c) return;
    this.clients.delete(c.id);
    c.waiter = null;
    for (const job of c.queue.splice(0)) {
      const p = this.pending.get(job.id);
      if (p) { this.pending.delete(job.id); p.reject(new Error(`the fig-bridge plugin in "${c.file}" closed`)); }
    }
  }

  stop() {
    for (const c of this.clients.values()) {
      if (c.waiter) {
        const w = c.waiter;
        c.waiter = null;
        w();
      }
    }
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
