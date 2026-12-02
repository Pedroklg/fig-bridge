import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.API || `http://127.0.0.1:${process.env.FIG_BRIDGE_PORT || 3790}`;
const FILE = process.env.FILE_NAME || 'design';
const SECRET = process.env.FIG_BRIDGE_SECRET || '';
const HEADERS = SECRET ? { 'X-Fig-Bridge-Secret': SECRET } : {};
const here = path.dirname(fileURLToPath(import.meta.url));

function png(w, h) {
  const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 200);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

const listeners = {};
const mains = {
  button: { id: 'C:1', name: 'Type=Secondary', parent: { type: 'COMPONENT_SET', name: 'Button' }, width: 120, height: 32, findOne: () => ({ type: 'TEXT' }) },
  close: { id: 'C:2', name: 'close', parent: { type: 'PAGE' }, width: 20, height: 20, findOne: () => null, exportAsync: async () => '<svg id="close"/>' },
};
const mkNode = (o, parent) => {
  const n = Object.assign({ visible: true, x: 0, y: 0, parent }, o);
  n.children = (o.children || []).map(k => mkNode(k, n));
  if (!o.children) delete n.children;
  n.exportAsync = async s => {
    if (s.format === 'SVG_STRING') return `<svg id="${n.id}"/>`;
    if (s.format === 'JSON_REST_V1') return { document: { id: n.id, name: n.name } };
    const c = s.constraint || { type: 'SCALE', value: 1 };
    const scale = c.type === 'SCALE' ? c.value : c.type === 'WIDTH' ? c.value / n.width : c.value / n.height;
    return png(Math.round(n.width * scale), Math.round(n.height * scale));
  };
  if (o.type === 'INSTANCE') {
    Object.defineProperty(n, 'mainComponent', { get() { throw new Error('in get_mainComponent: Cannot call with documentAccess: dynamic-page'); } });
  }
  if (o.broken) Object.defineProperty(n, 'componentProperties', { get() { throw new Error('in get_componentProperties: Component set for node has existing errors'); } });
  n.getCSSAsync = async () => ({ display: 'flex', width: `${n.width}px` });
  n.getMainComponentAsync = async () => (n.type === 'INSTANCE' ? mains[n.main || 'button'] : null);
  n.getStyledTextSegments = () => [{ characters: n.characters, fontName: { family: 'Inter', style: 'Bold' }, fontSize: 12, fills: n.fills }];
  n.findAll = fn => { const out = []; const walk = x => { for (const k of x.children || []) { if (fn(k)) out.push(k); walk(k); } }; walk(n); return out; };
  n.findAllWithCriteria = ({ types } = {}) => {
    const set = Array.isArray(types) ? new Set(types) : null;
    return n.findAll(k => !set || set.has(k.type));
  };
  n.on = (ev, cb) => { (listeners['page:' + n.id + ':' + ev] ||= []).push(cb); };
  n.off = (ev, cb) => { const list = listeners['page:' + n.id + ':' + ev]; if (list) { const i = list.indexOf(cb); if (i >= 0) list.splice(i, 1); } };
  return n;
};

