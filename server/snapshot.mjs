import fs from 'node:fs';
import path from 'node:path';
import { config, VERSION, log } from './config.mjs';
import { treeText, cssText, tokensText } from './format.mjs';

const FORMAT = 3;
const slug = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 50) || 'unnamed';
const idSlug = id => id.replace(/[^\w]+/g, '-');
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const write = (base, rel, data) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };

function ensureGitignore(root) {
  const gi = path.join(root, '.gitignore');
  if (!fs.existsSync(gi) && !fs.existsSync(path.join(root, '.git'))) return false;
  const current = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (/^\/?\.figma\/?\s*$/m.test(current)) return false;
  fs.writeFileSync(gi, current + (current && !current.endsWith('\n') ? '\n' : '') + '.figma/\n');
  return true;
}

export async function snapshot(hub, opts = {}) {
  const { file, pages, skipPattern = config.skipPages, screenTypes = config.screenTypes, componentScreenMinSize = config.componentScreenMinSize, force = false, scale = config.snapshotScale, json = false, icons = false, cssDepth = config.snapshotCssDepth, overview = true, limit = Infinity, root = process.cwd() } = opts;
  if (skipPattern) {
    try { new RegExp(skipPattern, 'i'); }
    catch (e) { throw new Error(`invalid page skip pattern: ${e.message}`); }
  }
  const started = Date.now();
  const info = await hub.call('info', {}, file);
  const fileName = info.value.file;
  const base = path.join(root, '.figma', slug(fileName));
  const manifestFile = path.join(base, 'manifest.json');
  const prev = force ? null : readJson(manifestFile, null);
  const manifest = {
    tool: `fig-bridge ${VERSION}`, file: fileName, fileKey: info.client?.fileKey || prev?.fileKey || null,
    createdAt: prev?.createdAt || new Date().toISOString(), updatedAt: null, scale, json,
    skippedPages: [], errors: [], sections: {}, screens: {}, icons: icons ? prev?.icons || {} : {}, components: prev?.components || {},
  };
  fs.rmSync(path.join(base, 'telas'), { recursive: true, force: true });
  if (force) fs.rmSync(path.join(base, 'screens'), { recursive: true, force: true });

  const listing = (await hub.call('snapshot_list', { pages, skipPattern, screenTypes, componentScreenMinSize }, file)).value;
  const all = [];
  for (const page of listing) {
    if (page.skipped) { manifest.skippedPages.push(`${page.name} (${page.skipped})`); continue; }
    for (const sec of page.sections) manifest.sections[sec.id] = { name: sec.name, page: page.name, dir: path.join('screens', slug(page.name), slug(sec.name)), w: sec.w, h: sec.h };
    for (const s of page.screens) {
      const dir = path.join('screens', slug(page.name), ...(s.section ? [slug(s.section)] : []), `${slug(s.name)}-${idSlug(s.id)}`);
      all.push({ ...s, page: page.name, dir });
    }
  }

  const stats = { total: all.length, created: 0, updated: 0, unchanged: 0, removed: 0, pending: 0, icons: 0, errors: 0 };
  const changedSections = new Set();
  let done = 0;
  for (const s of all) {
    const old = prev?.screens?.[s.id];
    if (old && old.fmt === FORMAT && old.hash === s.hash && old.dir === s.dir && fs.existsSync(path.join(base, s.dir, 'screen.png'))) {
      manifest.screens[s.id] = old; stats.unchanged++; continue;
    }
    if (done >= limit) { stats.pending++; if (old) manifest.screens[s.id] = old; continue; }
    log(`snapshot ${done + 1}: ${s.page} / ${s.section ? s.section + ' / ' : ''}${s.name}`);
    if (old && old.dir !== s.dir) fs.rmSync(path.join(base, old.dir), { recursive: true, force: true });
    let r;
    try { r = (await hub.call('snapshot_screen', { nodeId: s.id, scale, json, cssDepth }, file)).value; } catch (e) {
      log(`  failed: ${e.message}`);
      manifest.errors.push({ id: s.id, name: s.name, page: s.page, error: e.message });
      stats.errors++; done++;
      if (old) manifest.screens[s.id] = old;
      continue;
    }
    write(base, path.join(s.dir, 'screen.png'), Buffer.from(r.png, 'base64'));
    write(base, path.join(s.dir, 'tree.txt'), treeText(r.tree) + '\n');
    write(base, path.join(s.dir, 'css.txt'), cssText(r.css) + '\n');
    if (json && r.json) write(base, path.join(s.dir, 'node.json'), JSON.stringify(r.json));
    else fs.rmSync(path.join(base, s.dir, 'node.json'), { force: true });
    for (const c of r.instances) manifest.components[c.id] = { name: c.name, set: c.set, w: c.w, h: c.h, icon: c.icon };
    manifest.screens[s.id] = {
      fmt: FORMAT, name: s.name, page: s.page, section: s.section || null, dir: s.dir, hash: r.hash, styles: r.styles || [], vars: r.vars || [], w: s.w, h: s.h, png: `${r.w}×${r.h}`,
      flows: r.flows, instances: Object.fromEntries(r.instances.map(c => [c.id, c.count])),
    };
    old ? stats.updated++ : stats.created++;
    if (s.section) changedSections.add(s.section);
    done++;
    manifest.updatedAt = new Date().toISOString();
    write(base, 'manifest.json', JSON.stringify(manifest, null, 1));
  }

  for (const [id, old] of Object.entries(prev?.screens || {})) {
    if (!manifest.screens[id]) { fs.rmSync(path.join(base, old.dir), { recursive: true, force: true }); stats.removed++; }
  }

  if (overview) {
    for (const [id, sec] of Object.entries(manifest.sections)) {
      const f = path.join(base, sec.dir, '_overview.png');
      if (!changedSections.has(sec.name) && fs.existsSync(f)) continue;
      try { write(base, path.join(sec.dir, '_overview.png'), Buffer.from((await hub.call('export_section_overview', { nodeId: id, scale: 0.5 }, file)).value, 'base64')); } catch (e) { log(`overview ${sec.name}: ${e.message}`); }
    }
  }

  if (!icons) fs.rmSync(path.join(base, 'icons'), { recursive: true, force: true });
  if (icons) {
    const used = new Set(Object.values(manifest.screens).flatMap(s => Object.keys(s.instances || {})));
    const taken = new Set(Object.values(manifest.icons));
    for (const id of used) {
      const c = manifest.components[id];
      if (!c?.icon || manifest.icons[id]) continue;
      let name = `icons/${slug(c.set ? `${c.set}-${c.name}` : c.name)}.svg`;
      if (taken.has(name)) name = name.replace(/\.svg$/, `-${idSlug(id)}.svg`);
      try {
        write(base, name, (await hub.call('export_svg', { nodeId: id, outlineText: true }, file)).value);
        manifest.icons[id] = name; taken.add(name); stats.icons++;
      } catch (e) { log(`icon ${c.name}: ${e.message}`); }
    }
  }

  let local = { collections: [], styles: { color: [], text: [], effect: [] } };
  try { local = (await hub.call('get_tokens', {}, file)).value; } catch (e) { log(`tokens: ${e.message}`); }
  const count = key => { const m = {}; for (const sc of Object.values(manifest.screens)) for (const id of sc[key] || []) m[id] = (m[id] || 0) + 1; return m; };
  const styleUse = count('styles'), varUse = count('vars');
  let used = { styles: [], vars: [] };
  try { used = (await hub.call('resolve_tokens', { styleIds: Object.keys(styleUse), varIds: Object.keys(varUse) }, file)).value; } catch (e) { log(`used tokens: ${e.message}`); }
  for (const x of used.styles) x.screens = styleUse[x.id];
  for (const x of used.vars) x.screens = varUse[x.id];
  const observed = observe(base, manifest);
  write(base, 'tokens.md', tokensDoc(fileName, local, used, observed));
  write(base, 'tokens.json', JSON.stringify({ local, used, observed }, null, 1));
  write(base, 'components.md', componentsDoc(manifest, icons));
  write(base, 'flows.md', flowsDoc(manifest));
  manifest.updatedAt = new Date().toISOString();
  write(base, 'manifest.json', JSON.stringify(manifest, null, 1));
  write(base, 'INDEX.md', indexDoc(manifest, stats));
  const gitignored = ensureGitignore(root);
  return { dir: base, ms: Date.now() - started, gitignored, ...stats };
}

