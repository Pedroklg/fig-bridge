figma.showUI(__html__, { width: 320, height: 150 });

let version = 1;
let pagesLoaded = false;
let pagesPromise = null;
let docWatched = false;
const watched = new Map();

const post = msg => figma.ui.postMessage(msg);
const fileKey = () => { try { return figma.fileKey || ''; } catch (e) { return ''; } };
const sendInfo = () => post({ type: 'info', file: figma.root.name, key: fileKey(), page: figma.currentPage.name, v: String(version) });
const bump = () => { version++; sendInfo(); };

function watchPage() {
  if (docWatched) return;
  const page = figma.currentPage;
  if (watched.has(page.id)) return;
  watched.set(page.id, page);
  try { page.on('nodechange', bump); } catch (e) { version = -1; }
}
function watchDocument() {
  if (docWatched) return;
  try {
    figma.on('documentchange', bump);
    docWatched = true;
    for (const page of watched.values()) { try { if (typeof page.off === 'function') page.off('nodechange', bump); } catch (e) {} }
    watched.clear();
    if (version < 1) { version = 1; sendInfo(); }
  } catch (e) {}
}
watchPage();
sendInfo();
figma.on('currentpagechange', () => { watchPage(); bump(); });
figma.on('selectionchange', () => post({ type: 'selection', nodes: figma.currentPage.selection.map(brief) }));

async function loadPages() {
  if (pagesLoaded) return;
  if (!pagesPromise) pagesPromise = figma.loadAllPagesAsync().then(() => { pagesLoaded = true; watchDocument(); }, e => { pagesPromise = null; throw e; });
  await pagesPromise;
}
async function node(id) {
  const n = await figma.getNodeByIdAsync(id);
  if (!n) throw new Error('node not found: ' + id);
  return n;
}
function pageOf(n) { let p = n; while (p && p.type !== 'PAGE') p = p.parent; return p ? p.name : undefined; }
function brief(n) { return { id: n.id, name: n.name, type: n.type, w: 'width' in n ? Math.round(n.width) : undefined, h: 'height' in n ? Math.round(n.height) : undefined }; }

const toHex = v => Math.round(v * 255).toString(16).padStart(2, '0');
function hex(c, opacity) {
  const a = (c.a == null ? 1 : c.a) * (opacity == null ? 1 : opacity);
  return ('#' + toHex(c.r) + toHex(c.g) + toHex(c.b) + (a < 1 ? toHex(a) : '')).toUpperCase();
}
function paints(list) {
  if (!Array.isArray(list)) return list === figma.mixed ? ['mixed'] : [];
  return list.filter(p => p.visible !== false).map(p => p.type === 'SOLID' ? hex(p.color, p.opacity) : p.type === 'IMAGE' ? 'image' : p.type.toLowerCase().replace('gradient_', 'gradient-'));
}
const ALIGN = { MIN: 'start', CENTER: 'center', MAX: 'end', SPACE_BETWEEN: 'between', BASELINE: 'baseline' };

function layoutOf(n) {
  if (!('layoutMode' in n) || n.layoutMode === 'NONE') return undefined;
  const mode = n.layoutMode === 'HORIZONTAL' ? 'row' : n.layoutMode === 'VERTICAL' ? 'col' : 'grid';
  const p = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft];
  const parts = ['flex-' + mode];
  if (n.primaryAxisAlignItems !== 'SPACE_BETWEEN' && n.itemSpacing) parts.push('gap' + n.itemSpacing);
  if (p.some(Boolean)) parts.push('pad' + (p.every(v => v === p[0]) ? p[0] : p.join('/')));
  parts.push(`align ${ALIGN[n.primaryAxisAlignItems] || 'start'}/${ALIGN[n.counterAxisAlignItems] || 'start'}`);
  if (n.layoutWrap === 'WRAP') parts.push('wrap');
  return parts.join(' ');
}
function sizingOf(n) {
  if (!('layoutSizingHorizontal' in n)) return undefined;
  const s = [];
  if (n.layoutSizingHorizontal && n.layoutSizingHorizontal !== 'FIXED') s.push('w:' + n.layoutSizingHorizontal.toLowerCase());
  if (n.layoutSizingVertical && n.layoutSizingVertical !== 'FIXED') s.push('h:' + n.layoutSizingVertical.toLowerCase());
  return s.length ? s.join(' ') : undefined;
}
function fontOf(n) {
  if (n.fontName === figma.mixed || n.fontSize === figma.mixed) return 'mixed';
  return `${n.fontName.family} ${n.fontName.style} ${n.fontSize}`;
}
function lineHeightOf(n) {
  const lh = n.lineHeight;
  if (!lh || lh === figma.mixed || lh.unit === 'AUTO') return undefined;
  return lh.unit === 'PIXELS' ? Math.round(lh.value * 10) / 10 + 'px' : Math.round(lh.value) + '%';
}
function radiusOf(n) {
  if (!('cornerRadius' in n)) return undefined;
  if (n.cornerRadius === figma.mixed) return [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius].join('/');
  return n.cornerRadius || undefined;
}

