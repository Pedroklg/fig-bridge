#!/usr/bin/env node
import { config, parseScreenTypes } from './config.mjs';
import { assertOpenSupported, openFigmaFile, parseFigmaUrl } from './figma-app.mjs';
import { Hub } from './hub.mjs';
import { snapshot, snapshotSummary } from './snapshot.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = name => argv.includes(`--${name}`);
const value = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const VALUE_FLAGS = new Set(['--file', '--pages', '--scale', '--limit', '--skip', '--types']);

function positional(args) {
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.has(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) return args[i];
  }
  return undefined;
}

function parseSnapshotOpts() {
  const rawScale = value('scale');
  const scale = rawScale !== undefined ? Number(rawScale) : config.snapshotScale;
  if (!Number.isFinite(scale) || scale <= 0) { console.error(`invalid --scale: ${rawScale}`); process.exit(1); }

  const rawLimit = value('limit');
  const limit = rawLimit !== undefined ? Number(rawLimit) : Infinity;
  if (rawLimit !== undefined && (!Number.isFinite(limit) || limit < 0)) { console.error(`invalid --limit: ${rawLimit}`); process.exit(1); }

  const rawTypes = value('types');
  const types = rawTypes !== undefined ? parseScreenTypes(rawTypes) : undefined;
  return {
    file: value('file'),
    pages: value('pages')?.split(',').map(s => s.trim()).filter(Boolean),
    skipPattern: value('skip'),
    screenTypes: types?.length ? types : undefined,
    force: flag('force'),
    scale,
    limit,
    json: flag('json'),
    icons: flag('icons'),
  };
}

if (cmd !== 'snapshot' && cmd !== 'open') {
  console.log(`usage:
  node cli.mjs snapshot [options]
  node cli.mjs open <url> [--restart] [--dev-mode] [--snapshot] [snapshot options…]

Open options (Linux + figma-linux-next):
  --restart          restart figma-linux-next with remote debugging if already running without it
  --dev-mode         switch to Dev Mode (Shift+D) before starting the plugin
  --snapshot         run snapshot for the opened file once the plugin connects

Snapshot options:
  --force            rebuild everything from scratch (default: changed only)
  --file <name>      Figma file name, if more than one is connected
  --pages <a,b>      only pages whose name contains any of these terms
  --scale <n>        PNG scale (default: ${config.snapshotScale})
  --limit <n>        max screens to rebuild in this run (default: no limit)
  --json             save node.json per screen (large; only for measure)
  --icons            export used icons to icons/*.svg
  --skip <regex>     regex for skipped pages (default: cover, discarded, wireframes, benchmark, references, archive…)
  --types <a,b>      node types treated as screens (default: ${config.screenTypes.join(',')})

Defaults come from ~/.fig-bridge/.env (or environment variables).
Writes to ./.figma/<file>/ in the current folder. Requires the fig-bridge plugin open in Figma.`);
  process.exit(cmd ? 1 : 0);
}

if (cmd === 'open') {
  const rawUrl = positional(argv.slice(1));
  let parsed;
  try { parsed = parseFigmaUrl(rawUrl); } catch (e) { console.error(`error: ${e.message}`); process.exit(1); }
  try { assertOpenSupported(); } catch (e) { console.error(`error: ${e.message}`); process.exit(1); }

  const doSnapshot = flag('snapshot');
  const snapOpts = doSnapshot ? parseSnapshotOpts() : null;
  if (parsed.converted) console.error(`notice: /proto/ links do not run plugins; opening ${parsed.url}`);

  const hub = new Hub();
  await hub.start();
  const finish = code => { process.exitCode = code; hub.stop(); };

  if (hub.role === 'error') {
    console.error(hub.error);
    finish(1);
  } else {
    let waited = false;
    try {
      const { file } = await openFigmaFile(hub, { url: parsed.url, restart: flag('restart'), devMode: flag('dev-mode'), onTick: i => {
        if (!waited) { waited = true; process.stderr.write('waiting for the fig-bridge plugin in Figma'); }
        if (i % 5 === 0) process.stderr.write('.');
      } });
      if (waited) process.stderr.write(' connected\n');
      console.log(`connected: ${file}`);
      if (doSnapshot) {
        const r = await snapshot(hub, { ...snapOpts, file: snapOpts.file || file });
        console.log(snapshotSummary(r));
      }
      finish(0);
    } catch (e) {
      if (waited) process.stderr.write('\n');
      console.error(`error: ${e.message}`);
      finish(1);
    }
  }
} else {
  const snapOpts = parseSnapshotOpts();
  const hub = new Hub();
  await hub.start();
  const finish = code => { process.exitCode = code; hub.stop(); };

  if (hub.role === 'error') {
    console.error(hub.error);
    finish(1);
  } else {
    const waitSec = config.pluginWaitSec;
    const waitLabel = waitSec >= 60 && waitSec % 60 === 0 ? `${waitSec / 60} min` : `${waitSec} s`;

    process.stderr.write('waiting for the fig-bridge plugin in Figma');
    let connected = false;
    for (let i = 0; ; i++) {
      const s = await hub.status();
      if (s.files?.length) { connected = true; break; }
      if (i >= waitSec) { console.error(`\nno file connected within ${waitLabel}. Open the plugin in Figma and run again.`); finish(1); break; }
      if (i % 5 === 0) process.stderr.write('.');
      await new Promise(r => setTimeout(r, 1000));
    }
    if (connected) {
      process.stderr.write(' connected\n');
      try {
        const r = await snapshot(hub, snapOpts);
        console.log(snapshotSummary(r));
        finish(0);
      } catch (e) {
        console.error(`error: ${e.message}`);
        finish(1);
      }
    }
  }
}
