#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { config, configEntries, configPaths } from './config.mjs';
import { assertOpenSupported, groupOpenUrls, openFigmaFile, openFigmaFiles, parseOpenUrl } from './figma-app.mjs';
import { Hub } from './hub.mjs';
import { parseSnapshotOpts, snapshot, snapshotSummary } from './snapshot.mjs';
import { waitForPlugin } from './wait.mjs';

const USAGE = `usage:
  node cli.mjs snapshot [options]
  node cli.mjs open <url> [url…] [--restart] [--dev-mode] [--duplicate | --no-duplicate] [--fresh-copy] [--snapshot] [snapshot options…]
  node cli.mjs config

Open options (Linux + figma-linux-next):
  --restart          restart figma-linux-next with remote debugging if already running without it
  --dev-mode         switch to Dev Mode (Shift+D) before starting the plugin
  --duplicate        always duplicate to your drafts and open the copy
  --no-duplicate     never duplicate view-only files
  --fresh-copy       duplicate again instead of reopening a copy recorded in copies.json
  --snapshot         run snapshot for each opened file once the plugin connects

Snapshot options:
  --force            rebuild everything from scratch (default: changed only)
  --file <name>      Figma file name, if more than one is connected
  --pages <a,b>      only pages whose name contains any of these terms
  --scale <n>        PNG scale (default: ${config.snapshotScale})
  --limit <n>        max screens to rebuild in this run (default: no limit; 0 = list only)
  --json             save node.json per screen (large; only for measure)
  --icons            export used icons to icons/*.svg
  --skip <regex>     regex for skipped pages (default: cover, discarded, wireframes, benchmark, references, archive…)
  --types <a,b>      node types treated as screens (default: ${config.screenTypes.join(',')})
  -h, --help         show this help

Defaults come from ~/.fig-bridge/config.json (or environment variables); secrets live in ~/.fig-bridge/.env.
Writes to ./.figma/<file>/ in the current folder. Requires the fig-bridge plugin open in Figma.`;

const SNAPSHOT_OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  force: { type: 'boolean' },
  file: { type: 'string' },
  pages: { type: 'string' },
  scale: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean' },
  icons: { type: 'boolean' },
  skip: { type: 'string' },
  types: { type: 'string' },
};

const OPEN_OPTIONS = {
  ...SNAPSHOT_OPTIONS,
  restart: { type: 'boolean' },
  'dev-mode': { type: 'boolean' },
  duplicate: { type: 'boolean' },
  'no-duplicate': { type: 'boolean' },
  'fresh-copy': { type: 'boolean' },
  snapshot: { type: 'boolean' },
};

function parseSubcommand(args, options, allowPositionals) {
  const res = parseArgs({ args, options, strict: true, allowPositionals, tokens: true });
  for (const t of res.tokens) {
    if (t.kind === 'option' && t.inlineValue === false && typeof t.value === 'string' && (t.value.startsWith('--') || t.value === '-h')) {
      throw new Error(`Option '--${t.name}' argument is missing`);
    }
  }
  return res;
}

const toSnapshotOpts = v => parseSnapshotOpts({
  file: v.file,
  pages: v.pages,
  skipPattern: v.skip,
  types: v.types,
  force: v.force,
  scale: v.scale,
  limit: v.limit,
  json: v.json,
  icons: v.icons,
});

async function withHub(fn) {
  const hub = new Hub();
  await hub.start();
  try {
    if (hub.role === 'error') {
      console.error(hub.error);
      process.exitCode = 1;
      return;
    }
    await fn(hub);
    if (process.exitCode === undefined) process.exitCode = 0;
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exitCode = 1;
  } finally {
    hub.stop();
  }
}

function makeTicker() {
  let waited = false;
  return {
    onTick: i => {
      if (!waited) { waited = true; process.stderr.write('waiting for the fig-bridge plugin in Figma'); }
      if (i % 5 === 0) process.stderr.write('.');
    },
    end: ok => { if (waited) { waited = false; process.stderr.write(ok ? ' connected\n' : '\n'); } },
  };
}

const argv = process.argv.slice(2);
const cmd = argv[0];

if (!cmd) {
  console.log(USAGE);
  process.exit(1);
}
if (cmd === '--help' || cmd === '-h') {
  console.log(USAGE);
  process.exit(0);
}
if (cmd !== 'snapshot' && cmd !== 'open' && cmd !== 'config') {
  console.error(`error: unknown command: ${cmd}`);
  console.log(USAGE);
  process.exit(1);
}

const SUBCOMMAND_OPTIONS = {
  snapshot: SNAPSHOT_OPTIONS,
  open: OPEN_OPTIONS,
  config: { help: { type: 'boolean', short: 'h' } },
};

let parsedArgs;
try {
  parsedArgs = parseSubcommand(argv.slice(1), SUBCOMMAND_OPTIONS[cmd], cmd === 'open');
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}

const { values, positionals } = parsedArgs;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

