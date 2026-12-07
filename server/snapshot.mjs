import fs from 'node:fs';
import path from 'node:path';
import { config, parseScreenTypes, VERSION, log } from './config.mjs';
import { findRecordedCopy, slug, writeAtomic } from './files.mjs';
import { treeText, cssText, tokensText } from './format.mjs';
import { NO_FILE_MSG } from './hub.mjs';

const FORMAT = 3;
const EMPTY_LOCAL = { collections: [], styles: { color: [], text: [], effect: [] } };
const idSlug = id => id.replace(/[^\w]+/g, '-');
const posixPath = p => String(p || '').replace(/\\/g, '/');
const fsPath = (base, rel) => path.join(base, ...posixPath(rel).split('/').filter(Boolean));
const mdCell = v => String(v ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|');
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const write = (base, rel, data) => { const f = fsPath(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
const isDisconnected = msg => msg === NO_FILE_MSG || msg.includes(NO_FILE_MSG) || (/plugin/i.test(msg) && /closed/i.test(msg));

function isInsideDir(parent, target) {
  const root = path.resolve(parent);
  const rel = path.relative(root, path.resolve(target));
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function safeRmScreenDir(base, dir) {
  if (!dir || typeof dir !== 'string') return;
  const target = path.resolve(base, posixPath(dir));
  if (!isInsideDir(path.join(base, 'screens'), target)) {
    log(`refusing to delete path outside screens/: ${dir}`);
    return;
  }
  fs.rmSync(target, { recursive: true, force: true });
}

function normalizeManifest(prev) {
  if (!prev || typeof prev !== 'object') return null;
  for (const s of Object.values(prev.screens || {})) if (s?.dir) s.dir = posixPath(s.dir);
  for (const s of Object.values(prev.sections || {})) if (s?.dir) s.dir = posixPath(s.dir);
  return prev;
}

function ensureGitignore(root) {
  const gi = path.join(root, '.gitignore');
  if (!fs.existsSync(gi) && !fs.existsSync(path.join(root, '.git'))) return false;
  const current = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (/^\/?\.figma\/?\s*$/m.test(current)) return false;
  fs.writeFileSync(gi, current + (current && !current.endsWith('\n') ? '\n' : '') + '.figma/\n');
  return true;
}

async function listScreens(hub, { file, clientId, pages, skipPattern, screenTypes, componentScreenMinSize }, prev) {
  const callOpts = clientId ? { clientId } : undefined;
  const pageIndex = (await hub.call('snapshot_list', { pages, skipPattern, pagesOnly: true }, file, callOpts)).value;
  const activePages = pageIndex.filter(p => !p.skipped);
  const all = [];
  const sections = {};
  const carriedScreens = {};
  const skippedPages = [];
  let listed = 0;

  for (const pageMeta of pageIndex) {
    if (pageMeta.skipped) {
      skippedPages.push(`${pageMeta.name} (${pageMeta.skipped})`);
      if (pageMeta.skipped === 'not in filter' && prev) {
        const onPage = item => (item.pageId ? item.pageId === pageMeta.id : item.page === pageMeta.name);
        for (const [id, sec] of Object.entries(prev.sections || {})) if (onPage(sec)) sections[id] = sec;
        for (const [id, sc] of Object.entries(prev.screens || {})) if (onPage(sc)) carriedScreens[id] = sc;
      }
      continue;
    }

    log(`listing page ${++listed}/${activePages.length}: ${pageMeta.name}`);
    const pageRes = (await hub.call('snapshot_list', { pages, skipPattern, screenTypes, componentScreenMinSize, pageIds: [pageMeta.id] }, file, callOpts)).value;
    const page = pageRes.find(p => p.id === pageMeta.id) || pageRes[0];
    if (!page || page.skipped) continue;

    const slugCounts = new Map();
    for (const sec of page.sections) {
      const sg = slug(sec.name);
      slugCounts.set(sg, (slugCounts.get(sg) || 0) + 1);
    }
    const secFolderById = new Map();
    for (const sec of page.sections) {
      const sg = slug(sec.name);
      const folder = slugCounts.get(sg) > 1 ? `${sg}-${idSlug(sec.id)}` : sg;
      secFolderById.set(sec.id, folder);
      sections[sec.id] = {
        name: sec.name, page: page.name, pageId: page.id,
        dir: path.posix.join('screens', slug(page.name), folder), w: sec.w, h: sec.h,
      };
    }
    for (const s of page.screens) {
      const secId = s.sectionId || page.sections.find(sec => sec.name === s.section)?.id || null;
      const secFolder = secId ? secFolderById.get(secId) : (s.section ? slug(s.section) : null);
      const dir = path.posix.join('screens', slug(page.name), ...(secFolder ? [secFolder] : []), `${slug(s.name)}-${idSlug(s.id)}`);
      all.push({ ...s, page: page.name, pageId: page.id, sectionId: secId, dir });
    }
  }
  return { all, sections, carriedScreens, skippedPages };
}

function isScreenUnchanged(old, s, base, scale, cssDepth, json) {
  return Boolean(
    old
    && old.fmt === FORMAT
    && old.hash === s.hash
    && old.dir === s.dir
    && old.scale === scale
    && old.cssDepth === cssDepth
    && (!json || fs.existsSync(fsPath(base, `${s.dir}/node.json`)))
    && fs.existsSync(fsPath(base, `${s.dir}/screen.png`)),
  );
}

async function buildScreens({ hub, file, clientId, base, all, prev, manifest, stats, scale, cssDepth, json, limit, onStep }) {
  const callOpts = clientId ? { clientId } : undefined;
  const changedSections = new Set();
  let done = 0;
  let aborted = null;

  for (let i = 0; i < all.length; i++) {
    const s = all[i];
    const old = prev?.screens?.[s.id];
    if (isScreenUnchanged(old, s, base, scale, cssDepth, json)) {
      manifest.screens[s.id] = old;
      stats.unchanged++;
      continue;
    }
    if (done >= limit) {
      stats.pending++;
      continue;
    }
    log(`snapshot ${done + 1}: ${s.page} / ${s.section ? s.section + ' / ' : ''}${s.name}`);
    let r, pngBuf;
    try {
      const [metaRes, pngRes] = await Promise.all([
        hub.call('snapshot_screen', { nodeId: s.id, scale, json, cssDepth }, file, callOpts),
        hub.call('export_png_bytes', { nodeId: s.id, scale }, file, callOpts),
      ]);
      r = metaRes.value;
      const raw = pngRes.value;
      pngBuf = Buffer.isBuffer(raw) ? raw : raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(raw, 'base64');
    } catch (e) {
      if (isDisconnected(e.message)) {
        log(`  aborted: ${e.message}`);
        aborted = e.message;
        manifest.aborted = e.message;
        stats.aborted = e.message;
        stats.pending++;
        for (let j = i + 1; j < all.length; j++) {
          const rem = all[j];
          if (isScreenUnchanged(prev?.screens?.[rem.id], rem, base, scale, cssDepth, json)) stats.unchanged++;
          else stats.pending++;
        }
        onStep(true);
        break;
      }
      log(`  failed: ${e.message}`);
      manifest.errors.push({ id: s.id, name: s.name, page: s.page, error: e.message });
      stats.errors++;
      done++;
      onStep(false);
      continue;
    }
    if (old && old.dir !== s.dir) safeRmScreenDir(base, old.dir);
    write(base, `${s.dir}/screen.png`, pngBuf);
    write(base, `${s.dir}/tree.txt`, treeText(r.tree) + '\n');
    write(base, `${s.dir}/css.txt`, cssText(r.css) + '\n');
    if (json && r.json) write(base, `${s.dir}/node.json`, JSON.stringify(r.json));
    else fs.rmSync(fsPath(base, `${s.dir}/node.json`), { force: true });
    for (const c of r.instances) manifest.components[c.id] = { name: c.name, set: c.set, w: c.w, h: c.h, icon: c.icon };
    const pngW = pngBuf.length >= 24 ? pngBuf.readUInt32BE(16) : (r.w || s.w);
    const pngH = pngBuf.length >= 24 ? pngBuf.readUInt32BE(20) : (r.h || s.h);
    manifest.screens[s.id] = {
      fmt: FORMAT, name: s.name, page: s.page, pageId: s.pageId,
      section: s.section || null, sectionId: s.sectionId || null,
      dir: s.dir, hash: r.hash, scale, cssDepth, json: Boolean(json && r.json),
      styles: r.styles || [], vars: r.vars || [], w: s.w, h: s.h, png: `${pngW}×${pngH}`,
      flows: r.flows, instances: Object.fromEntries(r.instances.map(c => [c.id, c.count])),
      observed: observeTree(r.tree),
    };
    old ? stats.updated++ : stats.created++;
    if (s.sectionId) changedSections.add(s.sectionId);
    if (old?.sectionId && old.sectionId !== s.sectionId) changedSections.add(old.sectionId);
    done++;
    onStep(false);
  }
  return { changedSections, aborted };
}

function prune({ base, prev, manifest, stats, changedSections }) {
  for (const [id, old] of Object.entries(prev?.screens || {})) {
    if (manifest.screens[id]) continue;
    safeRmScreenDir(base, old.dir);
    stats.removed++;
    const secId = old.sectionId || Object.entries(manifest.sections).find(([, x]) => x.name === old.section && x.page === old.page)?.[0];
    if (secId && manifest.sections[secId]) changedSections.add(secId);
  }
  const activeSecDirs = new Set(Object.values(manifest.sections).map(s => posixPath(s.dir)));
  for (const oldSec of Object.values(prev?.sections || {})) {
    if (!oldSec?.dir || activeSecDirs.has(posixPath(oldSec.dir))) continue;
    const target = path.resolve(base, posixPath(oldSec.dir));
    if (!isInsideDir(path.join(base, 'screens'), target)) continue;
    fs.rmSync(path.join(target, '_overview.png'), { force: true });
    try { fs.rmdirSync(target); } catch {}
  }
}

async function writeOverviews({ hub, file, clientId, base, manifest, changedSections }) {
  const callOpts = clientId ? { clientId } : undefined;
  for (const [id, sec] of Object.entries(manifest.sections)) {
    const rel = `${posixPath(sec.dir)}/_overview.png`;
    if (!changedSections.has(id) && fs.existsSync(fsPath(base, rel))) continue;
    try {
      const raw = (await hub.call('export_section_overview', { nodeId: id, scale: 0.5 }, file, callOpts)).value;
      const buf = Buffer.isBuffer(raw) ? raw : raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(raw, 'base64');
      write(base, rel, buf);
    } catch (e) {
      log(`overview ${sec.name}: ${e.message}`);
      if (isDisconnected(e.message)) break;
    }
  }
}

async function exportIcons({ hub, file, clientId, base, manifest, stats }) {
  const callOpts = clientId ? { clientId } : undefined;
  const used = new Set(Object.values(manifest.screens).flatMap(s => Object.keys(s.instances || {})));
  const taken = new Set(Object.values(manifest.icons));
  for (const id of used) {
    const c = manifest.components[id];
    if (!c?.icon || manifest.icons[id]) continue;
    let name = `icons/${slug(c.set ? `${c.set}-${c.name}` : c.name)}.svg`;
    if (taken.has(name)) name = name.replace(/\.svg$/, `-${idSlug(id)}.svg`);
    try {
      write(base, name, (await hub.call('export_svg', { nodeId: id, outlineText: true }, file, callOpts)).value);
      manifest.icons[id] = name;
      taken.add(name);
      stats.icons++;
    } catch (e) {
      log(`icon ${c.name}: ${e.message}`);
      if (isDisconnected(e.message)) break;
    }
  }
}

async function writeDocs({ hub, file, clientId, base, manifest, stats, icons, aborted, fileName }) {
  const callOpts = clientId ? { clientId } : undefined;
  const prevTokens = readJson(fsPath(base, 'tokens.json'), null);
  const countUse = key => {
    const m = {};
    for (const sc of Object.values(manifest.screens)) for (const id of sc[key] || []) m[id] = (m[id] || 0) + 1;
    return m;
  };
  const styleUse = countUse('styles');
  const varUse = countUse('vars');

  let local = null;
  let used = null;
  if (!aborted) {
    try { local = (await hub.call('get_tokens', {}, file, callOpts)).value; }
    catch (e) { log(`tokens: ${e.message}`); }
    try { used = (await hub.call('resolve_tokens', { styleIds: Object.keys(styleUse), varIds: Object.keys(varUse) }, file, callOpts)).value; }
    catch (e) { log(`used tokens: ${e.message}`); }
  }

  if (!local && !used && prevTokens && fs.existsSync(fsPath(base, 'tokens.md'))) {
    log('keeping previous tokens.json and tokens.md');
  } else {
    const finalLocal = local || prevTokens?.local || EMPTY_LOCAL;
    let finalUsed;
    if (used) {
      for (const x of used.styles) x.screens = styleUse[x.id];
      for (const x of used.vars) x.screens = varUse[x.id];
      finalUsed = used;
    } else {
      finalUsed = prevTokens?.used || { styles: [], vars: [] };
    }
    const observed = observe(manifest);
    write(base, 'tokens.md', tokensDoc(fileName, finalLocal, finalUsed, observed));
    write(base, 'tokens.json', JSON.stringify({ local: finalLocal, used: finalUsed, observed }, null, 1));
  }

  write(base, 'components.md', componentsDoc(manifest, icons));
  write(base, 'flows.md', flowsDoc(manifest));
  manifest.updatedAt = new Date().toISOString();
  write(base, 'INDEX.md', indexDoc(manifest, stats));
}

export function parseSnapshotOpts(opts = {}, { defaultLimit = Infinity } = {}) {
  const rawScale = opts.scale;
  let scale = config.snapshotScale;
  if (rawScale !== undefined) {
    if (rawScale === null || typeof rawScale === 'boolean' || String(rawScale).trim() === '') {
      throw new Error(`invalid scale: ${rawScale}`);
    }
    scale = Number(rawScale);
    if (!Number.isFinite(scale) || scale <= 0) throw new Error(`invalid scale: ${rawScale}`);
  }

  const rawLimit = opts.limit;
  let limit = defaultLimit;
  if (rawLimit !== undefined) {
    if (rawLimit === null || typeof rawLimit === 'boolean' || String(rawLimit).trim() === '') {
      throw new Error(`invalid limit: ${rawLimit}`);
    }
    limit = Number(rawLimit);
    if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) {
      throw new Error(`invalid limit: ${rawLimit}`);
    }
  }

  const skipPattern = opts.skipPattern !== undefined ? opts.skipPattern : config.skipPages;
  if (skipPattern) {
    try { new RegExp(skipPattern, 'i'); }
    catch (e) { throw new Error(`invalid page skip pattern: ${e.message}`); }
  }

  const rawTypes = opts.screenTypes !== undefined ? opts.screenTypes : opts.types;
  const parsedTypes = rawTypes !== undefined ? parseScreenTypes(rawTypes) : undefined;
  const pages = opts.pages !== undefined
    ? (Array.isArray(opts.pages) ? opts.pages : String(opts.pages).split(',')).map(s => String(s).trim()).filter(Boolean)
    : undefined;

  return {
    file: opts.file,
    clientId: opts.clientId,
    copiesFile: opts.copiesFile,
    copyInfo: opts.copyInfo,
    pages: pages?.length ? pages : undefined,
    skipPattern,
    screenTypes: parsedTypes?.length ? parsedTypes : undefined,
    componentScreenMinSize: opts.componentScreenMinSize !== undefined ? opts.componentScreenMinSize : config.componentScreenMinSize,
    force: Boolean(opts.force),
    scale,
    limit,
    json: Boolean(opts.json),
    icons: Boolean(opts.icons),
    cssDepth: opts.cssDepth !== undefined ? opts.cssDepth : config.snapshotCssDepth,
    overview: opts.overview !== undefined ? opts.overview : true,
    root: opts.root || process.cwd(),
  };
}

export async function snapshot(hub, opts = {}) {
  const { file, clientId, copiesFile, copyInfo, pages, skipPattern, screenTypes, componentScreenMinSize, force, scale, json, icons, cssDepth, overview, limit, root } = parseSnapshotOpts(opts);
  const started = Date.now();
  const info = await hub.call('info', {}, file, clientId ? { clientId } : undefined);
  const rawFileName = info.value.file;
  const copyMatch = copyInfo || findRecordedCopy(rawFileName, info.client?.fileKey || '', copiesFile);
  const fileName = (copyMatch?.originalName || '').trim() || rawFileName;
  const base = path.join(root, '.figma', slug(fileName));
  const manifestFile = path.join(base, 'manifest.json');
  const prev = force ? null : normalizeManifest(readJson(manifestFile, null));
  const { all, sections, carriedScreens, skippedPages } = await listScreens(hub, { file, clientId, pages, skipPattern, screenTypes, componentScreenMinSize }, prev);

  if (force) fs.rmSync(path.join(base, 'screens'), { recursive: true, force: true });

  const manifest = {
    tool: `fig-bridge ${VERSION}`, file: fileName, fileKey: info.client?.fileKey || prev?.fileKey || null,
    originalKey: copyMatch?.originalKey || null, originalUrl: copyMatch?.originalUrl || null,
    createdAt: prev?.createdAt || new Date().toISOString(), updatedAt: null, scale, json,
    skippedPages, errors: [], sections, screens: { ...carriedScreens },
    icons: icons ? { ...(prev?.icons || {}) } : {}, components: { ...(prev?.components || {}) },
  };
  for (const s of all) if (prev?.screens?.[s.id]) manifest.screens[s.id] = prev.screens[s.id];

  const stats = { total: all.length + Object.keys(carriedScreens).length, created: 0, updated: 0, unchanged: Object.keys(carriedScreens).length, removed: 0, pending: 0, icons: 0, errors: 0 };
  let dirty = true, sinceFlush = 0, lastFlush = Date.now();
  const flush = (forceWrite = false) => {
    if (!forceWrite && !dirty) return;
    manifest.updatedAt = new Date().toISOString();
    writeAtomic(manifestFile, JSON.stringify(manifest, null, 1));
    dirty = false; sinceFlush = 0; lastFlush = Date.now();
  };
  const onStep = (immediate = false) => {
    dirty = true; sinceFlush++;
    if (immediate || sinceFlush >= 10 || Date.now() - lastFlush >= 5000) flush(true);
  };

  try {
    const { changedSections, aborted } = await buildScreens({ hub, file, clientId, base, all, prev, manifest, stats, scale, cssDepth, json, limit, onStep });
    prune({ base, prev, manifest, stats, changedSections });
    if (stats.removed) dirty = true;
    if (!aborted && overview) await writeOverviews({ hub, file, clientId, base, manifest, changedSections });
    if (!icons) fs.rmSync(path.join(base, 'icons'), { recursive: true, force: true });
    else if (!aborted) { await exportIcons({ hub, file, clientId, base, manifest, stats }); if (stats.icons) dirty = true; }
    await writeDocs({ hub, file, clientId, base, manifest, stats, icons, aborted, fileName });
    flush(true);
  } finally {
    if (dirty) flush(true);
  }
  const gitignored = ensureGitignore(root);
  return { dir: base, ms: Date.now() - started, gitignored, ...stats };
}

function componentsDoc(m, icons) {
  const groups = new Map();
  for (const [screenId, s] of Object.entries(m.screens)) {
    for (const [id, count] of Object.entries(s.instances || {})) {
      const c = m.components[id];
      if (!c) continue;
      const key = c.set || c.name;
      const g = groups.get(key) || { name: key, icon: c.icon, variants: new Map(), screens: new Set(), ids: new Set() };
      g.ids.add(id);
      g.variants.set(c.set ? c.name : '(single)', (g.variants.get(c.set ? c.name : '(single)') || 0) + count);
      g.screens.add(screenId);
      groups.set(key, g);
    }
  }
  const lines = [...groups.values()].sort((a, b) => b.screens.size - a.screens.size || a.name.localeCompare(b.name)).map(g =>
    `- **${g.name}**${g.icon ? ` (icon; id ${[...g.ids].slice(0, 6).join(', ')})` : ''} · ${g.screens.size} screen(s) · ${[...g.variants].map(([v, n]) => `${v} ×${n}`).join(', ')}`);
  const note = icons ? 'Icons exported to icons/.' : 'Icons not exported: to use one, call export_svg with the listed id.';
  return `# Components used in "${m.file}"\n\nGrouped by component set, with variants and occurrence counts. ${note}\n\n${lines.join('\n') || '(none)'}\n`;
}

function observeTree(root) {
  const colors = {}, fonts = {}, radii = {}, gaps = {};
  const bump = (obj, k) => { obj[k] = (obj[k] || 0) + 1; };
  const isHex = v => /^#[0-9A-F]{6}(?:[0-9A-F]{2})?$/i.test(v);
  const walk = n => {
    if (!n) return;
    for (const f of n.fills || []) if (isHex(f)) bump(colors, `${f.toUpperCase()} bg`);
    if (n.color && n.color !== 'mixed') {
      for (const c of n.color.split(',')) if (isHex(c)) bump(colors, `${c.toUpperCase()} color`);
    } else if (n.color === 'mixed' && Array.isArray(n.segments)) {
      for (const seg of n.segments) for (const c of (seg.color || '').split(',')) if (isHex(c)) bump(colors, `${c.toUpperCase()} color`);
    }
    for (const s of n.strokes || []) {
      const p = s.split(' ')[0];
      if (isHex(p)) bump(colors, `${p.toUpperCase()} border`);
    }
    if (n.font && n.font !== 'mixed') bump(fonts, n.lineHeight ? `${n.font} lh${n.lineHeight}` : n.font);
    else if (n.font === 'mixed' && Array.isArray(n.segments)) for (const seg of n.segments) if (seg.font) bump(fonts, seg.font);
    if (n.radius != null && n.radius !== 0) bump(radii, String(n.radius));
    const gap = n.layout?.match(/\bgap([\d.]+)/);
    if (gap) bump(gaps, gap[1]);
    for (const k of n.children || []) walk(k);
  };
  walk(root);
  return { colors, fonts, radii, gaps };
}

function observe(m) {
  const colors = new Map(), fonts = new Map(), radii = new Map(), gaps = new Map();
  const addAll = (target, src) => {
    for (const [k, c] of Object.entries(src || {})) target.set(k, (target.get(k) || 0) + c);
  };
  for (const sc of Object.values(m.screens)) {
    if (!sc.observed) continue;
    addAll(colors, sc.observed.colors);
    addAll(fonts, sc.observed.fonts);
    addAll(radii, sc.observed.radii);
    addAll(gaps, sc.observed.gaps);
  }
  const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => ({ value: k, count: c }));
  return { colors: top(colors, 30), fonts: top(fonts, 20), radii: top(radii, 10), gaps: top(gaps, 12) };
}

function tokensDoc(file, local, used, obs) {
  const out = [`# Tokens in "${file}"`, ''];
  out.push('## Variables and styles used in screens', '', 'Includes library (remote) tokens. The number is how many screens use it.', '');
  if (!used.styles.length && !used.vars.length) out.push('(none: screens use raw values)');
  for (const st of used.styles.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))) out.push(`- style ${st.type} **${st.name}**: ${st.value}${st.remote ? ' · library' : ''} · ${st.screens}`);
  for (const v of used.vars.sort((a, b) => a.name.localeCompare(b.name))) out.push(`- var ${v.type} **${v.name}**${v.collection ? ` (${v.collection})` : ''}: ${Object.entries(v.values).map(([m, x]) => `${m} ${x}`).join(' | ')}${v.remote ? ' · library' : ''} · ${v.screens}`);
  out.push('', '## Defined in this file', '', tokensText(local));
  out.push('', '## Observed in screens', '', 'Occurrence counts across screens. Useful when the file does not use tokens: the most frequent values are the actual palette.', '');
  out.push('Colors: ' + (obs.colors.map(c => `${c.value} ×${c.count}`).join(', ') || '—'));
  out.push('', 'Fonts: ' + (obs.fonts.map(c => `${c.value} ×${c.count}`).join(', ') || '—'));
  out.push('', 'Radii: ' + (obs.radii.map(c => `r${c.value} ×${c.count}`).join(', ') || '—'));
  out.push('', 'Gaps: ' + (obs.gaps.map(c => `${c.value} ×${c.count}`).join(', ') || '—'));
  return out.join('\n') + '\n';
}

