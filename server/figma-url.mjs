const ALL_KINDS = new Set(['design', 'file', 'proto', 'board', 'make', 'slides']);
export const OPEN_KINDS = new Set(['design', 'file', 'proto']);

export function normalizeNodeId(raw) {
  if (typeof raw !== 'string') return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  if (s.includes('%')) {
    try { s = decodeURIComponent(s); } catch {}
  }
  const m = s.match(/^(I?)(\d+[-:]\d+(?:;\d+[-:]\d+)*)$/i);
  if (!m) return undefined;
  return (m[1] ? 'I' : '') + m[2].replace(/(\d+)-(\d+)/g, '$1:$2');
}

export function parseFigmaUrl(raw, { allowKinds = ALL_KINDS } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('missing Figma URL');
  let u;
  try { u = new URL(raw.trim()); } catch { throw new Error(`invalid URL: ${raw}`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`invalid Figma URL protocol: ${u.protocol}`);
  const host = u.hostname.toLowerCase();
  if (host !== 'www.figma.com' && host !== 'figma.com') throw new Error(`not a figma.com URL: ${u.hostname}`);
  const m = u.pathname.match(/^\/([^/]+)\/([A-Za-z0-9]+)(\/.*)?$/);
  if (!m) throw new Error('invalid Figma file URL: expected https://www.figma.com/design/<key>/...');
  const kind = m[1].toLowerCase();
  if (!allowKinds.has(kind)) {
    throw new Error(
      allowKinds === OPEN_KINDS
        ? `unsupported Figma link type "/${kind}/": only /design/, /file/, and /proto/ links are supported`
        : `unsupported Figma link type "/${kind}/"`,
    );
  }
  const key = m[2];
  const nodeId = normalizeNodeId(u.searchParams.get('node-id') || '');
  let converted = false;
  if (kind === 'proto') {
    u.pathname = `/design/${key}${m[3] || ''}`;
    converted = true;
  }
  return { kind, key, nodeId, url: u.toString(), converted };
}
