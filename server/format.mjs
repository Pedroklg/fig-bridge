const clip = (s, n = 80) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const q = (s, max = 80) => JSON.stringify(clip(String(s).replace(/\s+/g, ' ').trim(), max));
const box = n => (n.w != null ? ` ${n.w}×${n.h}` : '');

function attrs(n, coords) {
  const a = [];
  if (coords && n.x != null) a.push(`@${n.x},${n.y}`);
  if (n.text != null) a.push(q(n.text, 2000));
  if (n.font) a.push(`${n.font}${n.lineHeight ? ` lh${n.lineHeight}` : ''}${n.align ? ` ${n.align}` : ''}`);
  if (n.segments) a.push(`segments: ${n.segments.map(s => `${q(s.chars, 2000)} ${s.font}${s.color ? ` ${s.color}` : ''}`).join(' | ')}`);
  if (n.layout) a.push(n.layout);
  if (n.sizing) a.push(n.sizing);
  if (n.fills?.length) a.push(`bg ${n.fills.join(',')}`);
  if (n.color) a.push(`color ${n.color}`);
  if (n.strokes?.length) a.push(`border ${n.strokes.join(',')}`);
  if (n.radius) a.push(`r${n.radius}`);
  if (n.effects?.length) a.push(`fx ${n.effects.join(',')}`);
  if (n.opacity != null) a.push(`op${n.opacity}`);
  if (n.clips) a.push('clip');
  if (n.component) a.push(`⟵ ${n.component}`);
  if (n.props && Object.keys(n.props).length) a.push(`{${Object.entries(n.props).map(([k, v]) => `${k}=${v}`).join(', ')}}`);
  if (n.visible === false) a.push('HIDDEN');
  if (n.more) a.push(`+${n.more} children`);
  if (n.warn) a.push(`⚠ ${n.warn}`);
  if (n.error) a.push(`⚠ error: ${n.error}`);
  return a.length ? ' · ' + a.join(' · ') : '';
}

export function treeText(root, { coords = false } = {}) {
  const lines = [];
  const walk = (n, d) => {
    lines.push(`${'  '.repeat(d)}${n.type} ${q(n.name)}${box(n)} #${n.id}${attrs(n, coords)}`);
    for (const k of n.children || []) walk(k, d + 1);
  };
  walk(root, 0);
  return lines.join('\n');
}

export function cssText(list) {
  const seen = new Map();
  return list.map(n => {
    const pad = '  '.repeat(n.depth);
    const head = `${pad}#${n.id} ${q(n.name)} [${n.type}]${n.text != null ? ' ' + q(n.text, 2000) : ''}${n.visible === false ? ' HIDDEN' : ''}`;
    const body = Object.entries(n.css || {}).map(([k, v]) => `${k}: ${v}`).join('; ');
    if (!body) return head;
    if (seen.has(body)) return `${head}\n${pad}  = same CSS as #${seen.get(body)}`;
    seen.set(body, n.id);
    return `${head}\n${pad}  ${body}`;
  }).join('\n');
}

export function framesText(pages) {
  return pages.map(p => [`page ${q(p.page)} #${p.id}`, ...p.frames.flatMap(f => [
    `  ${f.type} ${q(f.name)}${box(f)} #${f.id}`,
    ...(f.children || []).map(k => `    ${k.type} ${q(k.name)}${box(k)} #${k.id}`),
  ])].join('\n')).join('\n');
}

export const nodesText = nodes => nodes.length
  ? nodes.map(n => `${n.type} ${q(n.name)}${box(n)} #${n.id}${n.page ? ` (page ${q(n.page)})` : ''}`).join('\n')
  : '(none)';

export function tokensText(t) {
  const out = [];
  for (const c of t.collections || []) {
    out.push(`## ${c.name} (modes: ${c.modes.join(', ')})`);
    for (const v of c.vars) out.push(`${v.name} [${v.type}]: ${c.modes.map(m => v.values[m] ?? '—').join(' | ')}`);
  }
  for (const [kind, list] of Object.entries(t.styles || {})) {
    if (!list.length) continue;
    out.push(`## ${kind} styles`);
    for (const s of list) out.push(`${s.name}: ${s.value}`);
  }
  return out.join('\n') || '(no local variables or styles)';
}