function flowsDoc(m) {
  const nameOf = id => m.screens[id]?.name ? `[${m.screens[id].name}]` : m.components[id]?.name ? `"${m.components[id].name}"` : id ? `node ${id}` : '';
  const triggers = { ON_CLICK: 'click', ON_HOVER: 'hover', ON_PRESS: 'press', ON_DRAG: 'drag', AFTER_TIMEOUT: 'after timeout', MOUSE_ENTER: 'mouse enter', MOUSE_LEAVE: 'mouse leave', ON_KEY_DOWN: 'key down' };
  const nav = new Map(), states = new Map();
  for (const [screenId, s] of Object.entries(m.screens)) {
    for (const f of s.flows || []) {
      const label = f.text ? `"${f.text}"` : `"${f.from}"`;
      const trig = triggers[f.trigger] || f.trigger;
      if (f.navigation === 'CHANGE_TO') {
        const k = `"${f.from}" (${trig})`;
        const g = states.get(k) || { n: 0, screens: new Set() };
        g.n++; g.screens.add(screenId); states.set(k, g);
        continue;
      }
      const dest = f.navigation === 'BACK' ? 'back' : f.navigation?.startsWith('URL') ? f.navigation : `${nameOf(f.destId)}${f.navigation && f.navigation !== 'NAVIGATE' ? ` (${f.navigation.toLowerCase().replace(/_/g, ' ')})` : ''}`;
      const line = `- [${s.name}] ${label} (${trig}) → ${dest}`;
      nav.set(line, (nav.get(line) || 0) + 1);
    }
  }
  const out = [`# Prototype flows in "${m.file}"`, '', '## Navigation', ''];
  out.push(...[...nav].map(([l, n]) => n > 1 ? `${l} ×${n}` : l));
  if (!nav.size) out.push('(no navigation between screens)');
  out.push('', '## Component states', '', 'Interactions that only switch component variants (hover, pressed…). Implement as state/CSS, not as navigation.', '');
  out.push(...[...states].sort((a, b) => b[1].n - a[1].n).map(([k, g]) => `- ${k} ×${g.n} · ${g.screens.size} screen(s)`));
  if (!states.size) out.push('(none)');
  return out.join('\n') + '\n';
}

