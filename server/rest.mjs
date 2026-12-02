import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { parseFigmaUrl as parseUrl } from './figma-url.mjs';

const API = 'https://api.figma.com/v1';
const cacheDir = () => path.join(config.home, 'rest-cache');

export const restEnabled = () => Boolean(config.figmaToken);

export function tryParseFigmaUrl(url = '') {
  try {
    const { key, nodeId } = parseUrl(url);
    return { fileKey: key, nodeId };
  } catch {
    return { fileKey: undefined, nodeId: undefined };
  }
}

async function get(target, binary = false) {
  const file = path.join(cacheDir(), crypto.createHash('sha1').update(target).digest('hex') + (binary ? '.bin' : '.json'));
  if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < config.restCacheHours * 3_600_000) {
    try {
      return { data: binary ? fs.readFileSync(file) : JSON.parse(fs.readFileSync(file, 'utf8')), cached: true };
    } catch {}
  }
  const external = target.startsWith('http');
  let r;
  try {
    r = await fetch(external ? target : API + target, { headers: external ? {} : { 'X-Figma-Token': config.figmaToken }, signal: AbortSignal.timeout(60_000) });
  } catch (e) {
    if (external) throw new Error(`cannot download Figma image (${e.cause?.code || e.message})`);
    throw new Error(`cannot reach api.figma.com (${e.cause?.code || e.message}). Behind a proxy, start with NODE_USE_ENV_PROXY=1.`);
  }
  if (r.status === 429) {
    if (external) throw new Error(`image download failed (429): ${(await r.text()).slice(0, 200)}`);
    const hours = (Number(r.headers.get('retry-after') || 0) / 3600).toFixed(1);
    throw new Error(`429: Figma REST API rate limit reached (type ${r.headers.get('x-figma-rate-limit-type') || '?'}, plan ${r.headers.get('x-figma-plan-tier') || '?'}). Retry after ~${hours} h. Not retried automatically; repeated calls also count.`);
  }
  if (r.status === 403) {
    if (external) throw new Error('image download failed (403): signed S3 URL rejected or expired');
    throw new Error('403: invalid or expired token, or no access to this file. Check FIGMA_TOKEN in ~/.fig-bridge/.env.');
  }
  if (!r.ok) throw new Error(`${external ? 'image download' : 'REST'} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const data = binary ? Buffer.from(await r.arrayBuffer()) : await r.json();
  fs.mkdirSync(cacheDir(), { recursive: true });
  fs.writeFileSync(file, binary ? data : JSON.stringify(data));
  return { data, cached: false };
}

export async function restImage(fileKey, nodeId, scale = 2) {
  const { data, cached } = await get(`/images/${fileKey}?ids=${encodeURIComponent(nodeId)}&scale=${scale}&format=png`);
  const url = data.images?.[nodeId];
  if (!url) throw new Error(data.err || 'REST API did not return an image for this node');
  return { png: (await get(url, true)).data, cached };
}

export const restNodes = (fileKey, ids, depth) =>
  get(`/files/${fileKey}/nodes?ids=${encodeURIComponent(ids.join(','))}${depth ? `&depth=${depth}` : ''}`);

const hex = c => '#' + [c.r, c.g, c.b].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase() + (c.a != null && c.a < 1 ? Math.round(c.a * 255).toString(16).padStart(2, '0').toUpperCase() : '');

export function restToTree(n, depth, includeHidden = false) {
  const o = { id: n.id, name: n.name, type: n.type };
  const b = n.absoluteBoundingBox;
  if (b) Object.assign(o, { w: Math.round(b.width), h: Math.round(b.height) });
  if (n.characters != null) o.text = n.characters;
  if (n.style) o.font = `${n.style.fontFamily} ${n.style.fontWeight} ${n.style.fontSize}`;
  if (n.layoutMode && n.layoutMode !== 'NONE') {
    const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map(v => v || 0);
    o.layout = [`flex-${n.layoutMode === 'VERTICAL' ? 'col' : 'row'}`, n.itemSpacing ? `gap${n.itemSpacing}` : '', pad.some(Boolean) ? `pad${pad.every(v => v === pad[0]) ? pad[0] : pad.join('/')}` : ''].filter(Boolean).join(' ');
  }
  const solid = (n.fills || []).filter(f => f.type === 'SOLID' && f.visible !== false);
  if (solid.length) o[n.type === 'TEXT' ? 'color' : 'fills'] = n.type === 'TEXT' ? hex(solid[0].color) : solid.map(f => hex(f.color));
  if (n.cornerRadius) o.radius = n.cornerRadius;
  if (n.effects?.length) o.effects = n.effects.filter(e => e.visible !== false).map(e => e.type.toLowerCase().replace(/_/g, '-'));
  if (n.clipsContent) o.clips = true;
  const kids = (n.children || []).filter(k => includeHidden || k.visible !== false);
  if (kids.length) { if (depth > 0) o.children = kids.map(k => restToTree(k, depth - 1, includeHidden)); else o.more = kids.length; }
  return o;
}
