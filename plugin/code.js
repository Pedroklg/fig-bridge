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

const round2 = v => Math.round(v * 100) / 100;
const round3 = v => Math.round(v * 1000) / 1000;
function letterSpacingOf(n) {
  const ls = n.letterSpacing;
  if (!ls) return '';
  if (ls === figma.mixed) return 'mixed';
  return ls.value ? `${round2(ls.value)}${ls.unit === 'PIXELS' ? 'px' : '%'}` : '';
}
function paintSig(list) {
  if (list === figma.mixed) return 'mixed';
  if (!Array.isArray(list)) return '';
  const out = [];
  for (const p of list) {
    if (p.visible === false) continue;
    const op = p.opacity == null ? 1 : round2(p.opacity);
    const bm = p.blendMode || '';
    if (p.type === 'SOLID') out.push(`S:${hex(p.color, p.opacity)}:${bm}`);
    else if (p.type === 'IMAGE') out.push(`I:${p.imageHash || ''}:${p.scaleMode || ''}:${op}:${bm}`);
    else if (p.type && p.type.startsWith('GRADIENT_')) {
      const stops = (p.gradientStops || []).map(s => `${round3(s.position)}@${hex(s.color)}`).join(',');
      const tf = Array.isArray(p.gradientTransform) ? p.gradientTransform.map(r => (Array.isArray(r) ? r.map(round3).join(',') : '')).join(';') : '';
      out.push(`${p.type}:${stops}:${tf}:${op}:${bm}`);
    } else out.push(`${p.type || ''}:${op}:${bm}`);
  }
  return out.join('|');
}
function effectsSig(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return list.map(e => `${e.type || ''}:${e.visible === false ? 0 : 1}:${e.radius != null ? round2(e.radius) : ''}:${e.offset ? `${round2(e.offset.x)},${round2(e.offset.y)}` : ''}:${e.color ? hex(e.color) : ''}:${e.spread != null ? round2(e.spread) : ''}:${e.blendMode || ''}`).join('|');
}
function reactionsSig(list) {
  if (!Array.isArray(list) || !list.length) return '';
  return list.map(r => {
    const actions = r.actions || (r.action ? [r.action] : []);
    return `${r.trigger ? r.trigger.type : ''}:${actions.map(a => (a ? `${a.type || ''}/${a.destinationId || ''}/${a.navigation || ''}/${a.url || ''}` : '')).join(',')}`;
  }).join('|');
}

const errMsg = e => String((e && e.message) || e);
async function mainOf(n) { try { return await n.getMainComponentAsync(); } catch (e) { return null; } }
function getMain(n, cache) {
  if (!cache) return mainOf(n);
  let p = cache.get(n.id);
  if (!p) { p = mainOf(n); cache.set(n.id, p); }
  return p;
}