function indexDoc(m, st) {
  const out = [
    `# ${m.file}: Figma snapshot`,
    '',
    `Updated ${new Date(m.updatedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'} · ${m.tool} · ${st.total} screens · PNG ${m.scale}x${m.fileKey ? ` · fileKey ${m.fileKey}` : ''}${m.originalKey ? ` · original ${m.originalKey} (${m.originalUrl})` : ''}`,
    '',
    'How to use: find the screen below and open only its files. `tree.txt` has structure, text, fonts, layout and colors; `css.txt` has Dev Mode CSS; `screen.png` is the visual. See also tokens.md, components.md and flows.md.',
  ];
  if (m.skippedPages.length) out.push('', `Skipped pages: ${m.skippedPages.join(', ')}`);
  if (m.aborted) out.push('', `**Aborted:** ${m.aborted}`);
  if (m.errors.length) out.push('', `**Screens with errors (${m.errors.length}):** ${m.errors.map(e => `${e.name} (${e.id}): ${e.error}`).join('; ')}`);
  if (st.pending) out.push('', `**Incomplete:** ${st.pending} screens left. Run the snapshot again to continue.`);
  const byPage = new Map();
  for (const [id, s] of Object.entries(m.screens)) {
    const pageKey = s.pageId || s.page;
    if (!byPage.has(pageKey)) byPage.set(pageKey, { name: s.page, secs: new Map() });
    const secs = byPage.get(pageKey).secs;
    const secKey = s.sectionId || s.section || '';
    if (!secs.has(secKey)) secs.set(secKey, []);
    secs.get(secKey).push([id, s]);
  }
  for (const { name: page, secs } of byPage.values()) {
    out.push('', `## Page "${page}"`);
    for (const [secKey, list] of secs) {
      const secInfo = m.sections[secKey] || Object.values(m.sections).find(x => x.name === secKey && x.page === page);
      const secName = secInfo?.name || list[0]?.[1]?.section || '';
      out.push('', secName ? `### Section "${secName}"${secInfo ? ` (overview: ${posixPath(secInfo.dir)}/_overview.png)` : ''}` : '### Outside sections', '', '| Screen | id | size | folder |', '| --- | --- | --- | --- |');
      for (const [id, s] of list) out.push(`| ${mdCell(s.name)} | ${mdCell(id)} | ${mdCell(`${s.w}×${s.h}`)} | ${mdCell(posixPath(s.dir))} |`);
    }
  }
  return out.join('\n') + '\n';
}

export const snapshotSummary = r => [
  `snapshot in ${r.dir} (${(r.ms / 1000).toFixed(1)} s)`,
  `${r.total} screens: ${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged, ${r.removed} removed${r.pending ? `, ${r.pending} pending (call again)` : ''}${r.icons ? `; ${r.icons} new icons` : ''}${r.errors ? `; ${r.errors} with errors (see INDEX.md)` : ''}${r.aborted ? `; aborted: ${r.aborted}` : ''}`,
  r.gitignored ? '.figma/ added to .gitignore' : null,
  `start with ${path.join(r.dir, 'INDEX.md')}`,
].filter(Boolean).join('\n');
