import { spawn, fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(err => (err ? reject(err) : resolve(p)));
  });
});
const port = await freePort();
const secret = crypto.randomBytes(32).toString('hex');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figbridge-'));
const env = { ...process.env, FIG_BRIDGE_HOME: tmp, FIG_BRIDGE_OUT: path.join(tmp, 'out'), FIG_BRIDGE_PORT: String(port), FIG_BRIDGE_SECRET: secret, FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE: '0' };
let failures = 0;
const ok = (cond, label) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) failures++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const httpReq = (targetPort, method, reqPath, headers = {}, body = null) => new Promise((resolve, reject) => {
  let settled = false;
  const req = http.request({ host: '127.0.0.1', port: targetPort, method, path: reqPath, headers }, res => {
    const chunks = [];
    res.on('data', c => chunks.push(c));
    res.on('end', () => { settled = true; resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }); });
  });
  req.on('error', err => { if (!settled) reject(err); });
  if (body !== null) req.end(body); else req.end();
});

const proj = path.join(tmp, 'project');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
function mcp(name, extraEnv = {}) {
  const p = spawn('node', [path.join(root, 'server/index.mjs')], { env: { ...env, ...extraEnv }, cwd: proj, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map(); let id = 0;
  readline.createInterface({ input: p.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  p.stderr.on('data', d => process.env.VERBOSE && process.stderr.write(`[${name}] ${d}`));
  const req = (method, params) => new Promise(r => { const i = ++id; waiting.set(i, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n'); });
  const tool = async (n, a = {}) => (await req('tools/call', { name: n, arguments: a })).result;
  const txt = r => r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  return { p, req, tool, txt };
}

const a = mcp('A');
await a.req('initialize', {});
const list = (await a.req('tools/list')).result.tools.map(t => t.name);
ok(list.includes('get_tokens') && !list.includes('rest_export_png'), `tools without token: ${list.length} (${list.join(', ')})`);
ok(process.platform === 'linux' ? list.includes('open_file') : !list.includes('open_file'), `open_file tool ${process.platform === 'linux' ? 'registered on Linux' : `omitted on ${process.platform}`}`);

const noFileExpected = 'no Figma file connected. In Figma Desktop open the file and run Plugins → Development → fig-bridge (keep its window open).';
let r = await a.tool('status');
ok(a.txt(r).includes(noFileExpected), 'status shows disconnected-plugin message when no file connected');

const health = await httpReq(port, 'GET', '/health');
const healthJson = JSON.parse(health.body);
ok(health.status === 200 && healthJson.name === 'fig-bridge' && typeof healthJson.version === 'string' && Object.keys(healthJson).length === 2, '/health returns 200 { name, version } without secret');

const rpcNoSecret = await httpReq(port, 'POST', '/rpc', {}, JSON.stringify({ cmd: '__status', args: {} }));
ok(rpcNoSecret.status === 401 && rpcNoSecret.body === 'unauthorized', '/rpc without secret -> 401');

const rpcWrongSecret = await httpReq(port, 'POST', '/rpc', { 'X-Fig-Bridge-Secret': '0'.repeat(secret.length) }, JSON.stringify({ cmd: '__status', args: {} }));
ok(rpcWrongSecret.status === 401 && rpcWrongSecret.body === 'unauthorized', '/rpc with wrong secret -> 401');

const rpcEvilOrigin = await httpReq(port, 'POST', '/rpc', { 'X-Fig-Bridge-Secret': secret, Origin: 'https://evil.example' }, JSON.stringify({ cmd: '__status', args: {} }));
ok(rpcEvilOrigin.status === 403, '/rpc with evil Origin and valid secret -> 403');

const optEvilOrigin = await httpReq(port, 'OPTIONS', '/next', { Origin: 'https://evil.example' });
ok(optEvilOrigin.status === 403 && !optEvilOrigin.headers['access-control-allow-origin'], 'OPTIONS with evil Origin -> 403');

const badHost = await httpReq(port, 'POST', '/rpc', { Host: `evil.example:${port}`, 'X-Fig-Bridge-Secret': secret }, JSON.stringify({ cmd: '__status', args: {} }));
ok(badHost.status === 403, 'Host: evil.example:<port> -> 403');

const optNull = await httpReq(port, 'OPTIONS', '/next', { Origin: 'null' });
ok(
  optNull.status === 204
  && optNull.headers['access-control-allow-origin'] === '*'
  && optNull.headers['access-control-allow-private-network'] === 'true'
  && optNull.headers['access-control-allow-headers'] === 'X-Fig-Bridge-Secret',
  'OPTIONS from Origin: null -> 204 with CORS and private-network headers',
);

const bigBody = Buffer.alloc(2 * 1024 * 1024, 'a');
const rejected = p => p.catch(e => (['EPIPE', 'ECONNRESET'].includes(e.code) ? { status: 413 } : Promise.reject(e)));
const bigEvent = await rejected(httpReq(port, 'POST', '/event', { 'X-Fig-Bridge-Secret': secret }, bigBody));
ok(bigEvent.status === 413, '/event with 2 MB body -> 413');

const bigChunked = await rejected(httpReq(port, 'POST', '/event', { 'X-Fig-Bridge-Secret': secret, 'Transfer-Encoding': 'chunked' }, bigBody));
ok(bigChunked.status === 413, '/event with 2 MB chunked body -> 413');

const ghost = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/next?client=ghost1&started=12345&file=Ghost%20file', headers: { 'X-Fig-Bridge-Secret': secret } });
ghost.on('error', () => {});
ghost.end();
const statusRaw = async () => JSON.parse((await httpReq(port, 'POST', '/rpc', { 'X-Fig-Bridge-Secret': secret }, JSON.stringify({ cmd: '__status', args: {} }))).body).data.files;
const statusFiles = async () => (await statusRaw()).map(x => x.file);
await sleep(300);
const ghostBefore = await statusFiles();
ok((await statusRaw()).find(x => x.file === 'Ghost file')?.since === 12345, 'status reports the plugin start time as since');
ghost.destroy();
await sleep(300);
const ghostAfter = await statusFiles();
ok(ghostBefore.includes('Ghost file') && !ghostAfter.includes('Ghost file'), 'plugin client is dropped when its long-poll disconnects');

const plugin = fork(path.join(root, 'test/mock-figma.mjs'), { env, silent: true });
await sleep(800);

r = await a.tool('status');
ok(a.txt(r).includes('"design"'), 'status shows connected file');

r = await a.tool('list_frames');
ok(a.txt(r).includes('Task list') && a.txt(r).includes('#20:2'), 'list_frames includes section children');

r = await a.tool('get_tree', { nodeId: '10-1' });
const tree = a.txt(r);
ok(tree.includes('"Cancel"') && tree.includes('Inter Semi Bold 12') && !tree.includes('Show completed'), 'get_tree: text, font and hidden excluded');
ok(tree.includes('⟵ Button / Type=Secondary') && tree.includes('{ShowCompleted=false}'), 'get_tree: component and props');
ok(tree.includes('flex-col') && tree.includes('bg #FFFFFF') && tree.includes('r8') && tree.includes('clip'), 'get_tree: layout, background, radius and clip');
console.log('---- get_tree sample ----\n' + tree + '\n--------------------------');

r = await a.tool('get_tree', { nodeId: '10:1' });
ok(a.txt(r).startsWith('(same as the previous call'), 'dedupe on identical repeat');

plugin.send('edit'); await sleep(300);
r = await a.tool('get_tree', { nodeId: '10:1', full: true });
ok(a.txt(r).includes('"Cancel"'), 'full:true resends');

r = await a.tool('get_css', { nodeId: '10:1', depth: 3 });
ok(a.txt(r).includes('= same CSS as') || a.txt(r).includes('display: flex'), 'compact get_css');

r = await a.tool('export_png', { nodeId: '20:1', scale: 2 });
const img = r.content.find(c => c.type === 'image');
const head = Buffer.from(img.data, 'base64');
ok(head.readUInt32BE(16) === 1200, `preview scaled down to 1200 px (file ${a.txt(r)})`);

r = await a.tool('export_batch', { nodeIds: ['10:1', '9:9'], folder: 'refs' });
ok(a.txt(r).includes('refs') && a.txt(r).includes('9:9: error'), 'export_batch with isolated error');

r = await a.tool('export_batch', { nodeIds: ['10:1'], folder: '..' });
ok(fs.existsSync(path.join(env.FIG_BRIDGE_OUT, '_', '10_1@2x.png')) && !fs.existsSync(path.join(tmp, '10_1@2x.png')), 'export_batch folder ".." stays inside output dir');

r = await a.tool('export_svg', { url: 'https://www.figma.com/design/TESTKEY0/x?node-id=10-1' });
ok(a.txt(r).includes('<svg id="10:1"/>'), 'export_svg via url');

r = await a.tool('get_tokens');
ok(a.txt(r).includes('Border/default [color]: → Neutral/500') && a.txt(r).includes('Body/12: Inter Regular 12 lh130%'), 'get_tokens with alias and styles');

const wait = a.tool('wait_for_selection', { timeoutSec: 5 });
await sleep(300); plugin.send('select');
ok(a.txt(await wait).includes('Task dialog'), 'wait_for_selection receives selection');

r = await a.tool('snapshot', { json: true, icons: true });
const snapDir = path.join(proj, '.figma', 'design');
ok(a.txt(r).includes('2 screens: 2 new') && a.txt(r).includes('.gitignore'), `initial snapshot: ${a.txt(r).split('\n')[1]}`);
const exists = rel => fs.existsSync(path.join(snapDir, rel));
const dialogDir = 'screens/app/task-dialog-10-1';
const expected = ['INDEX.md', 'tokens.md', 'components.md', 'flows.md', 'manifest.json', `${dialogDir}/screen.png`, `${dialogDir}/tree.txt`, `${dialogDir}/css.txt`, `${dialogDir}/node.json`, 'screens/app/onboarding/_overview.png', 'icons/close.svg'];
const missing = expected.filter(f => !exists(f));
if (missing.length) console.log('missing:', missing);
ok(missing.length === 0, 'snapshot: expected files');
const index = fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8');
ok(index.includes('Cover (skipped by name)') && index.includes('Discarded prototypes (skipped by name)') && index.includes('Wireframes (skipped by name)') && index.includes('Benchmark (skipped by name)') && index.includes('Referências visuais (skipped by name)') && !index.includes('Hidden'), 'snapshot ignores cover, discarded, wireframes, benchmark, references and hidden frame');
ok(!index.includes('Button / primary') && !index.includes('Badge'), 'default snapshot INDEX.md excludes loose COMPONENT and INSTANCE');
const flowsMd = fs.readFileSync(path.join(snapDir, 'flows.md'), 'utf8');
ok(flowsMd.includes('[Task dialog] "Cancel" (click) → [Task list]'), 'flows.md with resolved destination');
ok(flowsMd.includes('## Component states') && /"Dialog footer" \(hover\) ×2 · 1 screen/.test(flowsMd) && !flowsMd.split('## Component states')[0].includes('hover'), 'flows.md separates navigation from states and groups repeats');
const tokMd = fs.readFileSync(path.join(snapDir, 'tokens.md'), 'utf8');
ok(tokMd.includes('style paint **Brand/Primary**') && tokMd.includes('library') && tokMd.includes('var color **Border/default** (Colors): Light → Neutral/500') && /Colors: #FFFFFF bg ×1/.test(tokMd), 'tokens.md with used (library) and observed');
ok(tokMd.includes('JetBrains-Mono Regular 14 ×1') && tokMd.includes('Inter Semi Bold 12 lh130% ×1'), 'tokens.md counts fonts with auto line-height and hyphenated family');
const taskTree = fs.readFileSync(path.join(snapDir, 'screens/app/onboarding/task-list-20-2/tree.txt'), 'utf8');
const taskCss = fs.readFileSync(path.join(snapDir, 'screens/app/onboarding/task-list-20-2/css.txt'), 'utf8');
ok(taskTree.includes('ENDMARKER.') && taskCss.includes('ENDMARKER.'), 'long text is not clipped at 80 chars in tree.txt and css.txt');
const manifest1 = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
ok(
  !index.includes('\\')
  && Object.values(manifest1.screens).every(s => !s.dir.includes('\\') && s.scale === 2 && s.cssDepth === 4 && s.observed)
  && Object.values(manifest1.sections).every(s => !s.dir.includes('\\')),
  'manifest and INDEX.md use POSIX / paths and store scale, cssDepth and observed',
);
ok(fs.readFileSync(path.join(snapDir, 'components.md'), 'utf8').includes('**Button**'), 'components.md grouped');
ok(fs.readFileSync(path.join(proj, '.gitignore'), 'utf8').includes('.figma/'), '.gitignore updated');
console.log('---- INDEX.md ----\n' + index + '------------------');

r = await a.tool('snapshot');
ok(a.txt(r).includes('2 unchanged'), 'repeated snapshot skips unchanged screens');
plugin.send('change-text'); await sleep(300);
r = await a.tool('snapshot');
ok(a.txt(r).includes('1 updated') && a.txt(r).includes('1 unchanged'), 'snapshot updates only the changed screen');
ok(fs.readFileSync(path.join(snapDir, dialogDir, 'tree.txt'), 'utf8').includes('Cancel now'), 'tree.txt updated');
ok(!exists(`${dialogDir}/node.json`) && exists('screens/app/onboarding/task-list-20-2/node.json'), 'without json: removes node.json of updated screen and keeps others');
ok(!exists('icons') && /close\*\* \(icon; id C:2\)/.test(fs.readFileSync(path.join(snapDir, 'components.md'), 'utf8')), 'without icons: removes icons/ and lists icon id');

const mBackslash = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
for (const s of Object.values(mBackslash.screens)) s.dir = s.dir.replace(/\//g, '\\');
for (const s of Object.values(mBackslash.sections)) s.dir = s.dir.replace(/\//g, '\\');
fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(mBackslash, null, 1));
r = await a.tool('snapshot');
const mNormalized = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
ok(a.txt(r).includes('2 unchanged') && Object.values(mNormalized.screens).every(s => !s.dir.includes('\\')), 'old backslash manifest accepted without rebuild and normalized to /');

r = await a.tool('snapshot', { pages: ['Cover'] });
const indexPages = fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8');
ok(
  a.txt(r).includes('3 screens: 1 new, 0 updated, 2 unchanged, 0 removed')
  && exists('screens/app/task-dialog-10-1/screen.png')
  && exists('screens/app/onboarding/task-list-20-2/screen.png')
  && exists('screens/cover/cover-40-1/screen.png')
  && indexPages.includes('## Page "App"')
  && indexPages.includes('Cover'),
  'pages filter keeps other pages untouched in manifest and INDEX.md',
);

r = await a.tool('snapshot');
ok(a.txt(r).includes('2 screens: 0 new, 0 updated, 2 unchanged, 1 removed') && !exists('screens/cover/cover-40-1'), 'default snapshot still removes screens on regex-skipped page');

const b = mcp('B');
await b.req('initialize', {});
r = await b.tool('status');
ok(b.txt(r).includes('role: follower') && b.txt(r).includes('"design"'), 'second session becomes follower and sees file');
r = await b.tool('export_png', { nodeId: '10:1', preview: false });
ok(b.txt(r).includes('file:'), 'follower exports via leader');
const runNode = (script, args, extraEnv = {}) => new Promise(res => {
  const c = spawn('node', [path.join(root, script), ...args], { env: { ...env, ...extraEnv }, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});

const pluginOut = path.join(tmp, 'built-plugin');
const built = await runNode('scripts/build-plugin.mjs', [pluginOut], { FIG_BRIDGE_PORT: '4567' });
const builtManifestRaw = fs.existsSync(path.join(pluginOut, 'manifest.json')) ? fs.readFileSync(path.join(pluginOut, 'manifest.json'), 'utf8') : '';
const builtUi = fs.existsSync(path.join(pluginOut, 'ui.html')) ? fs.readFileSync(path.join(pluginOut, 'ui.html'), 'utf8') : '';
let builtManifest = null;
try { builtManifest = JSON.parse(builtManifestRaw); } catch {}
ok(
  built.code === 0
  && Boolean(builtManifest?.networkAccess?.devAllowedDomains?.includes('http://localhost:4567'))
  && builtUi.includes('localhost:4567')
  && builtUi.includes(secret)
  && !builtManifestRaw.includes('__PORT__')
  && !builtManifestRaw.includes(secret)
  && !builtUi.includes('__PORT__')
  && !builtUi.includes('__SECRET__')
  && fs.existsSync(path.join(pluginOut, 'code.js'))
  && !fs.existsSync(path.join(pluginOut, 'manifest.template.json')),
  'build-plugin injects port and secret into ui.html and omits template'
);

const emptyPluginOut = path.join(tmp, 'built-plugin-empty');
const builtNoSecret = await runNode('scripts/build-plugin.mjs', [emptyPluginOut], { FIG_BRIDGE_HOME: path.join(tmp, 'empty-home'), FIG_BRIDGE_SECRET: '' });
ok(
  builtNoSecret.code !== 0 && builtNoSecret.err.includes('FIG_BRIDGE_SECRET is not set; run the installer'),
  'build-plugin fails when FIG_BRIDGE_SECRET is empty'
);

const hostFallback = await new Promise(res => {
  const c = spawn('node', ['--input-type=module', '-e', `import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)}; console.log(config.host);`], { env: { ...env, FIG_BRIDGE_HOST: '0.0.0.0' }, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
ok(hostFallback.code === 0 && hostFallback.out.trim() === '127.0.0.1' && hostFallback.err.includes('0.0.0.0'), 'non-loopback FIG_BRIDGE_HOST warns and falls back to 127.0.0.1');

const typesCfg = await new Promise(res => {
  const c = spawn('node', ['--input-type=module', '-e', `import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)}; console.log(JSON.stringify(config.screenTypes));`], { env: { ...env, FIG_BRIDGE_SCREEN_TYPES: ' frame , , component , custom_type ' }, cwd: proj });
  let out = '';
  c.stdout.on('data', d => out += d);
  c.on('close', code => res({ code, out }));
});
ok(typesCfg.code === 0 && typesCfg.out.trim() === '["FRAME","COMPONENT","CUSTOM_TYPE"]', 'FIG_BRIDGE_SCREEN_TYPES parses upper-case, trims, drops empty and keeps unknown');

const pickErr = await new Promise(res => {
  const c = spawn('node', ['--input-type=module', '-e', `import { Hub } from ${JSON.stringify(new URL('../server/hub.mjs', import.meta.url).href)}; try { await new Hub().pickClient(); } catch (e) { console.log(e.message); }`], { env, cwd: proj });
  let out = '';
  c.stdout.on('data', d => out += d);
  c.on('close', code => res({ code, out }));
});
ok(pickErr.code === 0 && pickErr.out.trim() === noFileExpected, 'pickClient error uses exact disconnected-plugin sentence');

const portNoSecret = await freePort();
const noSecretMcp = mcp('NOSEC', { FIG_BRIDGE_HOME: path.join(tmp, 'no-secret-home'), FIG_BRIDGE_PORT: String(portNoSecret), FIG_BRIDGE_SECRET: '' });
await noSecretMcp.req('initialize', {});
r = await noSecretMcp.tool('status');
ok(
  noSecretMcp.txt(r).includes('role: error')
  && noSecretMcp.txt(r).includes('FIG_BRIDGE_SECRET is not set. Run the installer again (it generates one) and re-open the plugin.'),
  'server with empty FIG_BRIDGE_SECRET reports error in status'
);
noSecretMcp.p.kill();

const cliScaleLimit = await runNode('server/cli.mjs', ['snapshot', '--scale', '1', '--limit', '1']);
const mAfterLimit = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
const limitScales = Object.values(mAfterLimit.screens).map(s => s.scale).sort();
ok(
  cliScaleLimit.code === 0
  && cliScaleLimit.out.includes('1 updated')
  && cliScaleLimit.out.includes('1 pending')
  && Object.keys(mAfterLimit.screens).length === 2
  && JSON.stringify(limitScales) === '[1,2]',
  'scale change with limit: 1 rebuilds 1 screen and keeps unvisited screen in manifest',
);
const cliScaleFinish = await runNode('server/cli.mjs', ['snapshot', '--scale', '1']);
ok(cliScaleFinish.code === 0 && cliScaleFinish.out.includes('1 updated') && cliScaleFinish.out.includes('1 unchanged'), 'subsequent --scale 1 updates remaining screen');
const cliScaleSkip = await runNode('server/cli.mjs', ['snapshot', '--scale', '1']);
ok(cliScaleSkip.code === 0 && cliScaleSkip.out.includes('2 unchanged'), 'repeated --scale 1 skips unchanged screens');

const cli = await runNode('server/cli.mjs', ['snapshot', '--force']);
ok(cli.code === 0 && cli.out.includes('2 screens: 2 new'), `CLI as follower: ${cli.out.split('\n')[1] || cli.out}`);

const cliSkip = await runNode('server/cli.mjs', ['snapshot', '--force', '--limit', '1'], { FIG_BRIDGE_SKIP_PAGES: 'wireframe' });
const index2 = fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8');
ok(
  cliSkip.code === 0
  && cliSkip.out.includes('pending')
  && index2.includes('Wireframes (skipped by name)')
  && !index2.includes('Cover (skipped by name)'),
  `CLI skip & limit: ${cliSkip.out.split('\n')[1] || cliSkip.out}`
);

const cliBadSkip = await runNode('server/cli.mjs', ['snapshot', '--skip', '[']);
ok(cliBadSkip.code !== 0 && cliBadSkip.err.includes('invalid page skip pattern'), 'snapshot validates skip regex before calling plugin');

const cliTypes = await runNode('server/cli.mjs', ['snapshot', '--types', 'FRAME,GROUP,COMPONENT,INSTANCE', '--force']);
const indexTypes = fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8');
ok(
  cliTypes.code === 0
  && cliTypes.out.includes('6 screens: 6 new')
  && indexTypes.includes('Button / primary')
  && indexTypes.includes('Badge')
  && indexTypes.includes('Settings screen')
  && indexTypes.includes('Checkbox row')
  && exists('screens/app/button-primary-50-1/screen.png')
  && exists('screens/app/badge-50-2/screen.png')
  && exists('screens/app/settings-screen-50-3/screen.png')
  && exists('screens/app/checkbox-row-50-4/screen.png'),
  `CLI --types includes component and instance: ${cliTypes.out.split('\n')[1] || cliTypes.out}`,
);

const cliDefaultAfter = await runNode('server/cli.mjs', ['snapshot']);
const indexAfter = fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8');
ok(
  cliDefaultAfter.code === 0
  && cliDefaultAfter.out.includes('2 screens: 0 new, 0 updated, 2 unchanged, 4 removed')
  && !indexAfter.includes('Button / primary')
  && !indexAfter.includes('Badge')
  && !indexAfter.includes('Settings screen')
  && !indexAfter.includes('Checkbox row')
  && !exists('screens/app/button-primary-50-1')
  && !exists('screens/app/badge-50-2')
  && !exists('screens/app/settings-screen-50-3')
  && !exists('screens/app/checkbox-row-50-4'),
  `default snapshot removes previously included non-screen nodes: ${cliDefaultAfter.out.split('\n')[1] || cliDefaultAfter.out}`,
);

r = await a.tool('snapshot', { types: ['frame', 'group', 'component'] });
ok(
  a.txt(r).includes('3 screens: 1 new, 0 updated, 2 unchanged, 0 removed')
  && fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8').includes('Button / primary')
  && !fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8').includes('Badge'),
  'MCP snapshot types param filters screens',
);

const cliTypesOverride = await runNode('server/cli.mjs', ['snapshot', '--types', 'FRAME,GROUP'], { FIG_BRIDGE_SCREEN_TYPES: 'FRAME,GROUP,COMPONENT' });
ok(
  cliTypesOverride.code === 0 && cliTypesOverride.out.includes('2 screens: 0 new, 0 updated, 2 unchanged, 1 removed'),
  'CLI --types overrides FIG_BRIDGE_SCREEN_TYPES and removes excluded screen',
);

const cliCompScreen = await runNode('server/cli.mjs', ['snapshot', '--force'], { FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE: '320' });
const indexCompScreen = fs.readFileSync(path.join(snapDir, 'INDEX.md'), 'utf8');
ok(
  cliCompScreen.code === 0
  && cliCompScreen.out.includes('3 screens: 3 new')
  && indexCompScreen.includes('Settings screen')
  && !indexCompScreen.includes('Checkbox row')
  && !indexCompScreen.includes('Badge')
  && !indexCompScreen.includes('Button / primary'),
  `FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE=320 includes large instance only: ${cliCompScreen.out.split('\n')[1] || cliCompScreen.out}`,
);
const cliCompRestore = await runNode('server/cli.mjs', ['snapshot']);
ok(
  cliCompRestore.code === 0 && cliCompRestore.out.includes('2 screens: 0 new, 0 updated, 2 unchanged, 1 removed'),
  'restores 2 screens when FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE=0',
);

const rpcFallback = await httpReq(port, 'POST', '/rpc', { 'X-Fig-Bridge-Secret': secret }, JSON.stringify({ cmd: 'snapshot_list', args: {} }));
const rpcFallbackJson = JSON.parse(rpcFallback.body);
const appPage = rpcFallbackJson.data?.find(p => p.name === 'App');
ok(
  rpcFallback.status === 200
  && rpcFallbackJson.ok
  && appPage?.screens?.length === 3
  && appPage.screens.find(s => s.id === '20:2')?.sectionId === '20:1'
  && appPage.screens.some(s => s.id === '50:3')
  && !appPage.screens.some(s => s.id === '50:1' || s.id === '50:2' || s.id === '50:4'),
  'plugin snapshot_list falls back to FRAME, GROUP, and large COMPONENT/INSTANCE (>= 320 px) when args omitted',
);

const rpcMinZero = await httpReq(port, 'POST', '/rpc', { 'X-Fig-Bridge-Secret': secret }, JSON.stringify({ cmd: 'snapshot_list', args: { componentScreenMinSize: 0 } }));
const rpcMinZeroJson = JSON.parse(rpcMinZero.body);
ok(
  rpcMinZero.status === 200 && rpcMinZeroJson.ok && rpcMinZeroJson.data?.find(p => p.name === 'App')?.screens?.length === 2,
  'plugin snapshot_list disables component screen rule when componentScreenMinSize=0',
);

const emptyFallback = await new Promise(res => {
  const c = spawn(
    'node',
    ['--input-type=module', '-e', `const { config } = await import(${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)}); console.log(JSON.stringify({ out: config.out, scale: config.snapshotScale, skip: config.skipPages, types: config.screenTypes }))`],
    {
      env: {
        ...env,
        FIG_BRIDGE_HOME: path.join(tmp, 'empty-env-home'),
        FIG_BRIDGE_OUT: '',
        FIG_BRIDGE_SNAPSHOT_SCALE: '',
        FIG_BRIDGE_SKIP_PAGES: '  ',
        FIG_BRIDGE_SCREEN_TYPES: '',
      },
      cwd: proj,
    },
  );
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
let emptyParsed = null;
try { emptyParsed = JSON.parse(emptyFallback.out); } catch {}
ok(
  emptyFallback.code === 0
  && Boolean(emptyParsed?.out?.endsWith('figma-exports'))
  && emptyParsed?.scale === 2
  && emptyParsed?.skip === 'capa|cover|thumbnail|descartad|discard|archiv|deprecat|lixeira|trash|rascunho|draft|wireframe|bench|refer[eê]nc|inspira|moodboard'
  && JSON.stringify(emptyParsed?.types) === '["FRAME","GROUP"]'
  && !emptyFallback.err.includes('invalid'),
  'empty or whitespace env values fall back to defaults without invalid warning',
);

const emptyEnvFile = path.join(tmp, 'empty-values.env');
fs.writeFileSync(emptyEnvFile, 'FIG_BRIDGE_OUT=\nFIG_BRIDGE_SNAPSHOT_SCALE="  "\nFIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE=\nFIG_BRIDGE_SKIP_PAGES=^$\n');
const envWithoutMin = { ...env, FIG_BRIDGE_ENV: emptyEnvFile };
delete envWithoutMin.FIG_BRIDGE_OUT;
delete envWithoutMin.FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE;
const fileFallback = await new Promise(res => {
  const c = spawn(
    'node',
    ['--input-type=module', '-e', `const { config } = await import(${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)}); console.log(JSON.stringify({ out: config.out, scale: config.snapshotScale, minSize: config.componentScreenMinSize, skip: config.skipPages }))`],
    { env: envWithoutMin, cwd: proj },
  );
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
let fileParsed = null;
try { fileParsed = JSON.parse(fileFallback.out); } catch {}
ok(
  fileFallback.code === 0
  && Boolean(fileParsed?.out?.endsWith('figma-exports'))
  && fileParsed?.scale === 2
  && fileParsed?.minSize === 320
  && fileParsed?.skip === '^$'
  && !fileFallback.err.includes('invalid'),
  'empty values in .env fall back to defaults while ^$ overrides skipPages',
);

const configSrc = fs.readFileSync(path.join(root, 'server/config.mjs'), 'utf8');
const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
const configKeys = [...configSrc.matchAll(/(?:get|num)\('([A-Z_]+)'/g)].map(m => m[1]);
const missingEnvKeys = configKeys.filter(k => !new RegExp(`^#?\\s*${k}=`, 'm').test(envExample));
ok(
  configKeys.length > 0
  && missingEnvKeys.length === 0
  && !/^\s*(?:export\s+)?FIG_BRIDGE_SECRET=.*[^\s"']/m.test(envExample)
  && /^FIGMA_TOKEN=$/m.test(envExample),
  `.env.example covers all config keys (${configKeys.length}) and preserves installer patterns`,
);

const urlTests = await new Promise(res => {
  const script = `
    import { parseFigmaUrl } from ${JSON.stringify(new URL('../server/figma-app.mjs', import.meta.url).href)};
    const out = {
      design: parseFigmaUrl('https://www.figma.com/design/ABC123def/My-App?node-id=10-20&t=xyz'),
      file: parseFigmaUrl('https://www.figma.com/file/XYZ789/Legacy?node-id=1-2'),
      proto: parseFigmaUrl('https://www.figma.com/proto/P999/Flow?node-id=3-4&scaling=min-zoom'),
      errors: [],
    };
    for (const bad of [
      'https://www.figma.com/board/B123/Jam',
      'https://www.figma.com/slides/S123/Deck',
      'https://example.com/design/ABC123/NotFigma',
      'not-a-url',
    ]) {
      try { parseFigmaUrl(bad); out.errors.push(null); } catch (e) { out.errors.push(e.message); }
    }
    console.log(JSON.stringify(out));
  `;
  const c = spawn('node', ['--input-type=module', '-e', script], { env, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
let parsedUrls = null;
try { parsedUrls = JSON.parse(urlTests.out); } catch {}
ok(
  urlTests.code === 0
  && parsedUrls?.design?.url === 'https://www.figma.com/design/ABC123def/My-App?node-id=10-20&t=xyz'
  && parsedUrls?.design?.key === 'ABC123def'
  && parsedUrls?.design?.converted === false
  && parsedUrls?.file?.url === 'https://www.figma.com/file/XYZ789/Legacy?node-id=1-2'
  && parsedUrls?.file?.key === 'XYZ789'
  && parsedUrls?.file?.converted === false
  && parsedUrls?.proto?.url === 'https://www.figma.com/design/P999/Flow?node-id=3-4&scaling=min-zoom'
  && parsedUrls?.proto?.key === 'P999'
  && parsedUrls?.proto?.converted === true
  && parsedUrls?.errors?.length === 4
  && parsedUrls.errors.every(e => typeof e === 'string' && e.length > 0),
  'parseFigmaUrl keeps design/file, converts proto preserving query/node-id, and rejects board/slides/non-figma',
);

const cliOpenBadUrl = await runNode('server/cli.mjs', ['open', 'https://www.figma.com/board/B123/Jam']);
ok(cliOpenBadUrl.code !== 0 && cliOpenBadUrl.err.includes('/board/'), 'CLI open rejects unsupported board URL');

const cliOpenNonFigma = await runNode('server/cli.mjs', ['open', 'https://example.com/design/ABC123/X']);
ok(cliOpenNonFigma.code !== 0 && cliOpenNonFigma.err.includes('figma.com'), 'CLI open rejects non-Figma URL');

if (process.platform !== 'linux') {
  const cliOpenUnsupported = await runNode('server/cli.mjs', ['open', 'https://www.figma.com/design/ABC123/Test']);
  ok(
    cliOpenUnsupported.code !== 0 && cliOpenUnsupported.err.includes('open is only supported on Linux with figma-linux-next'),
    `CLI open prints unsupported-platform message on ${process.platform}`,
  );
}

const plugin2 = fork(path.join(root, 'test/mock-figma.mjs'), { env: { ...env, FILE_NAME: 'other file' }, silent: true });
await sleep(800);
r = await a.tool('get_selection');
ok(a.txt(r).includes('there are 2 files connected'), 'asks for "file" when two files are connected');
r = await a.tool('get_selection', { file: 'design' });
ok(a.txt(r).includes('Task dialog'), 'selects file by name');

a.p.kill(); await sleep(500);
r = await b.tool('status');
await sleep(4000);
r = await b.tool('status');
ok(b.txt(r).includes('role: leader'), 'follower takes over when leader drops');

plugin.kill(); plugin2.kill(); b.p.kill();

const port2 = await freePort();
const cliHome = path.join(tmp, 'cli-leader-home');
const cliProj = path.join(tmp, 'cli-leader-proj');
fs.mkdirSync(path.join(cliProj, '.git'), { recursive: true });
const cliEnv = { ...process.env, FIG_BRIDGE_HOME: cliHome, FIG_BRIDGE_OUT: path.join(cliHome, 'out'), FIG_BRIDGE_PORT: String(port2), FIG_BRIDGE_SECRET: secret, FIG_BRIDGE_COMPONENT_SCREEN_MIN_SIZE: '0' };
const plugin3 = fork(path.join(root, 'test/mock-figma.mjs'), { env: cliEnv, silent: true });
const cliLeader = await new Promise(resolve => {
  const c = spawn('node', [path.join(root, 'server/cli.mjs'), 'snapshot'], { env: cliEnv, cwd: cliProj });
  let out = '', err = '', timedOut = false;
  const timer = setTimeout(() => { timedOut = true; c.kill(); }, 30_000);
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => { clearTimeout(timer); resolve({ code, out, err, timedOut }); });
});
plugin3.kill();
ok(!cliLeader.timedOut && cliLeader.code === 0 && cliLeader.out.includes('2 screens: 2 new'), `CLI as leader: ${cliLeader.timedOut ? 'timed out' : cliLeader.out.split('\n')[1] || cliLeader.out}`);

const unitCheck = await new Promise(res => {
  const unitScript = `
    import fs from 'node:fs';
    import path from 'node:path';
    import assert from 'node:assert/strict';
    import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)};
    import { safeName, save } from ${JSON.stringify(new URL('../server/files.mjs', import.meta.url).href)};
    import { treeText, cssText } from ${JSON.stringify(new URL('../server/format.mjs', import.meta.url).href)};
    import { NO_FILE_MSG } from ${JSON.stringify(new URL('../server/hub.mjs', import.meta.url).href)};
    import { restNodesFile } from ${JSON.stringify(new URL('../server/tools.mjs', import.meta.url).href)};
    import { snapshot, snapshotSummary } from ${JSON.stringify(new URL('../server/snapshot.mjs', import.meta.url).href)};

    assert.equal(config.snapshotCssDepth, 4);
    assert.equal(safeName('..'), '_');
    assert.equal(safeName('.'), '_');
    assert.equal(safeName('...'), '_');
    assert.throws(() => save('../escape.png', 'x'), /outside output directory/);
    const longNodesPath = restNodesFile(Array.from({ length: 40 }, (_, i) => i + ':1'));
    assert.ok(longNodesPath.startsWith('rest/') && longNodesPath.endsWith('-nodes.json') && path.posix.basename(longNodesPath).length <= 100);

    const longName = 'N'.repeat(120);
    const longText = 'T'.repeat(250);
    const overText = 'X'.repeat(2100);
    const tShort = treeText({ id: '1:1', type: 'TEXT', name: longName, text: longText });
    assert.ok(!tShort.includes(longName) && tShort.includes('N'.repeat(79) + '…') && tShort.includes(longText));
    const cShort = cssText([{ id: '1:1', type: 'TEXT', name: longName, text: longText, depth: 0, css: { color: '#000' } }]);
    assert.ok(!cShort.includes(longName) && cShort.includes('N'.repeat(79) + '…') && cShort.includes(longText));
    assert.ok(treeText({ id: '1:2', type: 'TEXT', name: 'A', text: overText }).includes('X'.repeat(1999) + '…'));

    const work = path.join(${JSON.stringify(tmp)}, 'unit-snap');
    fs.mkdirSync(work, { recursive: true });
    const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64').toString('base64');
    const png2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAQAAABFaP0RAAAADklEQVR42mNkYGJgYAAKAAQEAQAAAw==', 'base64').toString('base64');

    let hashMode = 'v1';
    let removedThird = false;
    let disconnectOnSecond = false;
    let failTokens = false;
    const overviewCalls = [];
    const screenCalls = [];
    const stubHub = {
      async call(cmd, args) {
        if (cmd === 'info') return { value: { file: 'UnitApp' }, client: { fileKey: 'K1' } };
        if (cmd === 'snapshot_list') {
          const screens = [
            { id: 's1', name: 'Same | Name\\nOne', type: 'FRAME', w: 100, h: 100, section: 'Onboarding', sectionId: 'sec1', hash: 'h1-' + hashMode },
            { id: 's2', name: 'Same | Name\\nOne', type: 'FRAME', w: 100, h: 100, section: 'Onboarding', sectionId: 'sec2', hash: 'h2-' + hashMode },
          ];
          if (!removedThird) screens.push({ id: 's3', name: 'Extra', type: 'FRAME', w: 100, h: 100, section: 'Onboarding', sectionId: 'sec2', hash: 'h3-' + hashMode });
          return { value: [{ id: 'p1', name: 'App', sections: [{ id: 'sec1', name: 'Onboarding', w: 200, h: 200 }, { id: 'sec2', name: 'Onboarding', w: 200, h: 200 }], screens }] };
        }
        if (cmd === 'snapshot_screen') {
          screenCalls.push(args.nodeId);
          if (disconnectOnSecond && screenCalls.length === 2) throw new Error('the fig-bridge plugin in "UnitApp" closed');
          return {
            value: {
              w: 1, h: 1, png: png1, hash: (args.nodeId === 's1' ? 'h1-' : args.nodeId === 's2' ? 'h2-' : 'h3-') + hashMode,
              tree: { id: args.nodeId, name: 'Root', type: 'FRAME', children: [{ id: args.nodeId + 't', name: 'T', type: 'TEXT', text: 'Hi', font: 'Inter Regular 14', color: '#112233' }] },
              css: [], styles: ['st1'], vars: [],
              flows: [{ fromId: 'f1', from: 'Btn', trigger: 'ON_HOVER', destId: null, navigation: 'CHANGE_TO' }],
              instances: [{ id: 'c1', name: 'Primary', set: 'Btn', w: 40, h: 20, count: 1, icon: false }],
              json: args.json ? { document: { id: args.nodeId } } : undefined,
            },
          };
        }
        if (cmd === 'export_section_overview') {
          overviewCalls.push(args.nodeId);
          return { value: args.nodeId === 'sec1' ? png1 : png2 };
        }
        if (cmd === 'get_tokens') {
          if (failTokens) throw new Error('tokens failed');
          return { value: { collections: [{ name: 'Brand', modes: ['Light'], vars: [{ name: 'bg', type: 'color', values: { Light: '#FFFFFF' } }] }], styles: { color: [], text: [], effect: [] } } };
        }
        if (cmd === 'resolve_tokens') {
          if (failTokens) throw new Error('resolve failed');
          return { value: { styles: [{ id: 'st1', name: 'Accent', type: 'paint', value: '#112233', remote: false }], vars: [] } };
        }
        throw new Error('unexpected cmd ' + cmd);
      },
    };

    const r1 = await snapshot(stubHub, { root: work });
    assert.equal(r1.created, 3);
    const baseDir = path.join(work, '.figma', 'unitapp');
    const m1 = JSON.parse(fs.readFileSync(path.join(baseDir, 'manifest.json'), 'utf8'));
    assert.notEqual(m1.sections.sec1.dir, m1.sections.sec2.dir);
    assert.ok(m1.sections.sec1.dir.includes('onboarding-sec1') && m1.sections.sec2.dir.includes('onboarding-sec2'));
    assert.ok(fs.existsSync(path.join(baseDir, m1.sections.sec1.dir, '_overview.png')));
    assert.ok(fs.existsSync(path.join(baseDir, m1.sections.sec2.dir, '_overview.png')));
    const idx1 = fs.readFileSync(path.join(baseDir, 'INDEX.md'), 'utf8');
    assert.ok(idx1.includes('Same \\\\| Name One') && idx1.includes('onboarding-sec1/_overview.png') && idx1.includes('onboarding-sec2/_overview.png'));
    assert.notEqual(
      Buffer.compare(
        fs.readFileSync(path.join(baseDir, m1.sections.sec1.dir, '_overview.png')),
        fs.readFileSync(path.join(baseDir, m1.sections.sec2.dir, '_overview.png')),
      ),
      0,
    );
    assert.ok(fs.readFileSync(path.join(baseDir, 'components.md'), 'utf8').includes('3 screen(s)'));
    assert.ok(fs.readFileSync(path.join(baseDir, 'flows.md'), 'utf8').includes('3 screen(s)'));

    overviewCalls.length = 0;
    removedThird = true;
    const outsideKeep = path.join(work, 'outside-keep');
    fs.mkdirSync(outsideKeep, { recursive: true });
    fs.writeFileSync(path.join(outsideKeep, 'keep.txt'), 'safe');
    m1.screens.s3.dir = '../../outside-keep';
    fs.writeFileSync(path.join(baseDir, 'manifest.json'), JSON.stringify(m1, null, 1));
    const r2 = await snapshot(stubHub, { root: work });
    assert.equal(r2.removed, 1);
    assert.deepEqual(overviewCalls, ['sec2']);
    assert.ok(fs.existsSync(path.join(outsideKeep, 'keep.txt')));

    const savedTokJson = fs.readFileSync(path.join(baseDir, 'tokens.json'), 'utf8');
    const savedTokMd = fs.readFileSync(path.join(baseDir, 'tokens.md'), 'utf8');
    failTokens = true;
    hashMode = 'v2';
    const r2b = await snapshot(stubHub, { root: work });
    assert.equal(r2b.updated, 2);
    assert.equal(fs.readFileSync(path.join(baseDir, 'tokens.json'), 'utf8'), savedTokJson);
    assert.equal(fs.readFileSync(path.join(baseDir, 'tokens.md'), 'utf8'), savedTokMd);
    failTokens = false;

    screenCalls.length = 0;
    hashMode = 'v3';
    disconnectOnSecond = true;
    const r3 = await snapshot(stubHub, { root: work });
    assert.deepEqual(screenCalls, ['s1', 's2']);
    assert.equal(r3.updated, 1);
    assert.equal(r3.pending, 1);
    assert.ok(r3.aborted && r3.aborted.includes('closed'));
    const sum3 = snapshotSummary(r3);
    assert.equal(sum3.match(/closed/g)?.length, 1);
    const idx3 = fs.readFileSync(path.join(baseDir, 'INDEX.md'), 'utf8');
    assert.equal(idx3.match(/closed/g)?.length, 1);
    const m3 = JSON.parse(fs.readFileSync(path.join(baseDir, 'manifest.json'), 'utf8'));
    assert.ok(m3.screens.s1 && m3.screens.s2);
    assert.equal(fs.readFileSync(path.join(baseDir, 'tokens.json'), 'utf8'), savedTokJson);
    assert.equal(fs.readFileSync(path.join(baseDir, 'tokens.md'), 'utf8'), savedTokMd);

    disconnectOnSecond = false;
    const stubNoFile = {
      async call(cmd, args) {
        if (cmd === 'snapshot_screen' && args.nodeId === 's2') throw new Error(NO_FILE_MSG);
        return stubHub.call(cmd, args);
      },
    };
    hashMode = 'v4';
    const r4 = await snapshot(stubNoFile, { root: work });
    assert.equal(r4.pending, 1);
    assert.equal(snapshotSummary(r4).match(/no Figma file connected/g)?.length, 1);
    assert.equal(fs.readFileSync(path.join(baseDir, 'INDEX.md'), 'utf8').match(/no Figma file connected/g)?.length, 1);

    const r5 = await snapshot(stubHub, { root: work, cssDepth: 2, json: true });
    assert.equal(r5.updated, 2);
    const m5 = JSON.parse(fs.readFileSync(path.join(baseDir, 'manifest.json'), 'utf8'));
    assert.equal(m5.screens.s1.cssDepth, 2);
    assert.ok(fs.existsSync(path.join(baseDir, m5.screens.s1.dir, 'node.json')));

    const stubDeletedPage = {
      async call(cmd, args) {
        if (cmd === 'snapshot_list') {
          return {
            value: [
              { id: 'p1', name: 'App', skipped: 'not in filter', sections: [], screens: [] },
              { id: 'p2', name: 'Extra', sections: [], screens: [{ id: 's9', name: 'P2Screen', type: 'FRAME', w: 100, h: 100, hash: 'h9' }] },
            ],
          };
        }
        return stubHub.call(cmd, args);
      },
    };
    const r6 = await snapshot(stubDeletedPage, { root: work, pages: ['Extra'], cssDepth: 2 });
    assert.equal(r6.created, 1);
    assert.equal(r6.unchanged, 2);
    assert.equal(r6.removed, 0);
    const r7 = await snapshot(stubHub, { root: work, pages: ['App'], cssDepth: 2 });
    assert.equal(r7.removed, 1);
    assert.equal(r7.unchanged, 2);
    assert.ok(!fs.existsSync(path.join(baseDir, 'screens/extra/p2screen-s9')));

    const stubBoom = {
      async call(cmd, args) {
        if (cmd === 'snapshot_screen' && args.nodeId === 's2') throw new Error('unexpected boom');
        return stubHub.call(cmd, args);
      },
    };
    hashMode = 'v5';
    const r8 = await snapshot(stubBoom, { root: work, cssDepth: 2 });
    assert.equal(r8.errors, 1);
    const m8 = JSON.parse(fs.readFileSync(path.join(baseDir, 'manifest.json'), 'utf8'));
    assert.ok(m8.screens.s1 && m8.screens.s2);
    assert.equal(fs.readdirSync(baseDir).filter(f => f.endsWith('.tmp')).length, 0);
    console.log('UNIT_OK');
  `;
  const c = spawn('node', ['--input-type=module', '-e', unitScript], { env, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const unitOk = unitCheck.code === 0 && unitCheck.out.includes('UNIT_OK');
ok(unitOk, `snapshot unit & edge-case checks (cssDepth 4, path safety, dup sections, escaping, abort)${unitOk ? '' : `: ${unitCheck.err || unitCheck.out}`}`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} failure(s)` : '\nall tests passed');
process.exit(failures ? 1 : 0);