function componentsDoc(m, icons) {
  const groups = new Map();
  for (const s of Object.values(m.screens)) {
    for (const [id, count] of Object.entries(s.instances || {})) {
      const c = m.components[id];
      if (!c) continue;
      const key = c.set || c.name;
      const g = groups.get(key) || { name: key, icon: c.icon, variants: new Map(), screens: new Set(), ids: new Set() };
      g.ids.add(id);
      g.variants.set(c.set ? c.name : '(single)', (g.variants.get(c.set ? c.name : '(single)') || 0) + count);
      g.screens.add(s.name);
      groups.set(key, g);
    }
  }
  const lines = [...groups.values()].sort((a, b) => b.screens.size - a.screens.size || a.name.localeCompare(b.name)).map(g =>
    `- **${g.name}**${g.icon ? ` (icon; id ${[...g.ids].slice(0, 6).join(', ')})` : ''} · ${g.screens.size} screen(s) · ${[...g.variants].map(([v, n]) => `${v} ×${n}`).join(', ')}`);
  const note = icons ? 'Icons exported to icons/.' : 'Icons not exported: to use one, call export_svg with the listed id.';
  return `# Components used in "${m.file}"\n\nGrouped by component set, with variants and occurrence counts. ${note}\n\n${lines.join('\n') || '(none)'}\n`;
}