const solid = (r, g, b) => [{ type: 'SOLID', visible: true, color: { r, g, b }, opacity: 1 }];
const doc = mkNode({ id: '0:0', name: FILE, type: 'DOCUMENT', children: [
  { id: '0:1', name: 'App', type: 'PAGE', children: [
    { id: '10:1', name: 'Task dialog', type: 'FRAME', width: 480, height: 400, layoutMode: 'VERTICAL', itemSpacing: 0, paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0, primaryAxisAlignItems: 'MIN', counterAxisAlignItems: 'MIN', fills: solid(1, 1, 1), fillStyleId: 'S:brand', boundVariables: { strokes: [{ type: 'VARIABLE_ALIAS', id: 'V2' }] }, strokes: solid(0.8, 0.8, 0.8), strokeWeight: 1, cornerRadius: 8, effects: [{ type: 'DROP_SHADOW', visible: true, radius: 8, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.2 }, spread: 0 }], opacity: 1, clipsContent: true, children: [
      { id: '10:2', name: 'Dialog footer', type: 'INSTANCE', width: 480, height: 64, reactions: [{ trigger: { type: 'ON_HOVER' }, actions: [{ type: 'NODE', destinationId: 'C:1', navigation: 'CHANGE_TO' }] }, { trigger: { type: 'ON_HOVER' }, actions: [{ type: 'NODE', destinationId: 'C:1', navigation: 'CHANGE_TO' }] }], componentProperties: { 'ShowCompleted#1:0': { type: 'BOOLEAN', value: false }, 'State': { type: 'VARIANT', value: 'default' } }, children: [
        { id: 'I10:2;1:3', name: 'close', type: 'INSTANCE', main: 'close', width: 20, height: 20 },
        { id: 'I10:2;1:1', name: 'Cancel', type: 'TEXT', reactions: [{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'NODE', destinationId: '20:2', navigation: 'NAVIGATE' }] }], width: 60, height: 16, characters: 'Cancel', fontName: { family: 'Inter', style: 'Semi Bold' }, fontSize: 12, lineHeight: { unit: 'PERCENT', value: 130 }, textAlignHorizontal: 'CENTER', fills: solid(0.2, 0.25, 0.3) },
        { id: 'I10:2;1:4', name: 'Broken', type: 'INSTANCE', broken: true, width: 40, height: 20 },
        { id: 'I10:2;1:2', name: 'Hidden', type: 'TEXT', visible: false, width: 60, height: 16, characters: 'Show completed', fontName: { family: 'Inter', style: 'Regular' }, fontSize: 12, fills: solid(0, 0, 0) },
      ] },
    ] },
    { id: '20:1', name: 'Onboarding', type: 'SECTION', width: 5000, height: 1500, children: [{ id: '20:2', name: 'Task list', type: 'FRAME', width: 1400, height: 800, children: [
      { id: '20:3', name: 'Notes', type: 'TEXT', width: 600, height: 48, characters: 'Long paragraph for snapshot fidelity check: this copy must exceed eighty characters so tree.txt and css.txt keep the full sentence intact without clipping at seventy-nine characters ENDMARKER.', fontName: { family: 'JetBrains-Mono', style: 'Regular' }, fontSize: 14, lineHeight: { unit: 'AUTO' }, letterSpacing: { value: 0, unit: 'PIXELS' }, fills: solid(0.1, 0.1, 0.1) },
      { id: '20:4', name: 'Hero photo', type: 'RECTANGLE', width: 400, height: 200, fills: [{ type: 'IMAGE', visible: true, imageHash: 'img-hash-1', scaleMode: 'FILL', opacity: 1 }] },
      { id: '20:5', name: 'Banner grad', type: 'RECTANGLE', width: 400, height: 100, fills: [{ type: 'GRADIENT_LINEAR', visible: true, opacity: 1, gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: [{ position: 0, color: { r: 0.1, g: 0.2, b: 0.9, a: 1 } }, { position: 1, color: { r: 0.9, g: 0.2, b: 0.4, a: 1 } }] }] },
      { id: '20:6', name: 'Logo path', type: 'VECTOR', width: 40, height: 40, vectorPaths: [{ windingRule: 'NONZERO', data: 'M 0 0 L 40 40' }] },
    ] }] },
    { id: '30:1', name: 'Hidden', type: 'FRAME', visible: false, width: 100, height: 100, children: [] },
    { id: '50:1', name: 'Button / primary', type: 'COMPONENT', width: 120, height: 40 },
    { id: '50:2', name: 'Badge', type: 'INSTANCE', width: 60, height: 20 },
    { id: '50:3', name: 'Settings screen', type: 'INSTANCE', main: 'button', width: 1440, height: 900 },
    { id: '50:4', name: 'Checkbox row', type: 'INSTANCE', width: 1458, height: 149 },
  ] },
  { id: '0:2', name: ' 📕 Cover', type: 'PAGE', children: [{ id: '40:1', name: 'Cover', type: 'FRAME', width: 1920, height: 1080, children: [] }] },
  { id: '0:4', name: '✏️ Wireframes', type: 'PAGE', children: [{ id: '40:2', name: 'Wire', type: 'FRAME', width: 400, height: 300, children: [] }] },
  { id: '0:5', name: '📊 Benchmark', type: 'PAGE', children: [{ id: '40:3', name: 'Competitor', type: 'FRAME', width: 400, height: 300, children: [] }] },
  { id: '0:6', name: 'Referências visuais', type: 'PAGE', children: [{ id: '40:4', name: 'Ref', type: 'FRAME', width: 400, height: 300, children: [] }] },
  { id: '0:3', name: '❎ Discarded prototypes', type: 'PAGE', children: [{ id: '40:5', name: 'Task dialog', type: 'FRAME', width: 480, height: 360, children: [] }] },
] });
const pages = doc.children;
const byId = new Map(); (function idx(n) { byId.set(n.id, n); (n.children || []).forEach(idx); })(doc);
for (const m of Object.values(mains)) byId.set(m.id, m);
let selection = [];

let allPagesLoaded = false;
const ui = { onmessage: null };
const jsEsc = s => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/</g, '\\x3c').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
const uiHtml = fs.readFileSync(path.join(here, '../plugin/ui.html'), 'utf8');
const uiScript = uiHtml.match(/<script>([\s\S]*?)<\/script>/)[1]
  .replaceAll('http://localhost:__PORT__', () => API)
  .replaceAll('__SECRET__', () => jsEsc(SECRET));

