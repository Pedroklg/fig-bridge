import crypto from 'node:crypto';
import { config } from './config.mjs';
import { openFigmaFile } from './figma-app.mjs';
import { normalizeNodeId, parseFigmaUrl } from './figma-url.mjs';
import { save, safeName, kb } from './files.mjs';
import { treeText, cssText, framesText, nodesText, tokensText } from './format.mjs';
import { NO_FILE_MSG } from './hub.mjs';
import { restEnabled, restImage, restNodes, restToTree } from './rest.mjs';
import { parseSnapshotOpts, snapshot, snapshotSummary } from './snapshot.mjs';

const text = t => ({ content: [{ type: 'text', text: t }] });
const limit = t => (t.length > config.maxText ? `${t.slice(0, config.maxText)}\n…(truncated at ${config.maxText} characters; full output in the file)` : t);

function nodeIdFrom(a) {
  const rawId = typeof a.nodeId === 'string' ? a.nodeId.trim() : a.nodeId;
  const raw = rawId || (a.url ? parseFigmaUrl(a.url).nodeId : undefined);
  if (!raw) throw new Error('provide nodeId (e.g. "12:34") or a Figma url with node-id');
  return normalizeNodeId(raw) || String(raw).trim();
}

export function restNodesFile(ids) {
  const stem = safeName(ids.join('_'));
  const capped = stem.length > 100
    ? `${stem.slice(0, 60)}-${crypto.createHash('sha1').update(stem).digest('hex').slice(0, 12)}`
    : stem;
  return `rest/${capped}-nodes.json`;
}

const P = {
  file: { type: 'string', description: 'Figma file name, only needed if more than one file is connected' },
  nodeId: { type: 'string', description: 'Node ID ("12:34"); also accepts "12-34"' },
  url: { type: 'string', description: 'Figma link with node-id (alternative to nodeId)' },
  full: { type: 'boolean', description: 'Resend even if unchanged from the previous call' },
};
const schema = (props = {}, required = []) => ({ type: 'object', properties: { ...props, file: P.file }, required });