function observe(base, m) {
  const colors = new Map(), fonts = new Map(), radii = new Map(), gaps = new Map();
  const bump = (map, k) => map.set(k, (map.get(k) || 0) + 1);
  for (const sc of Object.values(m.screens)) {
    let t = '';
    try { t = fs.readFileSync(path.join(base, sc.dir, 'tree.txt'), 'utf8'); } catch { continue; }
    for (const [, kind, hex] of t.matchAll(/\b(bg|color|border) (#[0-9A-F]{6}(?:[0-9A-F]{2})?)/g)) bump(colors, `${hex} ${kind}`);
    for (const [, f] of t.matchAll(/ · ([A-Z][\w ]+? (?:Thin|Light|Regular|Medium|Semi Bold|SemiBold|Bold|Extra Bold|Black|Italic)[\w ]* \d+(?:\.\d+)? lh[\d.]+(?:px|%)?)/g)) bump(fonts, f);
    for (const [, r] of t.matchAll(/ · r([\d/]+)\b/g)) bump(radii, r);
    for (const [, g] of t.matchAll(/\bgap(\d+)/g)) bump(gaps, g);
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
  out.push('', '## Observed in screens', '', 'Occurrence counts from tree.txt. Useful when the file does not use tokens: the most frequent values are the actual palette.', '');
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
  for (const s of Object.values(m.screens)) {
    for (const f of s.flows || []) {
      const label = f.text ? `"${f.text}"` : `"${f.from}"`;
      const trig = triggers[f.trigger] || f.trigger;
      if (f.navigation === 'CHANGE_TO') {
        const k = `"${f.from}" (${trig})`;
        const g = states.get(k) || { n: 0, screens: new Set() };
        g.n++; g.screens.add(s.name); states.set(k, g);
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
    `Updated ${new Date(m.updatedAt).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'} · ${m.tool} · ${st.total} screens · PNG ${m.scale}x${m.fileKey ? ` · fileKey ${m.fileKey}` : ''}`,
    '',
    'How to use: find the screen below and open only its files. `tree.txt` has structure, text, fonts, layout and colors; `css.txt` has Dev Mode CSS; `screen.png` is the visual. See also tokens.md, components.md and flows.md.',
  ];
  if (m.skippedPages.length) out.push('', `Skipped pages: ${m.skippedPages.join(', ')}`);
  if (m.errors.length) out.push('', `**Screens with errors (${m.errors.length}):** ${m.errors.map(e => `${e.name} (${e.id}): ${e.error}`).join('; ')}`);
  if (st.pending) out.push('', `**Incomplete:** ${st.pending} screens left. Run the snapshot again to continue.`);
  const byPage = new Map();
  for (const [id, s] of Object.entries(m.screens)) {
    if (!byPage.has(s.page)) byPage.set(s.page, new Map());
    const secs = byPage.get(s.page);
    const key = s.section || '';
    if (!secs.has(key)) secs.set(key, []);
    secs.get(key).push([id, s]);
  }
  for (const [page, secs] of byPage) {
    out.push('', `## Page "${page}"`);
    for (const [sec, list] of secs) {
      const secInfo = Object.values(m.sections).find(x => x.name === sec && x.page === page);
      out.push('', sec ? `### Section "${sec}"${secInfo ? ` (overview: ${secInfo.dir}/_overview.png)` : ''}` : '### Outside sections', '', '| Screen | id | size | folder |', '| --- | --- | --- | --- |');
      for (const [id, s] of list) out.push(`| ${s.name} | ${id} | ${s.w}×${s.h} | ${s.dir.split(path.sep).join('/')} |`);
    }
  }
  return out.join('\n') + '\n';
}

export const snapshotSummary = r => [
  `snapshot in ${r.dir} (${(r.ms / 1000).toFixed(1)} s)`,
  `${r.total} screens: ${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged, ${r.removed} removed${r.pending ? `, ${r.pending} pending (call again)` : ''}${r.icons ? `; ${r.icons} new icons` : ''}${r.errors ? `; ${r.errors} with errors (see INDEX.md)` : ''}`,
  r.gitignored ? '.figma/ added to .gitignore' : null,
  `start with ${path.join(r.dir, 'INDEX.md')}`,
].filter(Boolean).join('\n');