const uiCtx = vm.createContext({
  document: { getElementById: () => ({ textContent: '' }) },
  parent: { postMessage: m => { if (m && m.pluginMessage) setTimeout(() => ui.onmessage?.(m.pluginMessage), 0); } },
  fetch, URLSearchParams, setTimeout, clearTimeout, encodeURIComponent, Uint8Array,
  Date, Math, String, Number, Object, Array, Promise, Error, JSON, console,
});
vm.runInContext(uiScript, uiCtx);

const figma = {
  mixed: Symbol('mixed'), root: doc, fileKey: 'TESTFILEKEY', editorType: 'figma', skipInvisibleInstanceChildren: false,
  get currentPage() { return Object.assign(pages[0], { selection }); },
  showUI() {}, ui: { postMessage: m => setTimeout(() => uiCtx.onmessage?.({ data: { pluginMessage: m } }), 5), set onmessage(fn) { ui.onmessage = fn; } },
  on(ev, cb) {
    if (ev === 'documentchange' && !allPagesLoaded) throw new Error('Cannot call figma.on("documentchange") before loadAllPagesAsync()');
    (listeners[ev] ||= []).push(cb);
  },
  getNodeByIdAsync: async id => byId.get(id) || null,
  loadAllPagesAsync: async () => { allPagesLoaded = true; },
  base64Encode: u8 => Buffer.from(u8).toString('base64'),
  variables: {
    getLocalVariablesAsync: async () => [{ id: 'V1', name: 'Neutral/500', variableCollectionId: 'C1', resolvedType: 'COLOR', valuesByMode: { M1: { r: 0.8, g: 0.8, b: 0.8, a: 1 } } }, { id: 'V2', name: 'Border/default', variableCollectionId: 'C1', resolvedType: 'COLOR', valuesByMode: { M1: { type: 'VARIABLE_ALIAS', id: 'V1' } } }],
    getLocalVariableCollectionsAsync: async () => [{ id: 'C1', name: 'Colors', modes: [{ modeId: 'M1', name: 'Light' }] }],
    getVariableByIdAsync: async id => (await figma.variables.getLocalVariablesAsync()).find(v => v.id === id) || null,
    getVariableCollectionByIdAsync: async id => (await figma.variables.getLocalVariableCollectionsAsync()).find(c => c.id === id) || null,
  },
  getStyleByIdAsync: async id => id === 'S:brand' ? { type: 'PAINT', name: 'Brand/Primary', paints: solid(0.33, 0.6, 0.86), remote: true } : null,
  getLocalTextStylesAsync: async () => [{ name: 'Body/12', fontName: { family: 'Inter', style: 'Regular' }, fontSize: 12, lineHeight: { unit: 'PERCENT', value: 130 } }],
  getLocalPaintStylesAsync: async () => [{ name: 'Primary', paints: solid(0.33, 0.6, 0.86) }],
  getLocalEffectStylesAsync: async () => [],
};

vm.runInNewContext(fs.readFileSync(path.join(here, '../plugin/code.js'), 'utf8'), { figma, __html__: '', console, Promise, Object, Math, String, Number, Array, DataView, Uint8Array, Map, Set, Error, JSON, Symbol });

function emitChange(pageId) {
  for (const f of [...(listeners['page:' + pageId + ':nodechange'] || [])]) f();
  for (const f of [...(listeners.documentchange || [])]) f();
}

process.on('message', m => {
  if (m === 'select') { selection = [byId.get('10:1')]; (listeners.selectionchange || []).forEach(f => f()); }
  if (m === 'edit') { emitChange('0:1'); }
  if (m === 'change-text') { byId.get('I10:2;1:1').characters = 'Cancel now'; emitChange('0:1'); }
  if (m && typeof m === 'object' && m.type === 'set-text') {
    const n = byId.get(m.id);
    if (n) n.characters = m.text;
    if (!m.silent) emitChange(m.pageId || '0:1');
  }
  if (m && typeof m === 'object' && m.type === 'rename') {
    const n = byId.get(m.id);
    if (n) n.name = m.name;
    if (!m.silent) emitChange(m.pageId || '0:2');
  }
  if (m && typeof m === 'object' && m.type === 'mutate') {
    const n = byId.get(m.id);
    if (n) {
      if (m.imageHash != null && n.fills?.[0]) n.fills[0].imageHash = m.imageHash;
      if (m.gradStop != null && n.fills?.[0]?.gradientStops?.[0]) n.fills[0].gradientStops[0].color = m.gradStop;
      if (m.effectRadius != null && n.effects?.[0]) n.effects[0].radius = m.effectRadius;
      if (m.reactionDest != null && n.reactions?.[0]?.actions?.[0]) n.reactions[0].actions[0].destinationId = m.reactionDest;
    }
    if (!m.silent) emitChange(m.pageId || '0:1');
  }
});