export function buildTools(hub) {
  const lastSent = new Map();
  const scopeOf = (r, a) => r.client?.id || r.client?.file || a.file || '';
  const reply = (scope, key, body, file, full) => {
    const fullKey = `${scope}|${key}`;
    const hash = crypto.createHash('sha1').update(body).digest('hex');
    if (config.dedupe && !full && lastSent.get(fullKey) === hash) {
      return text(`(same as the previous call, no changes in Figma${file ? `; full output in ${file}` : ''}. Use full:true to resend.)`);
    }
    lastSent.set(fullKey, hash);
    return text(limit((file ? `file: ${file}\n` : '') + body));
  };
  const call = (cmd, args, file, opts) => hub.call(cmd, args, file, opts);
  const tools = [
    {
      name: 'status', description: 'Connection status, connected files, and output folder. Call first.',
      inputSchema: schema(),
      run: async () => {
        const s = await hub.status();
        const note = s.warning || hub.staleLeaderNote?.();
        const files = s.files?.length ? s.files.map(f => `"${f.file}" (page "${f.page}")`).join(', ') : NO_FILE_MSG;
        return text([`role: ${hub.role}${s.error ? ` (error: ${s.error})` : ''}`, note ? `warning: ${note}` : null, `files: ${files}`, `output: ${config.out}`, `REST: ${restEnabled() ? 'on (token in .env)' : 'off'}`].filter(Boolean).join('\n'));
      },
    },
    {
      name: 'list_frames', description: 'Pages and top-level frames/sections.',
      inputSchema: schema({ page: { type: 'string', description: 'Filter by page name' }, full: P.full }),
      run: async a => { const r = await call('list_frames', { page: a.page }, a.file, { noCache: !!a.full }); return reply(scopeOf(r, a), `frames|${a.page ?? ''}`, framesText(r.value), null, a.full); },
    },
    {
      name: 'find_nodes', description: 'Search nodes by name substring and/or type (FRAME, INSTANCE, TEXT, COMPONENT…).',
      inputSchema: schema({ name: { type: 'string' }, type: { type: 'string' }, limit: { type: 'number', default: 30 } }),
      run: async a => text(nodesText((await call('find_nodes', { name: a.name, type: a.type, limit: a.limit || 30 }, a.file)).value)),
    },
    {
      name: 'get_selection', description: 'Nodes currently selected in Figma.',
      inputSchema: schema(),
      run: async a => text(nodesText((await call('get_selection', {}, a.file)).value)),
    },
    {
      name: 'wait_for_selection', description: 'Wait for the user to select a node in Figma and return the selection.',
      inputSchema: schema({ timeoutSec: { type: 'number', default: 120 } }),
      run: async a => { const r = await call('__wait_selection', { timeoutSec: a.timeoutSec || 120 }, a.file); return text(r.value ? nodesText(r.value) : 'timed out with no new selection'); },
    },
    {
      name: 'export_png', description: 'Render node via Figma. Saves PNG to disk at the requested scale and returns a scaled-down preview.',
      inputSchema: schema({ nodeId: P.nodeId, url: P.url, scale: { type: 'number', default: 2 }, preview: { type: 'boolean', default: true, description: 'false = save only, do not return image' } }),
      run: async a => {
        const id = nodeIdFrom(a), scale = a.scale || 2;
        const r = await call('export_png', { nodeId: id, scale, previewMax: a.preview === false ? 0 : config.previewMax }, a.file);
        const file = save(`${safeName(id)}@${scale}x.png`, Buffer.from(r.value.file, 'base64'));
        const info = { type: 'text', text: `file: ${file} (${r.value.w}×${r.value.h} px${r.cached ? ', cached' : ''})` };
        if (a.preview === false) return { content: [info] };
        return { content: [{ type: 'image', mimeType: 'image/png', data: r.value.preview || r.value.file }, info] };
      },
    },
    {
      name: 'export_batch', description: 'Export multiple PNGs straight to disk without returning images.',
      inputSchema: schema({ nodeIds: { type: 'array', items: { type: 'string' } }, scale: { type: 'number', default: 2 }, folder: { type: 'string', description: 'Subfolder inside the output directory' } }, ['nodeIds']),
      run: async a => {
        if (!Array.isArray(a.nodeIds) || !a.nodeIds.length) throw new Error('provide a non-empty nodeIds array');
        const scale = a.scale || 2;
        const r = await call('export_batch', { nodeIds: a.nodeIds.map(id => nodeIdFrom({ nodeId: id })), scale }, a.file);
        return text(r.value.map(x => x.error ? `${x.id}: error ${x.error}` : `${x.id} "${x.name}": ${save(`${a.folder ? safeName(a.folder) + '/' : ''}${safeName(x.id)}@${scale}x.png`, Buffer.from(x.b64, 'base64'))}`).join('\n'));
      },
    },
    {
      name: 'export_svg', description: 'Export SVG of a node (icons, vectors). Saves to disk; returns SVG inline only if small or inline:true.',
      inputSchema: schema({ nodeId: P.nodeId, url: P.url, outlineText: { type: 'boolean', default: true }, inline: { type: 'boolean', default: false } }),
      run: async a => {
        const id = nodeIdFrom(a);
        const svg = (await call('export_svg', { nodeId: id, outlineText: a.outlineText !== false }, a.file)).value;
        const file = save(`${safeName(id)}.svg`, svg);
        return text(`file: ${file} (${kb(file)})${a.inline || svg.length < 1500 ? `\n${limit(svg)}` : ''}`);
      },
    },
    {
      name: 'get_tree', description: 'Compact layer tree with resolved overrides: type, name, size, id, text, font, layout, colors, component. Hidden layers excluded by default.',
      inputSchema: schema({ nodeId: P.nodeId, url: P.url, depth: { type: 'number', default: 4 }, includeHidden: { type: 'boolean', default: false }, coords: { type: 'boolean', default: false }, full: P.full }),
      run: async a => {
        const id = nodeIdFrom(a), args = { nodeId: id, depth: a.depth ?? 4, includeHidden: !!a.includeHidden };
        const r = await call('get_tree', args, a.file, { noCache: !!a.full });
        const file = save(`${safeName(id)}-tree.json`, JSON.stringify(r.value));
        return reply(scopeOf(r, a), `tree|${JSON.stringify(args)}|${!!a.coords}`, treeText(r.value, { coords: a.coords }), file, a.full);
      },
    },
    {
      name: 'get_css', description: 'Dev Mode CSS (getCSSAsync) for the node and children; duplicate CSS becomes a reference. Use as spec.',
      inputSchema: schema({ nodeId: P.nodeId, url: P.url, depth: { type: 'number', default: 2 }, includeHidden: { type: 'boolean', default: false }, full: P.full }),
      run: async a => {
        const id = nodeIdFrom(a), args = { nodeId: id, depth: a.depth ?? 2, includeHidden: !!a.includeHidden };
        const r = await call('get_css', args, a.file, { noCache: !!a.full });
        const file = save(`${safeName(id)}-css.json`, JSON.stringify(r.value));
        return reply(scopeOf(r, a), `css|${JSON.stringify(args)}`, cssText(r.value), file, a.full);
      },
    },
    {
      name: 'get_tokens', description: 'Local variables (by mode) and color, text, and effect styles in the file.',
      inputSchema: schema({ full: P.full }),
      run: async a => {
        const r = await call('get_tokens', {}, a.file, { noCache: !!a.full });
        const file = save('tokens.json', JSON.stringify(r.value, null, 1));
        return reply(scopeOf(r, a), 'tokens', tokensText(r.value), file, a.full);
      },
    },
    {
      name: 'get_node_json', description: 'Full REST-format JSON (JSON_REST_V1), saved to file only. Use for scripts like measure.',
      inputSchema: schema({ nodeId: P.nodeId, url: P.url }),
      run: async a => {
        const id = nodeIdFrom(a);
        const file = save(`${safeName(id)}-rest.json`, JSON.stringify((await call('get_node_json', { nodeId: id }, a.file)).value));
        return text(`file: ${file} (${kb(file)})`);
      },
    },
    {
      name: 'snapshot', description: 'Create or update .figma/<file>/ in the project: screens (PNG, tree, CSS), tokens, components, and flows. Incremental; returns a summary only.',
      inputSchema: schema({
        pages: { type: 'array', items: { type: 'string' }, description: 'Only pages whose name contains one of these terms' },
        types: { type: 'array', items: { type: 'string' }, description: `Node types treated as screens (default: ${config.screenTypes.join(', ')})` },
        force: { type: 'boolean', default: false, description: 'Rebuild everything from scratch' },
        scale: { type: 'number', default: config.snapshotScale, description: 'PNG scale (default from config)' },
        json: { type: 'boolean', default: false, description: 'Save node.json per screen (large; only for measure)' },
        icons: { type: 'boolean', default: false, description: 'Export used icons to icons/*.svg' },
        limit: { type: 'number', default: config.snapshotLimit, description: 'Max screens rebuilt per call (default from config; 0 = list only); call again to continue' },
      }),
      run: async a => text(snapshotSummary(await snapshot(hub, parseSnapshotOpts(a, { defaultLimit: config.snapshotLimit })))),
    },
  ];

  if (process.platform === 'linux') {
    tools.push({
      name: 'open_file',
      description: 'Open one Figma link in figma-linux-next, start the fig-bridge plugin, and wait until it connects. Linux + figma-linux-next only; may restart the app only when restart is true — ask the user before passing restart: true. Automatically duplicates view-only files to drafts only when Figma offers "Duplicate to your drafts" (never bypasses missing permissions). For multiple links, call open_file once per link.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Figma link (/design/, /file/, or /proto/)' },
          restart: { type: 'boolean', default: false, description: 'Restart figma-linux-next with remote debugging if already running without it (ask the user before passing true)' },
          devMode: { type: 'boolean', default: false, description: 'Switch to Dev Mode (Shift+D) before starting the plugin (for view-only files with a Dev or Full seat)' },
          duplicate: { enum: ['auto', true, false], default: config.openDuplicate, description: '"auto" (default): duplicate to drafts if view-only and devMode is false; true: always work on a copy; false: never duplicate' },
          freshCopy: { type: 'boolean', default: false, description: 'Duplicate again and update copies.json instead of reopening an existing recorded copy' },
        },
        required: ['url'],
      },
      run: async a => {
        const res = await openFigmaFile(hub, {
          url: a.url,
          restart: !!a.restart,
          devMode: !!a.devMode,
          duplicate: a.duplicate !== undefined ? a.duplicate : config.openDuplicate,
          freshCopy: !!a.freshCopy,
        });
        const lines = [`connected: ${res.file}${res.converted ? ' (converted /proto/ link to /design/)' : ''}`];
        if (res.duplicated) {
          lines.push(`copy: ${res.url}${res.reusedCopy && res.copyAge ? ` (created ${res.copyAge}; pass freshCopy: true to duplicate again)` : ''}`);
        }
        return text(lines.join('\n'));
      },
    });
  }

  if (restEnabled()) {
    const keyOf = a => a.fileKey || (a.url ? parseFigmaUrl(a.url).key : undefined) || (() => { throw new Error('provide url or fileKey'); })();
    tools.push(
      {
        name: 'rest_export_png', description: `PNG through the Figma REST API using your token, for when Figma Desktop is not open. Counts against your REST API rate limit (cached ${config.restCacheHours} h). Prefer export_png.`,
        inputSchema: { type: 'object', properties: { url: P.url, fileKey: { type: 'string' }, nodeId: P.nodeId, scale: { type: 'number', default: 2 } } },
        run: async a => {
          const id = nodeIdFrom(a), scale = a.scale || 2;
          const { png, cached } = await restImage(keyOf(a), id, scale);
          const file = save(`rest/${safeName(id)}@${scale}x.png`, png);
          return { content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }, { type: 'text', text: `file: ${file}${cached ? ' (cached)' : ''}` }] };
        },
      },
      {
        name: 'rest_get_nodes', description: `Node tree through the Figma REST API using your token, for when Figma Desktop is not open. Counts against your REST API rate limit (cached ${config.restCacheHours} h). Prefer get_tree.`,
        inputSchema: { type: 'object', properties: { url: P.url, fileKey: { type: 'string' }, nodeId: P.nodeId, nodeIds: { type: 'array', items: { type: 'string' } }, depth: { type: 'number', default: 3 } } },
        run: async a => {
          const ids = a.nodeIds?.length ? a.nodeIds.map(id => nodeIdFrom({ nodeId: id })) : [nodeIdFrom(a)];
          const depth = a.depth ?? 3;
          const { data, cached } = await restNodes(keyOf(a), ids, depth + 1);
          const file = save(restNodesFile(ids), JSON.stringify(data));
          const body = ids.map(id => data.nodes?.[id]?.document ? treeText(restToTree(data.nodes[id].document, depth)) : `${id}: not found`).join('\n');
          return text(limit(`file: ${file}${cached ? ' (cached)' : ''}\n${body}`));
        },
      },
    );
  }
  for (const t of tools) {
    const origRun = t.run;
    t.run = async a => {
      try { return await origRun(a); }
      catch (e) {
        const note = hub.staleLeaderNote?.();
        if (note && !String(e?.message || '').includes(note)) e.message = `${e.message} (${note})`;
        throw e;
      }
    };
  }
  return tools;
}
