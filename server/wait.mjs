import { config } from './config.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const cleanTitle = raw => String(raw || '').replace(/\s+[–—-]\s+Figma$/i, '').trim();

export async function waitForPluginClient(
  hub,
  title,
  waitSec = config.pluginWaitSec,
  onTick,
  since = 0,
  { allowMultiple = false, matchSubstring = false, hint, excludeIds } = {},
) {
  const raw = String(title || '').trim();
  const want = cleanTitle(title).toLowerCase();
  const waitLabel = waitSec >= 60 && waitSec % 60 === 0 ? `${waitSec / 60} min` : `${waitSec} s`;
  const defaultHint = 'Make sure the fig-bridge plugin is imported in figma-linux-next (for view-only files, use --dev-mode with a Dev or Full seat).';
  for (let i = 0; ; i++) {
    const s = await hub.status();
    const files = (s.files || []).filter(f => (!since || (f.since ?? 0) >= since) && (!excludeIds || !f.id || !excludeIds.has(f.id)));
    let match = null;
    if (want) {
      const exact = files.filter(f => (f.fileKey && f.fileKey === raw) || (f.file || '').trim().toLowerCase() === want);
      if (exact.length) match = exact[0];
      else if (matchSubstring) {
        const sub = files.filter(f => (f.file || '').toLowerCase().includes(want));
        if (sub.length === 1) match = sub[0];
      }
    } else if (allowMultiple ? files.length >= 1 : files.length === 1) {
      match = files[0];
    }
    if (match) return match;
    if (i >= waitSec) {
      const what = want ? `plugin did not connect for "${title}"` : (allowMultiple ? 'no file connected' : 'plugin did not connect');
      throw new Error(`${what} within ${waitLabel}. ${hint || defaultHint}`);
    }
    onTick?.(i);
    await sleep(1000);
  }
}

export async function waitForPlugin(
  hub,
  title,
  waitSec = config.pluginWaitSec,
  onTick,
  since = 0,
  opts = {},
) {
  const match = await waitForPluginClient(hub, title, waitSec, onTick, since, opts);
  return opts?.returnClient ? match : match.file;
}