const errMsg = e => String((e && e.message) || e);
async function mainOf(n) { try { return await n.getMainComponentAsync(); } catch (e) { return null; } }

async function summarize(n, depth, max, hidden) {
  const o = { id: n.id, name: n.name, type: n.type };
  if (!n.visible) o.visible = false;
  if ('width' in n) { o.w = Math.round(n.width); o.h = Math.round(n.height); o.x = Math.round(n.x); o.y = Math.round(n.y); }
  if (n.type === 'TEXT') {
    o.text = n.characters;
    o.font = fontOf(n);
    o.lineHeight = lineHeightOf(n);
    if (n.textAlignHorizontal && n.textAlignHorizontal !== 'LEFT') o.align = n.textAlignHorizontal.toLowerCase();
    const color = paints(n.fills);
    if (color.length) o.color = color.join(',');
    if (o.font === 'mixed' || color[0] === 'mixed') {
      o.segments = n.getStyledTextSegments(['fontName', 'fontSize', 'fills']).slice(0, 12).map(s => ({ chars: s.characters, font: `${s.fontName.family} ${s.fontName.style} ${s.fontSize}`, color: paints(s.fills).join(',') }));
    }
  } else if ('fills' in n) {
    const f = paints(n.fills);
    if (f.length) o.fills = f;
  }
  o.layout = layoutOf(n);
  o.sizing = sizingOf(n);
  if ('strokes' in n) { const s = paints(n.strokes); if (s.length) o.strokes = s.map(c => c + ' ' + (n.strokeWeight === figma.mixed ? 'mixed' : n.strokeWeight)); }
  o.radius = radiusOf(n);
  if ('effects' in n) { const e = n.effects.filter(x => x.visible !== false).map(x => x.type.toLowerCase().replace(/_/g, '-')); if (e.length) o.effects = e; }
  if ('opacity' in n && n.opacity < 1) o.opacity = Math.round(n.opacity * 100) / 100;
  if ('clipsContent' in n && n.clipsContent) o.clips = true;
  if (n.type === 'INSTANCE') {
    const main = await mainOf(n);
    if (main) o.component = (main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent.name + ' / ' : '') + main.name;
    try {
      const props = {};
      for (const [k, v] of Object.entries(n.componentProperties || {})) if (v.type !== 'VARIANT') props[k.replace(/#[^#]*$/, '')] = v.value;
      if (Object.keys(props).length) o.props = props;
    } catch (e) { o.warn = 'component set has errors in Figma'; }
  }
  if ('children' in n) {
    const kids = hidden ? n.children : n.children.filter(k => k.visible);
    if (depth < max) o.children = await Promise.all(kids.map(k => summarize(k, depth + 1, max, hidden).catch(e => ({ id: k.id, name: k.name, type: k.type, error: errMsg(e) }))));
    else if (kids.length) o.more = kids.length;
  }
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

async function cssTree(n, depth, max, hidden, out) {
  if (!hidden && !n.visible) return out;
  let css = {};
  try { css = await n.getCSSAsync(); } catch (e) { css = { _error: String(e) }; }
  const item = { id: n.id, name: n.name, type: n.type, depth, css };
  if (!n.visible) item.visible = false;
  if (n.type === 'TEXT') item.text = n.characters;
  out.push(item);
  if ('children' in n && depth < max && out.length < 2000) for (const k of n.children) await cssTree(k, depth + 1, max, hidden, out);
  return out;
}

function pngSize(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { w: dv.getUint32(16), h: dv.getUint32(20) };
}

async function tokenValue(v, type, names) {
  if (v && v.type === 'VARIABLE_ALIAS') {
    if (!names.has(v.id)) { const t = await figma.variables.getVariableByIdAsync(v.id); names.set(v.id, t ? t.name : v.id); }
    return '→ ' + names.get(v.id);
  }
  if (type === 'COLOR' && v && typeof v === 'object') return hex(v);
  return String(v);
}

function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

function visibleDescendants(n, fn) {
  if (!('children' in n)) return;
  for (const k of n.children) { if (!k.visible) continue; fn(k); visibleDescendants(k, fn); }
}

function hashTree(tree) { const t = Object.assign({}, tree); delete t.x; delete t.y; return fnv(JSON.stringify(t)); }
async function screenHash(n) { try { return hashTree(await summarize(n, 0, 99, false)); } catch (e) { return 'error-' + Date.now(); } }

const handlers = {
  async info() { return { file: figma.root.name, page: figma.currentPage.name, editorType: figma.editorType }; },

  async list_frames({ page }) {
    await loadPages();
    const q = (page || '').toLowerCase();
    return figma.root.children.filter(p => !q || p.name.toLowerCase().includes(q)).map(p => ({
      page: p.name, id: p.id,
      frames: p.children.map(f => Object.assign(brief(f), f.type === 'SECTION' ? { children: f.children.map(brief) } : {})),
    }));
  },

  async find_nodes({ name, type, limit }) {
    await loadPages();
    const q = (name || '').toLowerCase();
    const out = [];
    for (const page of figma.root.children) {
      for (const n of page.findAll(x => (!q || x.name.toLowerCase().includes(q)) && (!type || x.type === type))) {
        out.push(Object.assign(brief(n), { page: page.name }));
        if (out.length >= (limit || 30)) return out;
      }
    }
    return out;
  },

  async get_selection() { return figma.currentPage.selection.map(brief); },

  async export_png({ nodeId, scale, previewMax }) {
    const n = await node(nodeId);
    const bytes = await n.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale || 2 } });
    const size = pngSize(bytes);
    let preview = null;
    if (previewMax > 0 && Math.max(size.w, size.h) > previewMax) {
      const wide = size.w >= size.h;
      preview = figma.base64Encode(await n.exportAsync({ format: 'PNG', constraint: { type: wide ? 'WIDTH' : 'HEIGHT', value: previewMax } }));
    }
    return { w: size.w, h: size.h, file: figma.base64Encode(bytes), preview };
  },

  async export_batch({ nodeIds, scale }) {
    const out = [];
    for (const id of nodeIds) {
      try {
        const n = await node(id);
        out.push({ id, name: n.name, b64: figma.base64Encode(await n.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale || 2 } })) });
      } catch (e) { out.push({ id, error: String(e.message || e) }); }
    }
    return out;
  },

  async export_svg({ nodeId, outlineText }) {
    return (await node(nodeId)).exportAsync({ format: 'SVG_STRING', svgOutlineText: outlineText !== false });
  },

  async get_tree({ nodeId, depth, includeHidden }) { return summarize(await node(nodeId), 0, depth == null ? 4 : depth, !!includeHidden); },
  async get_css({ nodeId, depth, includeHidden }) { return cssTree(await node(nodeId), 0, depth == null ? 2 : depth, !!includeHidden, []); },
  async get_node_json({ nodeId }) { return (await node(nodeId)).exportAsync({ format: 'JSON_REST_V1' }); },

  async snapshot_list({ pages, skipPattern, screenTypes, componentScreenMinSize }) {
    await loadPages();
    const skip = skipPattern ? new RegExp(skipPattern, 'i') : null;
    const only = pages && pages.length ? pages.map(p => p.toLowerCase()) : null;
    const rawTypes = Array.isArray(screenTypes) ? screenTypes.map(t => String(t).trim().toUpperCase()).filter(Boolean) : [];
    const types = rawTypes.length ? rawTypes : ['FRAME', 'GROUP'];
    const minSize = typeof componentScreenMinSize === 'number' && Number.isFinite(componentScreenMinSize) ? componentScreenMinSize : 320;
    const isScreen = n => types.includes(n.type) || ((n.type === 'COMPONENT' || n.type === 'INSTANCE') && minSize > 0 && Math.min(n.width, n.height) >= minSize);
    const out = [];
    for (const page of figma.root.children) {
      const entry = { id: page.id, name: page.name, sections: [], screens: [] };
      if (only ? !only.some(p => page.name.toLowerCase().includes(p)) : (skip && skip.test(page.name))) { entry.skipped = only ? 'not in filter' : 'skipped by name'; out.push(entry); continue; }
      for (const top of page.children) {
        if (!top.visible) continue;
        if (top.type === 'SECTION') {
          entry.sections.push({ id: top.id, name: top.name, w: Math.round(top.width), h: Math.round(top.height) });
          for (const k of top.children) if (k.visible && isScreen(k)) entry.screens.push(Object.assign(brief(k), { section: top.name, sectionId: top.id, hash: await screenHash(k) }));
        } else if (isScreen(top)) {
          entry.screens.push(Object.assign(brief(top), { hash: await screenHash(top) }));
        }
      }
      out.push(entry);
    }
    return out;
  },

  async snapshot_screen({ nodeId, scale, json, cssDepth }) {
    const n = await node(nodeId);
    const png = await n.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale || 2 } });
    const tree = await summarize(n, 0, 99, false);
    const css = await cssTree(n, 0, cssDepth == null ? 2 : cssDepth, false, []);
    const flows = [];
    const instances = {};
    const styleIds = new Set();
    const varIds = new Set();
    const nodes = [n];
    visibleDescendants(n, k => nodes.push(k));
    for (const k of nodes) {
      for (const f of ['fillStyleId', 'strokeStyleId', 'textStyleId', 'effectStyleId']) if (typeof k[f] === 'string' && k[f]) styleIds.add(k[f]);
      for (const b of Object.values(k.boundVariables || {})) for (const a of [].concat(b)) if (a && a.id) varIds.add(a.id);
      if ('reactions' in k && k.reactions && k.reactions.length) {
        for (const r of k.reactions) {
          const actions = r.actions || (r.action ? [r.action] : []);
          for (const a of actions) {
            if (a && a.type === 'NODE' && a.destinationId) flows.push({ fromId: k.id, from: k.name, text: k.type === 'TEXT' ? k.characters : undefined, trigger: r.trigger ? r.trigger.type : '?', destId: a.destinationId, navigation: a.navigation });
            else if (a && a.type === 'BACK') flows.push({ fromId: k.id, from: k.name, trigger: r.trigger ? r.trigger.type : '?', destId: null, navigation: 'BACK' });
            else if (a && a.type === 'URL') flows.push({ fromId: k.id, from: k.name, trigger: r.trigger ? r.trigger.type : '?', destId: null, navigation: 'URL ' + a.url });
          }
        }
      }
      if (k.type === 'INSTANCE') {
        const main = await mainOf(k);
        if (!main) continue;
        const rec = instances[main.id] || (instances[main.id] = {
          id: main.id, name: main.name,
          set: main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent.name : null,
          w: Math.round(main.width), h: Math.round(main.height), count: 0,
          icon: main.width <= 64 && main.height <= 64 && !main.findOne(t => t.type === 'TEXT'),
        });
        rec.count++;
      }
    }
    const out = { w: 0, h: 0, png: figma.base64Encode(png), tree, css, flows, instances: Object.values(instances), styles: [...styleIds], vars: [...varIds], hash: hashTree(tree) };
    const size = pngSize(png); out.w = size.w; out.h = size.h;
    if (json) out.json = await n.exportAsync({ format: 'JSON_REST_V1' });
    return out;
  },

  async export_section_overview({ nodeId, scale }) {
    return figma.base64Encode(await (await node(nodeId)).exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale || 0.5 } }));
  },

  async resolve_tokens({ styleIds, varIds }) {
    const styles = [];
    for (const id of styleIds || []) {
      try {
        const st = await figma.getStyleByIdAsync(id);
        if (!st) continue;
        let value = '';
        if (st.type === 'PAINT') value = paints(st.paints).join(', ');
        else if (st.type === 'TEXT') value = `${st.fontName.family} ${st.fontName.style} ${st.fontSize}${st.lineHeight && st.lineHeight.unit !== 'AUTO' ? ' lh' + Math.round(st.lineHeight.value) + (st.lineHeight.unit === 'PIXELS' ? 'px' : '%') : ''}`;
        else if (st.type === 'EFFECT') value = st.effects.map(e => e.type.toLowerCase()).join(', ');
        styles.push({ id, name: st.name, type: st.type.toLowerCase(), value, remote: !!st.remote });
      } catch (e) {}
    }
    const vars = [];
    const names = new Map();
    const cols = new Map();
    for (const id of varIds || []) {
      try {
        const v = await figma.variables.getVariableByIdAsync(id);
        if (!v) continue;
        if (!cols.has(v.variableCollectionId)) cols.set(v.variableCollectionId, await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId).catch(() => null));
        const c = cols.get(v.variableCollectionId);
        const values = {};
        if (c) for (const m of c.modes) { if (m.modeId in v.valuesByMode) values[m.name] = await tokenValue(v.valuesByMode[m.modeId], v.resolvedType, names); }
        else for (const [m, val] of Object.entries(v.valuesByMode)) values[m] = await tokenValue(val, v.resolvedType, names);
        vars.push({ id, name: v.name, type: v.resolvedType.toLowerCase(), collection: c ? c.name : null, values, remote: !!v.remote });
      } catch (e) {}
    }
    return { styles, vars };
  },

  async get_tokens() {
    const names = new Map();
    const collections = [];
    const vars = await figma.variables.getLocalVariablesAsync();
    for (const v of vars) names.set(v.id, v.name);
    for (const c of await figma.variables.getLocalVariableCollectionsAsync()) {
      const list = [];
      for (const v of vars.filter(x => x.variableCollectionId === c.id)) {
        const values = {};
        for (const m of c.modes) values[m.name] = await tokenValue(v.valuesByMode[m.modeId], v.resolvedType, names);
        list.push({ name: v.name, type: v.resolvedType.toLowerCase(), values });
      }
      collections.push({ name: c.name, modes: c.modes.map(m => m.name), vars: list });
    }
    const text = (await figma.getLocalTextStylesAsync()).map(s => ({ name: s.name, value: `${s.fontName.family} ${s.fontName.style} ${s.fontSize}${s.lineHeight && s.lineHeight.unit !== 'AUTO' ? ' lh' + Math.round(s.lineHeight.value) + (s.lineHeight.unit === 'PIXELS' ? 'px' : '%') : ''}` }));
    const color = (await figma.getLocalPaintStylesAsync()).map(s => ({ name: s.name, value: paints(s.paints).join(', ') }));
    const effect = (await figma.getLocalEffectStylesAsync()).map(s => ({ name: s.name, value: s.effects.map(e => e.type.toLowerCase()).join(', ') }));
    return { collections, styles: { color, text, effect } };
  },
};

figma.ui.onmessage = async msg => {
  if (msg.type !== 'job') return;
  const { id, cmd, args } = msg.job;
  try {
    const h = handlers[cmd];
    if (!h) throw new Error('unknown command: ' + cmd);
    const value = await h(args || {});
    post({ type: 'result', id, kind: value instanceof Uint8Array ? 'bin' : 'json', value });
    if (version === -1) sendInfo();
  } catch (e) {
    post({ type: 'result', id, kind: 'error', value: String((e && e.message) || e) });
  }
};