async function summarize(n, depth, max, hidden, ctx) {
  if (ctx) {
    for (const f of ['fillStyleId', 'strokeStyleId', 'textStyleId', 'effectStyleId']) if (typeof n[f] === 'string' && n[f]) ctx.styleIds.add(n[f]);
    for (const b of Object.values(n.boundVariables || {})) for (const a of [].concat(b)) if (a && a.id) ctx.varIds.add(a.id);
    if ('reactions' in n && n.reactions && n.reactions.length) {
      for (const r of n.reactions) {
        const actions = r.actions || (r.action ? [r.action] : []);
        for (const a of actions) {
          if (a && a.type === 'NODE' && a.destinationId) ctx.flows.push({ fromId: n.id, from: n.name, text: n.type === 'TEXT' ? n.characters : undefined, trigger: r.trigger ? r.trigger.type : '?', destId: a.destinationId, navigation: a.navigation });
          else if (a && a.type === 'BACK') ctx.flows.push({ fromId: n.id, from: n.name, trigger: r.trigger ? r.trigger.type : '?', destId: null, navigation: 'BACK' });
          else if (a && a.type === 'URL') ctx.flows.push({ fromId: n.id, from: n.name, trigger: r.trigger ? r.trigger.type : '?', destId: null, navigation: 'URL ' + a.url });
        }
      }
    }
  }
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
  const mainP = n.type === 'INSTANCE' ? getMain(n, ctx && ctx.mainCache) : null;
  let props, warn;
  if (n.type === 'INSTANCE') {
    try {
      const p = {};
      for (const [k, v] of Object.entries(n.componentProperties || {})) if (v.type !== 'VARIANT') p[k.replace(/#[^#]*$/, '')] = v.value;
      if (Object.keys(p).length) props = p;
    } catch (e) { warn = 'component set has errors in Figma'; }
  }
  let kidsP = null;
  if ('children' in n) {
    const kids = hidden ? n.children : n.children.filter(k => k.visible);
    if (depth < max) kidsP = Promise.all(kids.map(k => summarize(k, depth + 1, max, hidden, ctx).catch(e => ({ id: k.id, name: k.name, type: k.type, error: errMsg(e) }))));
    else if (kids.length) o.more = kids.length;
  }
  if (mainP) {
    const main = await mainP;
    if (main) {
      o.component = (main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent.name + ' / ' : '') + main.name;
      if (ctx) {
        const rec = ctx.instances[main.id] || (ctx.instances[main.id] = {
          id: main.id, name: main.name,
          set: main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent.name : null,
          w: Math.round(main.width), h: Math.round(main.height), count: 0,
          icon: main.width <= 64 && main.height <= 64 && !main.findOne(t => t.type === 'TEXT'),
        });
        rec.count++;
      }
    }
  }
  if (props) o.props = props;
  if (warn) o.warn = warn;
  if (kidsP) o.children = await kidsP;
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

async function cssTree(root, depth, max, hidden) {
  const items = [];
  const collect = (n, d) => {
    if (items.length >= 2000) return;
    if (!hidden && !n.visible) return;
    items.push({ n, depth: d });
    if ('children' in n && d < max) {
      for (const k of n.children) {
        if (items.length >= 2000) break;
        collect(k, d + 1);
      }
    }
  };
  collect(root, depth);
  const out = new Array(items.length);
  let idx = 0;
  const workers = Math.min(6, items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (idx < items.length) {
      const i = idx++;
      const { n, depth: d } = items[i];
      let css = {};
      try { css = await n.getCSSAsync(); } catch (e) { css = { _error: String(e) }; }
      const item = { id: n.id, name: n.name, type: n.type, depth: d, css };
      if (!n.visible) item.visible = false;
      if (n.type === 'TEXT') item.text = n.characters;
      out[i] = item;
    }
  }));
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

function fnvFeed(h, str) {
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

const VECTOR_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'POLYGON', 'LINE']);
let syncMainSupported = true;

function screenHash(root) {
  let h = 0x811c9dc5;
  const feed = s => { h = fnvFeed(h, s); };
  const walk = (n, depth) => {
    const parts = [n.type, n.name];
    if ('width' in n) {
      parts.push(Math.round(n.width), Math.round(n.height));
      if (depth > 0) parts.push(Math.round(n.x), Math.round(n.y));
    }
    if ('rotation' in n && n.rotation) parts.push('rot:' + round2(n.rotation));
    if ('opacity' in n && n.opacity !== 1) parts.push('op:' + round3(n.opacity));
    if ('blendMode' in n && n.blendMode) parts.push('bm:' + n.blendMode);
    if ('clipsContent' in n && n.clipsContent) parts.push('clip');
    const r = radiusOf(n);
    if (r !== undefined) parts.push('r:' + r);
    if (n.type === 'TEXT') {
      parts.push('txt:' + n.characters, 'f:' + fontOf(n));
      const lh = n.lineHeight === figma.mixed ? 'mixed' : lineHeightOf(n);
      if (lh) parts.push('lh:' + lh);
      const ls = letterSpacingOf(n);
      if (ls) parts.push('ls:' + ls);
      if (n.textAlignHorizontal && n.textAlignHorizontal !== 'LEFT') parts.push('ta:' + n.textAlignHorizontal);
      const fs = paintSig(n.fills);
      if (fs) parts.push('c:' + fs);
      if (n.fontName === figma.mixed || n.fontSize === figma.mixed || n.fills === figma.mixed || n.lineHeight === figma.mixed || n.letterSpacing === figma.mixed) {
        try {
          const segs = n.getStyledTextSegments(['fontName', 'fontSize', 'fills']);
          if (Array.isArray(segs)) parts.push('seg:' + segs.slice(0, 12).map(s => `${s.characters}|${s.fontName.family}:${s.fontName.style}:${s.fontSize}|${paintSig(s.fills)}`).join(';'));
        } catch (e) {}
      }
    } else if ('fills' in n) {
      const fs = paintSig(n.fills);
      if (fs) parts.push('bg:' + fs);
    }
    if ('strokes' in n) {
      const ss = paintSig(n.strokes);
      if (ss) parts.push('st:' + ss + ':' + (n.strokeWeight === figma.mixed ? 'mixed' : n.strokeWeight) + ':' + (n.strokeAlign || ''));
    }
    if ('effects' in n) {
      const es = effectsSig(n.effects);
      if (es) parts.push('fx:' + es);
    }
    const lay = layoutOf(n);
    if (lay) parts.push('lay:' + lay);
    const sz = sizingOf(n);
    if (sz) parts.push('sz:' + sz);
    if (VECTOR_TYPES.has(n.type)) {
      try {
        if ('vectorPaths' in n && Array.isArray(n.vectorPaths)) {
          parts.push('vp:' + n.vectorPaths.length + ':' + n.vectorPaths.map(v => (v && v.data ? v.data.length : 0)).join(','));
        }
        if ('fillGeometry' in n && Array.isArray(n.fillGeometry)) {
          parts.push('fg:' + n.fillGeometry.length + ':' + n.fillGeometry.map(g => (g && g.data ? g.data.length : 0)).join(','));
        }
      } catch (e) {}
    }
    if (n.type === 'INSTANCE') {
      // Under dynamic-page, sync mainComponent throws; skip after first failure.
      if (syncMainSupported) {
        try { const mc = n.mainComponent; if (mc && mc.id) parts.push('mc:' + mc.id); } catch (e) { syncMainSupported = false; }
      }
      try {
        const cp = n.componentProperties;
        if (cp) {
          const keys = Object.keys(cp).sort();
          if (keys.length) parts.push('cp:' + keys.map(k => `${k}=${cp[k] && cp[k].value}`).join(','));
        }
      } catch (e) { parts.push('cp:err'); }
    }
    if ('reactions' in n && n.reactions && n.reactions.length) {
      const rs = reactionsSig(n.reactions);
      if (rs) parts.push('rx:' + rs);
    }
    feed(parts.join('\x1f'));
    if ('children' in n && depth < 99) {
      feed('\x1e(');
      for (const k of n.children) {
        if (!k.visible) continue;
        feed('\x1e');
        walk(k, depth + 1);
      }
      feed(')');
    }
  };
  try {
    walk(root, 0);
    return h.toString(16).padStart(8, '0');
  } catch (e) {
    return 'error-' + Date.now();
  }
}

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
    figma.skipInvisibleInstanceChildren = false;
    await loadPages();
    const q = (name || '').toLowerCase();
    const max = limit || 30;
    const out = [];
    const walk = (parent, pageName) => {
      if (!('children' in parent)) return false;
      for (const n of parent.children) {
        if ((!q || n.name.toLowerCase().includes(q)) && (!type || n.type === type)) {
          out.push(Object.assign(brief(n), { page: pageName }));
          if (out.length >= max) return true;
        }
        if (walk(n, pageName)) return true;
      }
      return false;
    };
    for (const page of figma.root.children) {
      if (type && typeof page.findAllWithCriteria === 'function') {
        let matches = null;
        try { matches = page.findAllWithCriteria({ types: [type] }); } catch (e) {}
        if (matches) {
          for (const n of matches) {
            if (!q || n.name.toLowerCase().includes(q)) {
              out.push(Object.assign(brief(n), { page: page.name }));
              if (out.length >= max) return out;
            }
          }
          continue;
        }
      }
      if (walk(page, page.name)) return out;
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

  async export_png_bytes({ nodeId, scale }) {
    return (await node(nodeId)).exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale || 2 } });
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

  async get_tree({ nodeId, depth, includeHidden }) {
    figma.skipInvisibleInstanceChildren = !includeHidden;
    return summarize(await node(nodeId), 0, depth == null ? 4 : depth, !!includeHidden);
  },
  async get_css({ nodeId, depth, includeHidden }) {
    figma.skipInvisibleInstanceChildren = !includeHidden;
    return cssTree(await node(nodeId), 0, depth == null ? 2 : depth, !!includeHidden);
  },
  async get_node_json({ nodeId }) { return (await node(nodeId)).exportAsync({ format: 'JSON_REST_V1' }); },

  async snapshot_list({ pages, skipPattern, screenTypes, componentScreenMinSize, pageIds, pagesOnly }) {
    figma.skipInvisibleInstanceChildren = true;
    await loadPages();
    const skip = skipPattern ? new RegExp(skipPattern, 'i') : null;
    const only = pages && pages.length ? pages.map(p => p.toLowerCase()) : null;
    const idSet = Array.isArray(pageIds) && pageIds.length ? new Set(pageIds) : null;
    const rawTypes = Array.isArray(screenTypes) ? screenTypes.map(t => String(t).trim().toUpperCase()).filter(Boolean) : [];
    const types = rawTypes.length ? rawTypes : ['FRAME', 'GROUP'];
    const minSize = typeof componentScreenMinSize === 'number' && Number.isFinite(componentScreenMinSize) ? componentScreenMinSize : 320;
    const isScreen = n => types.includes(n.type) || ((n.type === 'COMPONENT' || n.type === 'INSTANCE') && minSize > 0 && Math.min(n.width, n.height) >= minSize);
    const out = [];
    for (const page of figma.root.children) {
      if (idSet && !idSet.has(page.id)) continue;
      const entry = { id: page.id, name: page.name, sections: [], screens: [] };
      if (only ? !only.some(p => page.name.toLowerCase().includes(p)) : (skip && skip.test(page.name))) { entry.skipped = only ? 'not in filter' : 'skipped by name'; out.push(entry); continue; }
      if (pagesOnly) { out.push(entry); continue; }
      const walkSection = sec => {
        entry.sections.push({ id: sec.id, name: sec.name, w: Math.round(sec.width), h: Math.round(sec.height) });
        for (const k of sec.children || []) {
          if (!k.visible) continue;
          if (k.type === 'SECTION') walkSection(k);
          else if (isScreen(k)) entry.screens.push(Object.assign(brief(k), { section: sec.name, sectionId: sec.id, hash: screenHash(k) }));
        }
      };
      for (const top of page.children) {
        if (!top.visible) continue;
        if (top.type === 'SECTION') walkSection(top);
        else if (isScreen(top)) entry.screens.push(Object.assign(brief(top), { hash: screenHash(top) }));
      }
      out.push(entry);
    }
    return out;
  },

  async snapshot_screen({ nodeId, json, cssDepth }) {
    figma.skipInvisibleInstanceChildren = true;
    const n = await node(nodeId);
    const ctx = { mainCache: new Map(), styleIds: new Set(), varIds: new Set(), flows: [], instances: {} };
    const hash = screenHash(n);
    const [tree, css, nodeJson] = await Promise.all([
      summarize(n, 0, 99, false, ctx),
      cssTree(n, 0, cssDepth == null ? 2 : cssDepth, false),
      json ? n.exportAsync({ format: 'JSON_REST_V1' }) : null,
    ]);
    const out = {
      w: Math.round(n.width), h: Math.round(n.height),
      tree, css, flows: ctx.flows, instances: Object.values(ctx.instances),
      styles: [...ctx.styleIds], vars: [...ctx.varIds], hash,
    };
    if (json) out.json = nodeJson;
    return out;
  },

  async export_section_overview({ nodeId, scale }) {
    return (await node(nodeId)).exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale || 0.5 } });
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