if (cmd === 'config') {
  const exists = p => (fs.existsSync(p) ? 'found' : 'not found');
  console.log(`home: ${configPaths.home}`);
  console.log(`config: ${configPaths.configFile} (${exists(configPaths.configFile)})`);
  console.log(`env: ${configPaths.envFile} (${exists(configPaths.envFile)})`);
  for (const e of configEntries) {
    const val = e.secret ? e.value : Array.isArray(e.value) ? JSON.stringify(e.value) : String(e.value);
    console.log(`${e.key} = ${val}  (${e.source})`);
  }
  process.exit(0);
}

if (cmd === 'open') {
  let duplicate = config.openDuplicate;
  for (const t of parsedArgs.tokens) {
    if (t.kind === 'option' && t.name === 'duplicate') duplicate = true;
    if (t.kind === 'option' && t.name === 'no-duplicate') duplicate = false;
  }

  let snapOpts = null;
  if (positionals.length <= 1) {
    let parsed;
    try {
      parsed = parseOpenUrl(positionals[0]);
      assertOpenSupported();
      if (values.snapshot) snapOpts = toSnapshotOpts(values);
    } catch (e) {
      console.error(`error: ${e.message}`);
      process.exit(1);
    }
    if (parsed.converted) console.error(`notice: /proto/ links do not run plugins; opening ${parsed.url}`);

    await withHub(async hub => {
      const tick = makeTicker();
      let res;
      try {
        res = await openFigmaFile(hub, {
          url: parsed.url,
          restart: Boolean(values.restart),
          devMode: Boolean(values['dev-mode']),
          duplicate,
          freshCopy: Boolean(values['fresh-copy']),
          onTick: tick.onTick,
        });
        tick.end(true);
      } catch (e) {
        tick.end(false);
        throw e;
      }
      console.log(`connected: ${res.file}`);
      if (res.duplicated) {
        console.log(`copy: ${res.url}${res.reusedCopy && res.copyAge ? ` (created ${res.copyAge})` : ''}`);
      }
      if (snapOpts) {
        const r = await snapshot(hub, {
          ...snapOpts,
          file: snapOpts.file || res.file,
          clientId: snapOpts.file ? undefined : res.clientId,
        });
        console.log(snapshotSummary(r));
      }
    });
  } else {
    let grouped;
    try {
      if (values.file) throw new Error('--file cannot be used with multiple URLs');
      grouped = groupOpenUrls(positionals);
      if (!grouped.groups.length && grouped.invalid.length) throw new Error(grouped.invalid[0].error);
      assertOpenSupported();
      if (values.snapshot) snapOpts = toSnapshotOpts(values);
    } catch (e) {
      console.error(`error: ${e.message}`);
      process.exit(1);
    }
    for (const g of grouped.groups) {
      if (g.primary.converted) console.error(`notice: /proto/ links do not run plugins; opening ${g.primary.url}`);
    }

    await withHub(async hub => {
      const tick = makeTicker();
      const batch = await openFigmaFiles(hub, positionals, {
        restart: Boolean(values.restart),
        devMode: Boolean(values['dev-mode']),
        duplicate,
        freshCopy: Boolean(values['fresh-copy']),
        snapshotOpts: snapOpts,
        runSnapshot: snapshot,
        onTick: tick.onTick,
        onResult: item => {
          tick.end(item.ok);
          if (item.ok) {
            console.log(`connected: ${item.file}`);
            if (item.duplicated) console.log(`copy: ${item.url}${item.reusedCopy && item.copyAge ? ` (created ${item.copyAge})` : ''}`);
            if (item.snapshot) console.log(snapshotSummary(item.snapshot));
          } else {
            console.error(`error (${item.key}): ${item.error}`);
          }
        },
      });
      console.log('summary:');
      for (const item of batch.results) {
        if (item.ok) {
          const parts = [`ok (${item.file})`];
          if (item.duplicated) parts.push(`copy: ${item.url}${item.reusedCopy && item.copyAge ? ` (created ${item.copyAge})` : ''}`);
          if (item.snapshot) parts.push(`snapshot: ${item.snapshot.dir}`);
          console.log(`- ${item.key}: ${parts.join(' · ')}`);
        } else {
          console.log(`- ${item.key}: error (${item.error})`);
        }
      }
      if (!batch.ok) process.exitCode = 1;
    });
  }
} else {
  let snapOpts;
  try { snapOpts = toSnapshotOpts(values); }
  catch (e) { console.error(`error: ${e.message}`); process.exit(1); }

  await withHub(async hub => {
    const tick = makeTicker();
    try {
      await waitForPlugin(hub, snapOpts.file || '', config.pluginWaitSec, tick.onTick, 0, {
        allowMultiple: !snapOpts.file,
        matchSubstring: Boolean(snapOpts.file),
        hint: 'Open the plugin in Figma and run again.',
      });
      tick.end(true);
    } catch (e) {
      tick.end(false);
      throw e;
    }
    const r = await snapshot(hub, snapOpts);
    console.log(snapshotSummary(r));
  });
}
