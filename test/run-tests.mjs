import { spawn, fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

plugin.send({ type: 'set-text', id: 'I10:2;1:1', text: 'Cancel edited' }); await sleep(450);
r = await a.tool('get_tree', { nodeId: '10:1' });
ok(a.txt(r).includes('"Cancel edited"') && !a.txt(r).startsWith('(same as the previous call'), 'text edit is visible immediately without full:true (no stale cache)');

plugin.send({ type: 'set-text', id: 'I10:2;1:1', text: 'Cancel', silent: true }); await sleep(50);
r = await a.tool('get_tree', { nodeId: '10:1' });
ok(a.txt(r).startsWith('(same as the previous call'), 'silent change still hits hub cache without full:true');
r = await a.tool('get_tree', { nodeId: '10:1', full: true });
ok(a.txt(r).includes('"Cancel"') && !a.txt(r).includes('"Cancel edited"'), 'full:true bypasses hub cache and resends fresh data');

r = await a.tool('list_frames', { page: 'Cover' });
ok(a.txt(r).includes('Cover'), 'list_frames caches Cover page');
plugin.send({ type: 'rename', id: '40:1', name: 'Cover renamed', pageId: '0:2' }); await sleep(450);
r = await a.tool('list_frames', { page: 'Cover' });
ok(a.txt(r).includes('Cover renamed'), 'documentchange invalidates cache after edit on unvisited page');
plugin.send({ type: 'rename', id: '40:1', name: 'Cover', pageId: '0:2' }); await sleep(450);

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

r = await a.tool('export_batch', { nodeIds: [] });
ok(r.isError && a.txt(r).includes('non-empty nodeIds'), 'export_batch rejects empty nodeIds');

r = await a.tool('export_svg', { url: 'https://www.figma.com/design/TESTKEY0/x?node-id=10-1' });
ok(a.txt(r).includes('<svg id="10:1"/>'), 'export_svg via url');

r = await a.tool('export_svg', { url: 'https://www.figma.com/design/TESTKEY0/x?node-id=I10-2%3B1-3' });
ok(a.txt(r).includes('<svg id="I10:2;1:3"/>'), 'export_svg supports encoded instance node-id');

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

plugin.send({ type: 'mutate', id: '20:4', imageHash: 'img-hash-2' }); await sleep(300);
r = await a.tool('snapshot');
ok(a.txt(r).includes('1 updated') && a.txt(r).includes('1 unchanged'), 'changing imageHash updates only the affected screen');

plugin.send({ type: 'mutate', id: '20:5', gradStop: { r: 0.5, g: 0.5, b: 0.1, a: 1 } }); await sleep(300);
r = await a.tool('snapshot');
ok(a.txt(r).includes('1 updated') && a.txt(r).includes('1 unchanged'), 'changing gradient stop updates only the affected screen');

plugin.send({ type: 'mutate', id: '10:1', effectRadius: 24 }); await sleep(300);
r = await a.tool('snapshot');
ok(a.txt(r).includes('1 updated') && a.txt(r).includes('1 unchanged'), 'changing effect radius updates only the affected screen');

plugin.send({ type: 'mutate', id: 'I10:2;1:1', reactionDest: '10:1' }); await sleep(300);
r = await a.tool('snapshot');
ok(a.txt(r).includes('1 updated') && a.txt(r).includes('1 unchanged'), 'changing reaction updates only the affected screen');
plugin.send({ type: 'mutate', id: 'I10:2;1:1', reactionDest: '20:2' }); await sleep(300);
await a.tool('snapshot');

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

const dollarSecret = "sec$&ref$$end$`tail'q";
const dollarPluginOut = path.join(tmp, 'built-plugin-dollar');
const builtDollar = await runNode('scripts/build-plugin.mjs', [dollarPluginOut], { FIG_BRIDGE_PORT: '4568', FIG_BRIDGE_SECRET: dollarSecret });
const builtDollarUi = fs.existsSync(path.join(dollarPluginOut, 'ui.html')) ? fs.readFileSync(path.join(dollarPluginOut, 'ui.html'), 'utf8') : '';
const extractedSecret = builtDollarUi.match(/const SECRET = '((?:\\.|[^'])*)';/)?.[1];
const decodedSecret = extractedSecret ? Function(`return '${extractedSecret}';`)() : null;
ok(
  builtDollar.code === 0 && decodedSecret === dollarSecret,
  'build-plugin preserves secret containing $&, $$, $`, and quotes',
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
const cliScaleSkip = await runNode('server/cli.mjs', ['snapshot', '--scale=1']);
ok(cliScaleSkip.code === 0 && cliScaleSkip.out.includes('2 unchanged'), 'repeated --scale=1 skips unchanged screens');

const cliNoCmd = await runNode('server/cli.mjs', []);
ok(cliNoCmd.code === 1 && cliNoCmd.out.includes('usage:'), 'CLI without subcommand prints usage and exits 1');

const cliHelp = await runNode('server/cli.mjs', ['--help']);
ok(cliHelp.code === 0 && cliHelp.out.includes('usage:'), 'CLI --help prints usage and exits 0');

const cliSubHelp = await runNode('server/cli.mjs', ['snapshot', '-h']);
ok(cliSubHelp.code === 0 && cliSubHelp.out.includes('usage:'), 'CLI snapshot -h prints usage and exits 0');

const cliUnknownFlag = await runNode('server/cli.mjs', ['snapshot', '--unknown']);
ok(cliUnknownFlag.code === 1 && cliUnknownFlag.err.length > 0, 'CLI snapshot unknown flag exits 1 with message');

const cliMissingVal = await runNode('server/cli.mjs', ['snapshot', '--file', '--force']);
ok(cliMissingVal.code === 1 && cliMissingVal.err.length > 0, 'CLI snapshot --file --force errors');

const cliMissingEnd = await runNode('server/cli.mjs', ['snapshot', '--file']);
ok(cliMissingEnd.code === 1 && cliMissingEnd.err.length > 0, 'CLI snapshot trailing --file without value errors');

r = await a.tool('snapshot', { limit: 0, force: true });
ok(a.txt(r).includes('0 new') && a.txt(r).includes('2 pending'), 'MCP snapshot limit:0 runs list-only instead of defaulting to 40');

r = await a.tool('snapshot', { scale: -1 });
ok(r.isError && a.txt(r).includes('invalid scale'), 'MCP snapshot validates negative scale');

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

const cleanCfgEnv = (overrides = {}) => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith('FIG_BRIDGE_') || k === 'FIGMA_TOKEN') delete e[k];
  return { ...e, FIG_BRIDGE_HOME: path.join(tmp, 'clean-home'), ...overrides };
};
const loadCfg = (extraEnv = {}) => new Promise(res => {
  const c = spawn(
    'node',
    ['--input-type=module', '-e', `const { config, configEntries, configPaths } = await import(${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)}); console.log(JSON.stringify({ config, configEntries, configPaths }));`],
    { env: cleanCfgEnv(extraEnv), cwd: proj },
  );
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => {
    let data = null;
    try { data = JSON.parse(out); } catch {}
    res({ code, out, err, data });
  });
});

const emptyFallback = await loadCfg({
  FIG_BRIDGE_HOME: path.join(tmp, 'empty-env-home'),
  FIG_BRIDGE_OUT: '',
  FIG_BRIDGE_SNAPSHOT_SCALE: '',
  FIG_BRIDGE_SKIP_PAGES: '  ',
  FIG_BRIDGE_SCREEN_TYPES: '',
});
ok(
  emptyFallback.code === 0
  && Boolean(emptyFallback.data?.config?.out?.endsWith('figma-exports'))
  && emptyFallback.data?.config?.snapshotScale === 2
  && emptyFallback.data?.config?.skipPages === 'capa|cover|thumbnail|descartad|discard|archiv|deprecat|lixeira|trash|rascunho|draft|wireframe|bench|refer[eê]nc|inspira|moodboard'
  && JSON.stringify(emptyFallback.data?.config?.screenTypes) === '["FRAME","GROUP"]'
  && emptyFallback.data?.configEntries?.every(e => e.source === 'default')
  && !emptyFallback.err.includes('invalid'),
  'empty or whitespace env values fall back to defaults without invalid warning',
);

const fakeUserHome = path.join(tmp, 'fake-user-home');
const expectedDefaultHome = path.join(fakeUserHome, '.fig-bridge');
const emptyPathsRes = await loadCfg({
  HOME: fakeUserHome,
  USERPROFILE: fakeUserHome,
  FIG_BRIDGE_HOME: '',
  FIG_BRIDGE_ENV: '  ',
  FIG_BRIDGE_CONFIG: '',
});
ok(
  emptyPathsRes.code === 0
  && emptyPathsRes.err === ''
  && emptyPathsRes.data?.configPaths?.home === expectedDefaultHome
  && emptyPathsRes.data?.configPaths?.envFile === path.join(expectedDefaultHome, '.env')
  && emptyPathsRes.data?.configPaths?.configFile === path.join(expectedDefaultHome, 'config.json'),
  'empty FIG_BRIDGE_HOME, FIG_BRIDGE_ENV, and FIG_BRIDGE_CONFIG fall back to default home paths',
);

const customCfgFile = path.join(tmp, 'custom-config.json');
fs.writeFileSync(customCfgFile, JSON.stringify({
  port: 4123,
  host: 'localhost',
  out: 'custom-exports',
  timeoutMs: 60000,
  maxText: 5000,
  previewMax: 0,
  dedupe: false,
  restCacheHours: 12,
  snapshot: {
    scale: 0.5,
    cssDepth: 2,
    limit: 10,
    screenTypes: ['frame', 'component'],
    componentMinSize: 0,
    skipPages: '^$',
    pluginWaitSec: 30,
  },
  open: {
    app: '/usr/bin/figma',
    args: ['--ignore-gpu-blocklist', '--ozone-platform=wayland'],
    timeoutSec: 45,
    userDataDir: '/tmp/custom-figma-data',
    duplicate: false,
  },
}));
const jsonCfgRes = await loadCfg({ FIG_BRIDGE_CONFIG: customCfgFile });
const jc = jsonCfgRes.data?.config;
ok(
  jsonCfgRes.code === 0
  && jsonCfgRes.err === ''
  && jc?.port === 4123
  && jc?.host === 'localhost'
  && jc?.out === path.resolve(proj, 'custom-exports')
  && jc?.timeoutMs === 60000
  && jc?.maxText === 5000
  && jc?.previewMax === 0
  && jc?.dedupe === false
  && jc?.restCacheHours === 12
  && jc?.snapshotScale === 0.5
  && jc?.snapshotCssDepth === 2
  && jc?.snapshotLimit === 10
  && JSON.stringify(jc?.screenTypes) === '["FRAME","COMPONENT"]'
  && jc?.componentScreenMinSize === 0
  && jc?.skipPages === '^$'
  && jc?.pluginWaitSec === 30
  && jc?.figmaApp === '/usr/bin/figma'
  && JSON.stringify(jc?.figmaArgs) === '["--ignore-gpu-blocklist","--ozone-platform=wayland"]'
  && jc?.openTimeoutSec === 45
  && jc?.figmaUserDataDir === '/tmp/custom-figma-data'
  && jc?.openDuplicate === false,
  'config.json loads nested keys, arrays, booleans, boundary values, and relative out without warnings',
);

const stringListCfgFile = path.join(tmp, 'string-lists.json');
fs.writeFileSync(stringListCfgFile, JSON.stringify({
  snapshot: { screenTypes: 'frame, instance' },
  open: { args: '--foo --bar' },
}));
const strListRes = await loadCfg({ FIG_BRIDGE_CONFIG: stringListCfgFile });
ok(
  strListRes.code === 0
  && strListRes.err === ''
  && JSON.stringify(strListRes.data?.config?.screenTypes) === '["FRAME","INSTANCE"]'
  && JSON.stringify(strListRes.data?.config?.figmaArgs) === '["--foo","--bar"]',
  'config.json accepts comma string for snapshot.screenTypes and space string for open.args',
);

const overrideRes = await loadCfg({
  FIG_BRIDGE_CONFIG: customCfgFile,
  FIG_BRIDGE_PORT: '4567',
  FIG_BRIDGE_SNAPSHOT_SCALE: '',
  FIG_BRIDGE_DEDUPE: '1',
  FIG_BRIDGE_FIGMA_ARGS: '  ',
  FIG_BRIDGE_FIGMA_USER_DATA_DIR: '/env/user-data',
  FIG_BRIDGE_OPEN_DUPLICATE: 'true',
});
ok(
  overrideRes.code === 0
  && overrideRes.err === ''
  && overrideRes.data?.config?.port === 4567
  && overrideRes.data?.config?.snapshotScale === 0.5
  && overrideRes.data?.config?.dedupe === true
  && JSON.stringify(overrideRes.data?.config?.figmaArgs) === '["--ignore-gpu-blocklist","--ozone-platform=wayland"]'
  && overrideRes.data?.config?.figmaUserDataDir === '/env/user-data'
  && overrideRes.data?.config?.openDuplicate === true,
  'env vars override config.json while empty env vars leave config.json values intact',
);

const secretsAndIgnoredEnv = path.join(tmp, 'secrets-and-ignored.env');
fs.writeFileSync(secretsAndIgnoredEnv, 'FIG_BRIDGE_SECRET="sec#1" # inline comment\nFIGMA_TOKEN=tok-123 # comment\nFIG_BRIDGE_PORT=4999\nFIG_BRIDGE_OUT=./ignored\nCI_MARKER=keep\n');
const envIgnoreRes = await loadCfg({ FIG_BRIDGE_ENV: secretsAndIgnoredEnv });
const warnLines = envIgnoreRes.err.trim().split(/\r?\n/).filter(Boolean);
ok(
  envIgnoreRes.code === 0
  && envIgnoreRes.data?.config?.secret === 'sec#1'
  && envIgnoreRes.data?.config?.figmaToken === 'tok-123'
  && envIgnoreRes.data?.config?.port === 3790
  && envIgnoreRes.data?.config?.out?.endsWith('figma-exports')
  && warnLines.length === 1
  && warnLines[0].includes('FIG_BRIDGE_PORT')
  && warnLines[0].includes('FIG_BRIDGE_OUT')
  && warnLines[0].includes('config.json')
  && warnLines[0].includes('docs/configuration.md')
  && !warnLines[0].includes('CI_MARKER'),
  '.env reads secrets (stripping inline comments) and ignores non-secret FIG_BRIDGE_* keys with one warning',
);

const badJsonFile = path.join(tmp, 'invalid.json');
fs.writeFileSync(badJsonFile, '{not valid json');
const badJsonCfg = await loadCfg({ FIG_BRIDGE_CONFIG: badJsonFile });
const portBadJson = await freePort();
const badJsonMcp = mcp('BADJSON', { FIG_BRIDGE_CONFIG: badJsonFile, FIG_BRIDGE_PORT: String(portBadJson), FIG_BRIDGE_SECRET: '' });
let badJsonStderr = '';
badJsonMcp.p.stderr.on('data', d => { badJsonStderr += d; });
const badJsonInit = await badJsonMcp.req('initialize', {});
const badJsonStatus = await badJsonMcp.tool('status');
const badJsonExit = new Promise(resolve => badJsonMcp.p.once('close', code => resolve(code)));
badJsonMcp.p.stdin.end();
const badJsonCode = await badJsonExit;
ok(
  badJsonCfg.code === 0
  && badJsonCfg.data?.config?.port === 3790
  && badJsonCfg.err.trim().split(/\r?\n/).filter(Boolean).length === 1
  && badJsonInit?.result?.serverInfo?.name === 'fig-bridge'
  && badJsonMcp.txt(badJsonStatus).includes('role: error')
  && badJsonStderr.includes('invalid JSON')
  && badJsonCode === 0,
  'invalid JSON config warns once, falls back to defaults, and MCP server answers initialize',
);

const arrayRootFile = path.join(tmp, 'array-root.json');
fs.writeFileSync(arrayRootFile, '[1, 2, 3]');
const arrayRootRes = await loadCfg({ FIG_BRIDGE_CONFIG: arrayRootFile });
ok(
  arrayRootRes.code === 0
  && arrayRootRes.data?.config?.port === 3790
  && arrayRootRes.err.trim().split(/\r?\n/).filter(Boolean).length === 1
  && arrayRootRes.err.includes('JSON object'),
  'non-object root in config.json warns once and uses defaults',
);

const unknownKeyFile = path.join(tmp, 'unknown-keys.json');
fs.writeFileSync(unknownKeyFile, JSON.stringify({
  extraKey: 1,
  snapshot: { extraSnap: 2, scale: 1 },
  open: { extraOpen: 3 },
}));
const unknownRes = await loadCfg({ FIG_BRIDGE_CONFIG: unknownKeyFile });
const unknownWarns = unknownRes.err.trim().split(/\r?\n/).filter(Boolean);
ok(
  unknownRes.code === 0
  && unknownRes.data?.config?.snapshotScale === 1
  && unknownWarns.length === 1
  && unknownWarns[0].includes('extraKey')
  && unknownWarns[0].includes('snapshot.extraSnap')
  && unknownWarns[0].includes('open.extraOpen'),
  'unknown keys in config.json produce one warning naming them while keeping valid settings',
);

const invalidValsFile = path.join(tmp, 'invalid-values.json');
fs.writeFileSync(invalidValsFile, JSON.stringify({
  port: 99999,
  host: '0.0.0.0',
  out: '',
  timeoutMs: 0,
  maxText: -1,
  previewMax: -5,
  dedupe: 'nope',
  restCacheHours: -2,
  snapshot: {
    scale: -1,
    cssDepth: 1.5,
    limit: -2,
    screenTypes: [],
    componentMinSize: -1,
    skipPages: '[',
    pluginWaitSec: 0,
  },
  open: {
    app: '',
    args: [123],
    timeoutSec: 0,
    userDataDir: '',
    duplicate: 'maybe',
  },
}));
const badJsonVals = await loadCfg({ FIG_BRIDGE_CONFIG: invalidValsFile });
const bjv = badJsonVals.data?.config;
ok(
  badJsonVals.code === 0
  && bjv?.port === 3790
  && bjv?.host === '127.0.0.1'
  && Boolean(bjv?.out?.endsWith('figma-exports'))
  && bjv?.timeoutMs === 120_000
  && bjv?.maxText === 20_000
  && bjv?.previewMax === 1200
  && bjv?.dedupe === true
  && bjv?.restCacheHours === 24
  && bjv?.snapshotScale === 2
  && bjv?.snapshotCssDepth === 4
  && bjv?.snapshotLimit === 40
  && JSON.stringify(bjv?.screenTypes) === '["FRAME","GROUP"]'
  && bjv?.componentScreenMinSize === 320
  && bjv?.skipPages === 'capa|cover|thumbnail|descartad|discard|archiv|deprecat|lixeira|trash|rascunho|draft|wireframe|bench|refer[eê]nc|inspira|moodboard'
  && bjv?.pluginWaitSec === 120
  && bjv?.figmaApp === 'figma-linux-next'
  && JSON.stringify(bjv?.figmaArgs) === '[]'
  && bjv?.openTimeoutSec === 90
  && bjv?.figmaUserDataDir === null
  && bjv?.openDuplicate === 'auto'
  && badJsonVals.err.includes('invalid port=99999')
  && badJsonVals.err.includes('non-loopback host="0.0.0.0"')
  && badJsonVals.err.includes('invalid dedupe="nope"')
  && badJsonVals.err.includes('invalid snapshot.cssDepth=1.5')
  && badJsonVals.err.includes('invalid snapshot.skipPages="["')
  && badJsonVals.err.includes('invalid open.args=[123]')
  && badJsonVals.err.includes('invalid open.userDataDir=""')
  && badJsonVals.err.includes('invalid open.duplicate="maybe"'),
  'invalid config.json values warn and fall back to defaults',
);

const badNumsCfg = await loadCfg({
  FIG_BRIDGE_PORT: '99999',
  FIG_BRIDGE_TIMEOUT_MS: '0',
  FIG_BRIDGE_SNAPSHOT_SCALE: '-1',
  FIG_BRIDGE_PREVIEW_MAX: '-5',
  FIG_BRIDGE_SNAPSHOT_CSS_DEPTH: '1.5',
  FIG_BRIDGE_SNAPSHOT_LIMIT: '-2',
});
ok(
  badNumsCfg.code === 0
  && badNumsCfg.data?.config?.port === 3790
  && badNumsCfg.data?.config?.timeoutMs === 120_000
  && badNumsCfg.data?.config?.snapshotScale === 2
  && badNumsCfg.data?.config?.previewMax === 1200
  && badNumsCfg.data?.config?.snapshotCssDepth === 4
  && badNumsCfg.data?.config?.snapshotLimit === 40
  && badNumsCfg.err.includes('invalid FIG_BRIDGE_PORT="99999"')
  && badNumsCfg.err.includes('invalid FIG_BRIDGE_SNAPSHOT_CSS_DEPTH="1.5"'),
  'out-of-range numeric env values warn and fall back to defaults',
);

const badPortMcp = mcp('BADPORT', { FIG_BRIDGE_PORT: '99999', FIG_BRIDGE_SECRET: '' });
let badPortStderr = '';
badPortMcp.p.stderr.on('data', d => { badPortStderr += d; });
const badPortInit = await badPortMcp.req('initialize', {});
const badPortStatus = await badPortMcp.tool('status');
const badPortExit = new Promise(resolve => badPortMcp.p.once('close', code => resolve(code)));
badPortMcp.p.stdin.end();
const badPortCode = await badPortExit;
ok(
  badPortInit?.result?.serverInfo?.name === 'fig-bridge'
  && badPortMcp.txt(badPortStatus).includes('role: error')
  && badPortStderr.includes('invalid FIG_BRIDGE_PORT="99999"')
  && badPortCode === 0,
  'FIG_BRIDGE_PORT=99999 warns and falls back without crashing MCP server, and stdin close exits cleanly',
);

const cliCfgHome = path.join(tmp, 'cli-config-home');
fs.mkdirSync(cliCfgHome, { recursive: true });
const cliCfgFile = path.join(cliCfgHome, 'config.json');
const cliEnvFile = path.join(cliCfgHome, '.env');
const secretMarker = 'super-secret-value-xyz';
const tokenMarker = 'figd_secret_token_abc';
fs.writeFileSync(cliCfgFile, JSON.stringify({ port: 4123, snapshot: { scale: 1 } }));
fs.writeFileSync(cliEnvFile, `FIG_BRIDGE_SECRET=${secretMarker}\nFIGMA_TOKEN=${tokenMarker}\n`);
const cliConfigRun = await new Promise(res => {
  const c = spawn('node', [path.join(root, 'server/cli.mjs'), 'config'], {
    env: cleanCfgEnv({ FIG_BRIDGE_HOME: cliCfgHome, FIG_BRIDGE_TIMEOUT_MS: '5000' }),
    cwd: proj,
  });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
ok(
  cliConfigRun.code === 0
  && cliConfigRun.out.includes(cliCfgFile)
  && cliConfigRun.out.includes(cliEnvFile)
  && cliConfigRun.out.includes('port = 4123  (config.json)')
  && cliConfigRun.out.includes('snapshot.scale = 1  (config.json)')
  && cliConfigRun.out.includes('timeoutMs = 5000  (env)')
  && cliConfigRun.out.includes('host = 127.0.0.1  (default)')
  && cliConfigRun.out.includes('FIG_BRIDGE_SECRET = set  (.env)')
  && cliConfigRun.out.includes('FIGMA_TOKEN = set  (.env)')
  && !cliConfigRun.out.includes(secretMarker)
  && !cliConfigRun.out.includes(tokenMarker),
  'cli.mjs config prints paths, values with sources, and masks secrets from .env',
);

const cliConfigEnvSecret = await new Promise(res => {
  const c = spawn('node', [path.join(root, 'server/cli.mjs'), 'config'], {
    env: cleanCfgEnv({ FIG_BRIDGE_SECRET: secretMarker }),
    cwd: proj,
  });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
ok(
  cliConfigEnvSecret.code === 0
  && cliConfigEnvSecret.out.includes('FIG_BRIDGE_SECRET = set  (env)')
  && cliConfigEnvSecret.out.includes('FIGMA_TOKEN = not set  (default)')
  && !cliConfigEnvSecret.out.includes(secretMarker)
  && cliHelp.out.includes('node cli.mjs config'),
  'cli.mjs config masks env secret, reports unset token, and appears in usage',
);

const exampleRun = await new Promise(res => {
  const c = spawn('node', [path.join(root, 'server/cli.mjs'), 'config'], {
    env: cleanCfgEnv({ FIG_BRIDGE_HOME: path.join(tmp, 'example-home'), FIG_BRIDGE_CONFIG: path.join(root, 'config.example.json') }),
    cwd: proj,
  });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const exampleDefaults = exampleRun.out.split('\n').filter(l => l.includes('(default)') && !/FIG_BRIDGE_SECRET|FIGMA_TOKEN/.test(l));
ok(exampleRun.code === 0 && exampleRun.err === '' && exampleDefaults.length === 0,
  `config.example.json lists every setting and loads without warnings${exampleDefaults.length || exampleRun.err ? `: ${exampleRun.err}${exampleDefaults.join('; ')}` : ''}`);

{
  const { choosePluginDir, snapInstalled } = await import(pathToFileURL(path.join(root, 'scripts/plugin-dir.mjs')).href);
  const h = path.join(tmp, 'pd-home');
  const dest = path.join(h, '.fig-bridge');
  const results = [];
  const check = (label, cond) => results.push(cond ? '' : label);
  check('non-snap keeps $DEST/plugin', choosePluginDir({ home: h, dest, snap: false }) === path.join(dest, 'plugin'));
  check('snap moves to ~/fig-bridge-plugin', choosePluginDir({ home: h, dest, snap: true }) === path.join(h, 'fig-bridge-plugin'));
  check('snap keeps a visible FIG_BRIDGE_HOME', choosePluginDir({ home: h, dest: path.join(h, 'fb'), snap: true }) === path.join(h, 'fb', 'plugin'));
  check('override used', choosePluginDir({ home: h, dest, override: path.join(h, 'plug'), snap: true }) === path.join(h, 'plug'));
  let hiddenErr = '';
  try { choosePluginDir({ home: h, dest, override: path.join(h, '.cache', 'plug'), snap: true }); } catch (e) { hiddenErr = e.message; }
  check('snap refuses hidden override', /hidden folder/.test(hiddenErr) && /Unable to load code/.test(hiddenErr));
  check('non-snap accepts hidden override', choosePluginDir({ home: h, dest, override: path.join(h, '.cache', 'plug'), snap: false }) === path.join(h, '.cache', 'plug'));
  const busy = path.join(h, 'docs');
  fs.mkdirSync(busy, { recursive: true });
  fs.writeFileSync(path.join(busy, 'notes.txt'), 'x');
  let busyErr = '';
  try { choosePluginDir({ home: h, dest, override: busy, snap: false }); } catch (e) { busyErr = e.message; }
  check('refuses non-empty unrelated folder', /refusing to replace/.test(busyErr));
  const old = path.join(h, 'old-plugin');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'manifest.json'), JSON.stringify({ id: 'fig-bridge-mcp' }));
  check('accepts previous build', choosePluginDir({ home: h, dest, override: old, snap: false }) === old);
  check('snap detected by /snap/bin', snapInstalled({ exists: p => p === '/snap/bin/figma-linux-next', run: () => ({ status: 1 }) }) === true);
  check('snap detected by snap list', snapInstalled({ exists: () => false, run: () => ({ status: 0 }) }) === true);
  check('no snap', snapInstalled({ exists: () => false, run: () => { throw new Error('ENOENT'); } }) === false);
  const failed = results.filter(Boolean);
  ok(failed.length === 0, `plugin-dir chooses a snap-readable plugin folder${failed.length ? ': ' + failed.join('; ') : ''}`);
}

const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
const envExampleKeys = [...envExample.matchAll(/^#?\s*([A-Z0-9_]+)=/gm)].map(m => m[1]);
const cfgDoc = fs.readFileSync(path.join(root, 'docs/configuration.md'), 'utf8');
const defaultEntries = jsonCfgRes.data?.configEntries || [];
const missingDocEntries = defaultEntries.filter(e => !cfgDoc.includes(e.key) || !cfgDoc.includes(e.envKey));
ok(
  envExampleKeys.length === 2
  && envExampleKeys.includes('FIG_BRIDGE_SECRET')
  && envExampleKeys.includes('FIGMA_TOKEN')
  && envExample.includes('config.json')
  && envExample.includes('docs/configuration.md')
  && !/^\s*(?:export\s+)?FIG_BRIDGE_SECRET=.*[^\s"']/m.test(envExample)
  && /^FIGMA_TOKEN=$/m.test(envExample)
  && defaultEntries.length === 23
  && missingDocEntries.length === 0,
  '.env.example keeps only secrets and docs/configuration.md covers all 23 config entries',
);

const urlTests = await new Promise(res => {
  const script = `
    import { parseFigmaUrl } from ${JSON.stringify(new URL('../server/figma-url.mjs', import.meta.url).href)};
    import { parseOpenUrl } from ${JSON.stringify(new URL('../server/figma-app.mjs', import.meta.url).href)};
    import { tryParseFigmaUrl } from ${JSON.stringify(new URL('../server/rest.mjs', import.meta.url).href)};
    const out = {
      design: parseFigmaUrl('https://www.figma.com/design/ABC123def/My-App?node-id=10-20&t=xyz'),
      file: parseFigmaUrl('https://www.figma.com/file/XYZ789/Legacy?node-id=1:2'),
      proto: parseFigmaUrl('https://www.figma.com/proto/P999/Flow?node-id=3-4&scaling=min-zoom'),
      board: parseFigmaUrl('https://www.figma.com/board/B123/Jam?node-id=5-6'),
      instEncoded: parseFigmaUrl('https://www.figma.com/design/ABC123def/My-App?node-id=I10-2%3B1-3'),
      instColon: parseFigmaUrl('https://www.figma.com/design/ABC123def/My-App?node-id=I10:2;1:3'),
      restInst: tryParseFigmaUrl('https://www.figma.com/design/ABC123def/My-App?node-id=I10-2%3B1-3'),
      restInvalid: tryParseFigmaUrl('not-a-url'),
      errors: [],
    };
    for (const bad of [
      'https://www.figma.com/board/B123/Jam',
      'https://www.figma.com/slides/S123/Deck',
      'https://example.com/design/ABC123/NotFigma',
      'not-a-url',
    ]) {
      try { parseOpenUrl(bad); out.errors.push(null); } catch (e) { out.errors.push(e.message); }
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
  && parsedUrls?.design?.kind === 'design'
  && parsedUrls?.design?.url === 'https://www.figma.com/design/ABC123def/My-App?node-id=10-20&t=xyz'
  && parsedUrls?.design?.key === 'ABC123def'
  && parsedUrls?.design?.nodeId === '10:20'
  && parsedUrls?.design?.converted === false
  && parsedUrls?.file?.kind === 'file'
  && parsedUrls?.file?.key === 'XYZ789'
  && parsedUrls?.file?.nodeId === '1:2'
  && parsedUrls?.file?.converted === false
  && parsedUrls?.proto?.kind === 'proto'
  && parsedUrls?.proto?.url === 'https://www.figma.com/design/P999/Flow?node-id=3-4&scaling=min-zoom'
  && parsedUrls?.proto?.key === 'P999'
  && parsedUrls?.proto?.nodeId === '3:4'
  && parsedUrls?.proto?.converted === true
  && parsedUrls?.board?.kind === 'board'
  && parsedUrls?.board?.key === 'B123'
  && parsedUrls?.board?.nodeId === '5:6'
  && parsedUrls?.instEncoded?.nodeId === 'I10:2;1:3'
  && parsedUrls?.instColon?.nodeId === 'I10:2;1:3'
  && parsedUrls?.restInst?.fileKey === 'ABC123def'
  && parsedUrls?.restInst?.nodeId === 'I10:2;1:3'
  && parsedUrls?.restInvalid?.fileKey === undefined
  && parsedUrls?.errors?.length === 4
  && parsedUrls.errors.every(e => typeof e === 'string' && e.length > 0),
  'parseFigmaUrl parses design/file/proto/board and instance/encoded node IDs; parseOpenUrl rejects board/slides/non-figma',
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

r = await a.tool('get_tokens', { file: 'design', full: true });
const tokDesign1 = a.txt(r);
r = await a.tool('get_tokens', { file: 'design' });
const tokDesign2 = a.txt(r);
r = await a.tool('get_tokens', { file: 'other file' });
const tokOther = a.txt(r);
ok(
  tokDesign1.includes('Border/default')
  && tokDesign2.startsWith('(same as the previous call')
  && tokOther.includes('Border/default')
  && !tokOther.startsWith('(same as the previous call'),
  'dedupe is scoped per connected file (does not suppress identical tokens on a second file)',
);

const cliFileFilter = await runNode('server/cli.mjs', ['snapshot', '--file', 'other file', '--limit=0']);
ok(
  cliFileFilter.code === 0
  && fs.existsSync(path.join(proj, '.figma', 'other-file', 'INDEX.md'))
  && cliFileFilter.out.includes('2 pending'),
  'CLI snapshot honors --file when multiple files are connected and supports --limit=0',
);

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
          if (args.pagesOnly) return { value: [{ id: 'p1', name: 'App', sections: [], screens: [] }] };
          const screens = [
            { id: 's1', name: 'Same | Name\\nOne', type: 'FRAME', w: 100, h: 100, section: 'Onboarding', sectionId: 'sec1', hash: 'h1-' + hashMode },
            { id: 's2', name: 'Same | Name\\nOne', type: 'FRAME', w: 100, h: 100, section: 'Onboarding', sectionId: 'sec2', hash: 'h2-' + hashMode },
          ];
          if (!removedThird) screens.push({ id: 's3', name: 'Extra', type: 'FRAME', w: 100, h: 100, section: 'Onboarding', sectionId: 'sec2', hash: 'h3-' + hashMode });
          const allPages = [{ id: 'p1', name: 'App', sections: [{ id: 'sec1', name: 'Onboarding', w: 200, h: 200 }, { id: 'sec2', name: 'Onboarding', w: 200, h: 200 }], screens }];
          return { value: args.pageIds ? allPages.filter(p => args.pageIds.includes(p.id)) : allPages };
        }
        if (cmd === 'snapshot_screen') {
          screenCalls.push(args.nodeId);
          if (disconnectOnSecond && screenCalls.length === 2) throw new Error('the fig-bridge plugin in "UnitApp" closed');
          return {
            value: {
              w: 1, h: 1, hash: (args.nodeId === 's1' ? 'h1-' : args.nodeId === 's2' ? 'h2-' : 'h3-') + hashMode,
              tree: { id: args.nodeId, name: 'Root', type: 'FRAME', children: [{ id: args.nodeId + 't', name: 'T', type: 'TEXT', text: 'Hi', font: 'Inter Regular 14', color: '#112233' }] },
              css: [], styles: ['st1'], vars: [],
              flows: [{ fromId: 'f1', from: 'Btn', trigger: 'ON_HOVER', destId: null, navigation: 'CHANGE_TO' }],
              instances: [{ id: 'c1', name: 'Primary', set: 'Btn', w: 40, h: 20, count: 1, icon: false }],
              json: args.json ? { document: { id: args.nodeId } } : undefined,
            },
          };
        }
        if (cmd === 'export_png_bytes') return { value: Buffer.from(png1, 'base64') };
        if (cmd === 'export_section_overview') {
          overviewCalls.push(args.nodeId);
          return { value: Buffer.from(args.nodeId === 'sec1' ? png1 : png2, 'base64') };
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
          const pagesAll = [
            { id: 'p1', name: 'App', skipped: 'not in filter', sections: [], screens: [] },
            { id: 'p2', name: 'Extra', sections: [], screens: args.pagesOnly ? [] : [{ id: 's9', name: 'P2Screen', type: 'FRAME', w: 100, h: 100, hash: 'h9' }] },
          ];
          return { value: args.pageIds ? pagesAll.filter(p => args.pageIds.includes(p.id)) : pagesAll };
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

const portHub = await freePort();
const hubCheck = await new Promise(res => {
  const hubScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import http from 'node:http';
    import vm from 'node:vm';
    import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)};
    import { Hub } from ${JSON.stringify(new URL('../server/hub.mjs', import.meta.url).href)};

    const secret = config.secret;
    const headers = { 'X-Fig-Bridge-Secret': secret };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const pollNext = qs => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: config.port, method: 'GET', path: '/next?' + qs, headers }, res => {
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });
    const openNext = qs => {
      const req = http.request({ host: '127.0.0.1', port: config.port, method: 'GET', path: '/next?' + qs, headers });
      req.on('error', () => {});
      req.end();
      return req;
    };

    const hub = new Hub();
    await hub.start();
    assert.equal(hub.role, 'leader');

    {
      const c = hub.clientFor(new URL(hub.base + '/next?client=busy1&file=Busy'));
      c.lastSeen = Date.now() - 45_000;
      c.inflight.add('job-x');
      assert.ok(hub.activeClients().includes(c), 'client with an in-flight job stays active');
      c.inflight.clear();
      c.lastSeen = Date.now() - 70_000;
      assert.ok(!hub.activeClients().includes(c) && !hub.clients.has('busy1'), 'idle stale client is dropped');
    }

    // 1. UNCACHED bulk/token commands, byte-budget eviction, v-change & dropClient cleanup
    {
      let active = true;
      let v = '1';
      let treeVal = { text: 'a'.repeat(80) };
      const worker = (async () => {
        while (active) {
          let r;
          try { r = await pollNext('client=c1&file=CacheApp&page=P1&v=' + v); } catch { break; }
          if (!active) break;
          const job = JSON.parse(r.body);
          if (!job) continue;
          const val = job.cmd === 'get_tree' ? treeVal : { ok: job.cmd };
          await fetch(hub.base + '/result?id=' + job.id + '&kind=json', { method: 'POST', headers, body: JSON.stringify(val) });
        }
      })();
      await sleep(100);
      for (const cmd of ['snapshot_screen', 'snapshot_list', 'export_png', 'export_png_bytes', 'export_batch', 'export_section_overview', 'export_svg', 'get_node_json', 'get_tokens', 'resolve_tokens']) {
        const res = await hub.call(cmd, { nodeId: '1:1' });
        assert.equal(res.cached, false);
      }
      assert.equal(hub.cache.size, 0, 'bulk and token commands are not cached');

      const t1 = await hub.call('get_tree', { nodeId: '1:1' });
      const t2 = await hub.call('get_tree', { nodeId: '1:1' });
      assert.equal(t1.cached, false);
      assert.equal(t2.cached, true);
      assert.equal(hub.cache.size, 1);

      treeVal = { text: 'b'.repeat(80) };
      const t3 = await hub.call('get_tree', { nodeId: '1:1' }, undefined, { noCache: true });
      assert.equal(t3.cached, false);
      assert.equal(t3.value.text, 'b'.repeat(80));

      hub.maxCacheBytes = 150;
      await hub.call('get_tree', { nodeId: '1:2' });
      assert.equal(hub.cache.size, 1, 'byte budget evicts oldest entry');
      assert.ok(hub.cacheBytes <= 150);

      v = '2';
      await fetch(hub.base + '/event?client=c1&file=CacheApp&page=P1&v=2', { method: 'POST', headers, body: '{"type":"info"}' });
      assert.equal(hub.cache.size, 0, 'version advance drops stale cache entries');
      assert.equal(hub.cacheBytes, 0);

      await hub.call('get_tree', { nodeId: '1:3' });
      assert.equal(hub.cache.size, 1);
      active = false;
      hub.dropClient(hub.clients.get('c1'));
      assert.equal(hub.cache.size, 0, 'dropClient clears client cache');
      assert.equal(hub.cacheBytes, 0);
      await worker;
    }

    // 2. In-flight job rejects fast on plugin close, selWaiters resolves null
    {
      const next1 = pollNext('client=c2&file=DropApp&page=P1&v=1');
      await sleep(80);
      const t0 = Date.now();
      const jobReject = assert.rejects(hub.call('get_tree', { nodeId: '1:1' }), /closed/);
      const selCall = hub.call('__wait_selection', { timeoutSec: 10 });
      const first = JSON.parse((await next1).body);
      assert.equal(first.cmd, 'get_tree');
      const livePoll = openNext('client=c2&file=DropApp&page=P1&v=1');
      await sleep(80);
      livePoll.destroy();
      await jobReject;
      const selRes = await selCall;
      assert.equal(selRes.value, null);
      assert.ok(Date.now() - t0 < 1500, 'in-flight disconnect rejects well under timeoutMs');
    }

    // 3. Bad JSON on /result rejects fast with "bad result"
    {
      const next1 = pollNext('client=c3&file=BadJson&page=P1&v=1');
      await sleep(80);
      const t0 = Date.now();
      const jobReject = assert.rejects(hub.call('get_tree', { nodeId: '1:1' }), /bad result from plugin/);
      const job = JSON.parse((await next1).body);
      const postRes = await fetch(hub.base + '/result?id=' + job.id + '&kind=json', { method: 'POST', headers, body: '{not-json' });
      assert.equal(postRes.status, 400);
      await jobReject;
      assert.ok(Date.now() - t0 < 1500, 'bad JSON rejects fast');
      hub.dropClient(hub.clients.get('c3'));
    }

    // 4. Overlapping /next for same client: closing old socket does not drop live client
    {
      const oldPoll = openNext('client=c4&file=Overlap&page=P1&v=1');
      await sleep(80);
      const newPoll = pollNext('client=c4&file=Overlap&page=P1&v=1');
      await sleep(80);
      oldPoll.destroy();
      await sleep(80);
      assert.ok(hub.clients.has('c4'), 'closing superseded /next does not drop live client');
      const callP = hub.call('get_tree', { nodeId: '9:9' });
      const job = JSON.parse((await newPoll).body);
      assert.equal(job.cmd, 'get_tree');
      await fetch(hub.base + '/result?id=' + job.id + '&kind=json', { method: 'POST', headers, body: JSON.stringify({ ok: true }) });
      const res = await callP;
      assert.equal(res.value.ok, true);
      hub.dropClient(hub.clients.get('c4'));
    }

    // 5. stop() clears selWaiters, and listen() catches synchronous throws
    {
      const p = openNext('client=c5&file=StopApp&page=P1&v=1');
      await sleep(80);
      const t0 = Date.now();
      const selP = hub.call('__wait_selection', { timeoutSec: 30 });
      await sleep(20);
      assert.equal(hub.clients.get('c5').selWaiters.size, 1);
      hub.stop();
      p.destroy();
      const selR = await selP;
      assert.equal(selR.value, null);
      assert.ok(Date.now() - t0 < 1500, 'stop() resolves selWaiters immediately');
      const origPort = config.port;
      config.port = 99999;
      const syncBad = await new Hub().listen();
      config.port = origPort;
      assert.equal(syncBad, false, 'listen() catches synchronous ERR_SOCKET_BAD_PORT');
    }

    // 6. plugin/ui.html direct tests: wait for first info, debounced /event, serialize error, retry once
    {
      const uiHtml = fs.readFileSync(${JSON.stringify(path.join(root, 'plugin/ui.html'))}, 'utf8');
      const uiScript = uiHtml.match(/<script>([\\s\\S]*?)<\\/script>/)[1]
        .replaceAll('http://localhost:__PORT__', () => 'http://127.0.0.1:9')
        .replaceAll('__SECRET__', () => 'sec');
      const calls = [];
      let failFirstResult = true;
      let releaseNext;
      const fakeFetch = async (url, opts) => {
        calls.push({ url: String(url), opts });
        if (String(url).includes('/next')) {
          await new Promise(r => { releaseNext = r; });
          return { ok: true, status: 200, json: async () => null };
        }
        if (String(url).includes('/result') && failFirstResult) {
          failFirstResult = false;
          throw new Error('transient');
        }
        return { ok: true, status: 204, json: async () => ({}) };
      };
      const uiCtx = vm.createContext({
        document: { getElementById: () => ({ textContent: '' }) },
        parent: { postMessage() {} },
        fetch: fakeFetch, URLSearchParams, setTimeout, clearTimeout, encodeURIComponent, Uint8Array,
        Date, Math, String, Number, Object, Array, Promise, Error, JSON, console,
      });
      vm.runInContext(uiScript, uiCtx);
      await sleep(50);
      assert.equal(calls.length, 0, 'ui.html waits for first info before calling /next');
      uiCtx.onmessage({ data: { pluginMessage: { type: 'info', file: 'MyFile', key: 'K', page: 'Home', v: '1' } } });
      await sleep(30);
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.includes('/next?') && calls[0].url.includes('file=MyFile') && calls[0].url.includes('v=1'));
      uiCtx.onmessage({ data: { pluginMessage: { type: 'info', file: 'MyFile', key: 'K', page: 'Home', v: '2' } } });
      await sleep(280);
      assert.ok(calls.some(c => c.url.includes('/event?') && c.url.includes('v=2')), 'later info pushes debounced /event');

      const circ = {}; circ.self = circ;
      uiCtx.onmessage({ data: { pluginMessage: { type: 'result', id: '99', kind: 'json', value: circ } } });
      await sleep(450);
      const resCalls = calls.filter(c => c.url.includes('/result?id=99'));
      assert.equal(resCalls.length, 2, 'failed POST /result retried once');
      assert.ok(resCalls[0].url.includes('kind=error') && String(resCalls[0].opts.body).includes('failed to serialize result'));
    }

    console.log('HUB_OK');
    process.exit(0);
  `;
  const c = spawn('node', ['--input-type=module', '-e', hubScript], { env: { ...env, FIG_BRIDGE_PORT: String(portHub), FIG_BRIDGE_TIMEOUT_MS: '5000' }, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const hubOk = hubCheck.code === 0 && hubCheck.out.includes('HUB_OK');
ok(hubOk, `hub cache, disconnect, bad /result, overlap /next, and ui.html checks${hubOk ? '' : `: ${hubCheck.err || hubCheck.out}`}`);

const portFollow = await freePort();
const followCheck = await new Promise(res => {
  const followScript = `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)};
    import { Hub } from ${JSON.stringify(new URL('../server/hub.mjs', import.meta.url).href)};

    const headers = { 'X-Fig-Bridge-Secret': config.secret };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const leader = new Hub();
    await leader.start();
    assert.equal(leader.role, 'leader');

    let waitSelCalls = 0;
    const origWaitSel = leader.waitSelection.bind(leader);
    leader.waitSelection = (...a) => { waitSelCalls++; return origWaitSel(...a); };

    const poll = http.request({ host: '127.0.0.1', port: config.port, method: 'GET', path: '/next?client=f1&file=FollowApp&page=P1&v=1', headers });
    poll.on('error', () => {});
    poll.end();
    await sleep(80);

    const follower = new Hub();
    await follower.start();
    assert.equal(follower.role, 'follower');

    // wait_for_selection (1.2s) > config.timeoutMs (300ms): must not take over or retry
    const ws = await follower.call('__wait_selection', { timeoutSec: 1.2 });
    assert.equal(ws.value, null);
    assert.equal(follower.role, 'follower', 'follower did not take over on long wait_for_selection');
    assert.equal(waitSelCalls, 1, 'follower did not retry long wait_for_selection');

    // TimeoutError on fetch must not trigger takeover
    const realFetch = globalThis.fetch;
    let listenCalls = 0;
    const origListen = follower.listen.bind(follower);
    follower.listen = (...a) => { listenCalls++; return origListen(...a); };
    globalThis.fetch = async () => { throw new DOMException('timed out', 'TimeoutError'); };
    await assert.rejects(follower.rpc('__status', {}), err => err.name === 'TimeoutError');
    assert.equal(listenCalls, 0, 'TimeoutError does not trigger takeover');
    assert.equal(follower.role, 'follower');
    globalThis.fetch = realFetch;

    // Concurrent failover shares one takeover promise (only 1 listen call)
    poll.destroy();
    leader.stop();
    await sleep(50);
    const [r1, r2] = await Promise.all([follower.status(), follower.status()]);
    assert.equal(listenCalls, 1, 'concurrent failover calls share a single listen()');
    assert.equal(follower.role, 'leader');
    assert.equal(r1.role, 'leader');
    assert.equal(r2.role, 'leader');
    follower.stop();

    console.log('FOLLOW_OK');
    process.exit(0);
  `;
  const c = spawn('node', ['--input-type=module', '-e', followScript], { env: { ...env, FIG_BRIDGE_PORT: String(portFollow), FIG_BRIDGE_TIMEOUT_MS: '300' }, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const followOk = followCheck.code === 0 && followCheck.out.includes('FOLLOW_OK');
ok(followOk, `follower long wait_for_selection, TimeoutError non-takeover, and single-promise failover${followOk ? '' : `: ${followCheck.err || followCheck.out}`}`);

const portPerf = await freePort();
const perfCheck = await new Promise(res => {
  const perfScript = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import vm from 'node:vm';
    import zlib from 'node:zlib';
    import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)};
    import { Hub } from ${JSON.stringify(new URL('../server/hub.mjs', import.meta.url).href)};
    import { snapshot } from ${JSON.stringify(new URL('../server/snapshot.mjs', import.meta.url).href)};
    import { buildTools } from ${JSON.stringify(new URL('../server/tools.mjs', import.meta.url).href)};

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const codeSrc = fs.readFileSync(${JSON.stringify(path.join(root, 'plugin/code.js'))}, 'utf8');
    const uiSrc = fs.readFileSync(${JSON.stringify(path.join(root, 'plugin/ui.html'))}, 'utf8');

    function makePng(w, h, fillByte) {
      const crc = buf => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1)); } return ~c >>> 0; };
      const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
      const raw = Buffer.alloc((w * 3 + 1) * h, fillByte);
      for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
      return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
    }

    function createPluginHost(docSpec) {
      let mainLookups = 0;
      let exportCalls = {};
      let criteriaCalls = [];
      let visitedInFind = 0;
      let cssActive = 0, cssMaxActive = 0;
      const expectedPngs = new Map();
      const mains = {
        btn: { id: 'M:1', name: 'Primary', parent: { type: 'COMPONENT_SET', name: 'Btn' }, width: 100, height: 32, findOne: () => ({ type: 'TEXT' }) },
      };
      const mk = (o, parent) => {
        const n = Object.assign({ visible: true, x: 0, y: 0, parent }, o);
        if (o.trackVisit) {
          const realName = o.name;
          Object.defineProperty(n, 'name', { get() { visitedInFind++; return realName; }, enumerable: true });
        }
        if (o.children) n.children = o.children.map(k => mk(k, n));
        if (o.type === 'INSTANCE') {
          Object.defineProperty(n, 'mainComponent', { get() { throw new Error('dynamic-page sync mainComponent not allowed'); } });
        }
        n.getMainComponentAsync = async () => { mainLookups++; return n.type === 'INSTANCE' ? mains.btn : null; };
        n.getCSSAsync = async () => {
          cssActive++;
          if (cssActive > cssMaxActive) cssMaxActive = cssActive;
          await new Promise(r => setImmediate(r));
          cssActive--;
          return { width: n.width + 'px' };
        };
        n.exportAsync = async s => {
          exportCalls[n.id] = (exportCalls[n.id] || 0) + 1;
          if (s.format === 'SVG_STRING') return '<svg/>';
          if (s.format === 'JSON_REST_V1') return { document: { id: n.id } };
          const c = s.constraint || { type: 'SCALE', value: 1 };
          const scale = c.type === 'SCALE' ? c.value : c.type === 'WIDTH' ? c.value / n.width : c.value / n.height;
          const bytes = makePng(Math.max(1, Math.round(n.width * scale)), Math.max(1, Math.round(n.height * scale)), (n.id.charCodeAt(0) + n.id.length * 17) & 255);
          expectedPngs.set(n.id + '@' + c.type + ':' + c.value, bytes);
          return bytes;
        };
        n.findAll = fn => { const out = []; const w = x => { for (const k of x.children || []) { if (fn(k)) out.push(k); w(k); } }; w(n); return out; };
        n.findAllWithCriteria = opts => {
          criteriaCalls.push({ page: n.id, types: opts.types });
          const set = new Set(opts.types || []);
          return n.findAll(k => set.has(k.type));
        };
        n.on = () => {};
        n.off = () => {};
        return n;
      };
      const doc = mk(docSpec, null);
      const byId = new Map();
      (function idx(x) { byId.set(x.id, x); (x.children || []).forEach(idx); })(doc);
      const ui = { onmessage: null };
      const figma = {
        mixed: Symbol('mixed'), root: doc, fileKey: 'PERFKEY', editorType: 'figma', skipInvisibleInstanceChildren: false,
        get currentPage() { return Object.assign(doc.children[0], { selection: [] }); },
        showUI() {}, on() {},
        ui: { postMessage: () => {}, set onmessage(fn) { ui.onmessage = fn; } },
        getNodeByIdAsync: async id => byId.get(id) || null,
        loadAllPagesAsync: async () => {},
        base64Encode: u8 => Buffer.from(u8).toString('base64'),
        variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [], getVariableByIdAsync: async () => null, getVariableCollectionByIdAsync: async () => null },
        getStyleByIdAsync: async () => null,
        getLocalTextStylesAsync: async () => [], getLocalPaintStylesAsync: async () => [], getLocalEffectStylesAsync: async () => [],
      };
      let seq = 0;
      const runCmd = (cmd, args = {}) => new Promise((resolve, reject) => {
        const id = String(++seq);
        const origPost = figma.ui.postMessage;
        figma.ui.postMessage = m => {
          if (m && m.type === 'result' && m.id === id) {
            figma.ui.postMessage = origPost;
            if (m.kind === 'error') reject(new Error(m.value));
            else resolve(m);
          } else origPost(m);
        };
        ui.onmessage({ type: 'job', job: { id, cmd, args } });
      });
      vm.runInNewContext(codeSrc, { figma, __html__: '', console, Promise, Object, Math, String, Number, Array, DataView, Uint8Array, Map, Set, Error, JSON, Symbol });
      return {
        figma, doc, byId, ui, runCmd, expectedPngs,
        get mainLookups() { return mainLookups; }, resetMainLookups() { mainLookups = 0; },
        exportCalls, criteriaCalls,
        get visitedInFind() { return visitedInFind; }, resetVisited() { visitedInFind = 0; },
        get cssMaxActive() { return cssMaxActive; }, resetCssMax() { cssMaxActive = 0; },
      };
    }

    const solid = (r, g, b) => [{ type: 'SOLID', visible: true, color: { r, g, b }, opacity: 1 }];
    const baseSpec = () => ({
      id: '0:0', name: 'PerfApp', type: 'DOCUMENT', children: [
        { id: 'P:1', name: 'Main', type: 'PAGE', children: [
          { id: 'S:1', name: 'Screen A', type: 'FRAME', width: 320, height: 240, rotation: 0, opacity: 1, blendMode: 'NORMAL',
            fills: solid(1, 1, 1),
            effects: [{ type: 'DROP_SHADOW', visible: true, radius: 6, offset: { x: 0, y: 2 }, color: { r: 0, g: 0, b: 0, a: 0.2 }, spread: 1 }],
            children: [
              { id: 'N:img', name: 'Photo', type: 'RECTANGLE', width: 100, height: 80, fills: [{ type: 'IMAGE', visible: true, imageHash: 'hA', scaleMode: 'FILL', opacity: 1 }] },
              { id: 'N:grad', name: 'Grad', type: 'RECTANGLE', width: 100, height: 40, fills: [{ type: 'GRADIENT_LINEAR', visible: true, opacity: 1, gradientTransform: [[1, 0, 0], [0, 1, 0]], gradientStops: [{ position: 0, color: { r: 0, g: 0, b: 1, a: 1 } }, { position: 1, color: { r: 1, g: 0, b: 0, a: 1 } }] }] },
              { id: 'N:vec', name: 'Icon', type: 'VECTOR', width: 24, height: 24, vectorPaths: [{ windingRule: 'NONZERO', data: 'M 0 0 L 10 10' }], fillGeometry: [{ windingRule: 'NONZERO', data: 'M 0 0 L 10 10' }] },
              { id: 'N:txt', name: 'Label', type: 'TEXT', width: 80, height: 20, characters: 'Hello', fontName: { family: 'Inter', style: 'Regular' }, fontSize: 14, lineHeight: { unit: 'PIXELS', value: 20 }, letterSpacing: { value: 0.5, unit: 'PIXELS' }, fills: solid(0, 0, 0), reactions: [{ trigger: { type: 'ON_CLICK' }, actions: [{ type: 'NODE', destinationId: 'S:2', navigation: 'NAVIGATE' }] }] },
              { id: 'N:inst', name: 'CTA', type: 'INSTANCE', width: 100, height: 32, componentProperties: { 'Label#1': { type: 'TEXT', value: 'Go' } }, children: [{ id: 'N:inst:hid', name: 'Hid', type: 'TEXT', visible: false, characters: 'Secret', fontName: { family: 'Inter', style: 'Regular' }, fontSize: 12, fills: solid(0, 0, 0) }] },
            ],
          },
          { id: 'SEC:outer', name: 'Outer', type: 'SECTION', width: 2000, height: 1000, children: [
            { id: 'S:outer', name: 'Outer Screen', type: 'FRAME', width: 320, height: 240, children: [] },
            { id: 'SEC:inner', name: 'Inner', type: 'SECTION', width: 800, height: 600, children: [
              { id: 'S:2', name: 'Inner Screen', type: 'FRAME', width: 320, height: 240, children: [] },
            ] },
          ] },
          { id: 'F:wide', name: 'Wide', type: 'FRAME', width: 100, height: 100, visible: false, children: Array.from({ length: 2500 }, (_, i) => ({ id: 'W:' + i, name: 'Item ' + i, type: 'RECTANGLE', width: 10, height: 10, trackVisit: true })) },
        ] },
        { id: 'P:2', name: 'Checkout', type: 'PAGE', children: [
          { id: 'S:3', name: 'Cart', type: 'FRAME', width: 320, height: 240, children: [{ id: 'T:cart', name: 'Cart title', type: 'TEXT', width: 80, height: 20, characters: 'Cart', fontName: { family: 'Inter', style: 'Bold' }, fontSize: 16, fills: solid(0, 0, 0) }] },
        ] },
        { id: 'P:skip', name: 'Drafts', type: 'PAGE', children: [
          { id: 'S:skip', name: 'Draft 1', type: 'FRAME', width: 320, height: 240, children: [] },
        ] },
      ],
    });

    // A. Hash determinism, visual sensitivity, summarize unchanged, memoized mainComponent, skipInvisibleInstanceChildren, cssTree cap & concurrency, find_nodes early exit
    const h1 = createPluginHost(baseSpec());
    const h2 = createPluginHost(baseSpec());
    const list1 = (await h1.runCmd('snapshot_list', {})).value;
    const list2 = (await h2.runCmd('snapshot_list', {})).value;
    assert.equal(h1.mainLookups, 0, 'snapshot_list does not call getMainComponentAsync');
    assert.equal(h1.figma.skipInvisibleInstanceChildren, true, 'snapshot_list sets skipInvisibleInstanceChildren=true');
    const hashA1 = list1[0].screens.find(s => s.id === 'S:1').hash;
    const hashA2 = list2[0].screens.find(s => s.id === 'S:1').hash;
    assert.equal(hashA1, hashA2, 'identical document produces identical hash across runs');

    // Nested section check
    const innerScreen = list1[0].screens.find(s => s.id === 'S:2');
    assert.equal(innerScreen.section, 'Inner');
    assert.equal(innerScreen.sectionId, 'SEC:inner');

    // snapshot_screen: same hash, no png field, single main lookup per instance
    const metaA = (await h1.runCmd('snapshot_screen', { nodeId: 'S:1', cssDepth: 2 })).value;
    assert.equal(metaA.hash, hashA1, 'snapshot_screen hash matches snapshot_list hash');
    assert.equal('png' in metaA, false, 'snapshot_screen omits png');
    assert.equal(h1.mainLookups, 1, 'snapshot_screen resolves mainComponent once per instance');
    const baseTreeStr = JSON.stringify(metaA.tree);

    // Every visual change changes hash without changing summarize output (for non-summary props)
    const mutations = [
      ['imageHash', d => { d.get('N:img').fills[0].imageHash = 'hB'; }],
      ['gradStop', d => { d.get('N:grad').fills[0].gradientStops[0].position = 0.25; }],
      ['gradTransform', d => { d.get('N:grad').fills[0].gradientTransform = [[0, 1, 0], [-1, 0, 0]]; }],
      ['effectRadius', d => { d.get('S:1').effects[0].radius = 18; }],
      ['effectOffset', d => { d.get('S:1').effects[0].offset = { x: 4, y: 8 }; }],
      ['effectColor', d => { d.get('S:1').effects[0].color = { r: 1, g: 0, b: 0, a: 0.5 }; }],
      ['effectSpread', d => { d.get('S:1').effects[0].spread = 5; }],
      ['effectVisible', d => { d.get('S:1').effects[0].visible = false; }],
      ['rotation', d => { d.get('S:1').rotation = 15; }],
      ['opacity', d => { d.get('S:1').opacity = 0.75; }],
      ['blendMode', d => { d.get('S:1').blendMode = 'MULTIPLY'; }],
      ['letterSpacing', d => { d.get('N:txt').letterSpacing = { value: 2, unit: 'PIXELS' }; }],
      ['lineHeight', d => { d.get('N:txt').lineHeight = { unit: 'PIXELS', value: 28 }; }],
      ['vectorPaths', d => { d.get('N:vec').vectorPaths = [{ windingRule: 'NONZERO', data: 'M 0 0 L 10 10 L 20 0' }]; }],
      ['fillGeometry', d => { d.get('N:vec').fillGeometry = [{ windingRule: 'NONZERO', data: 'M 0 0' }, { windingRule: 'NONZERO', data: 'M 1 1' }]; }],
      ['reactions', d => { d.get('N:txt').reactions[0].actions[0].destinationId = 'S:outer'; }],
    ];
    for (const [label, fn] of mutations) {
      const m = createPluginHost(baseSpec());
      fn(m.byId);
      const ml = (await m.runCmd('snapshot_list', {})).value;
      const newHash = ml[0].screens.find(s => s.id === 'S:1').hash;
      assert.notEqual(newHash, hashA1, 'hash changes on ' + label);
      if (['imageHash', 'gradStop', 'gradTransform', 'effectRadius', 'effectOffset', 'effectColor', 'effectSpread', 'rotation', 'blendMode', 'letterSpacing', 'vectorPaths', 'fillGeometry', 'reactions'].includes(label)) {
        const treeAfter = JSON.stringify((await m.runCmd('snapshot_screen', { nodeId: 'S:1', cssDepth: 1 })).value.tree);
        assert.equal(treeAfter, baseTreeStr, 'summarize output unchanged for ' + label);
      }
    }

    // skipInvisibleInstanceChildren restored on includeHidden
    await h1.runCmd('get_tree', { nodeId: 'S:1', includeHidden: true });
    assert.equal(h1.figma.skipInvisibleInstanceChildren, false, 'get_tree includeHidden sets skipInvisibleInstanceChildren=false');
    await h1.runCmd('get_tree', { nodeId: 'S:1', includeHidden: false });
    assert.equal(h1.figma.skipInvisibleInstanceChildren, true, 'get_tree without includeHidden sets skipInvisibleInstanceChildren=true');

    // cssTree exact 2000-node cap and bounded concurrency (<= 6)
    h1.resetCssMax();
    const wideCss = (await h1.runCmd('get_css', { nodeId: 'F:wide', depth: 2, includeHidden: true })).value;
    assert.equal(wideCss.length, 2000, 'cssTree stops at exact 2000-node cap');
    assert.ok(h1.cssMaxActive > 1 && h1.cssMaxActive <= 6, 'cssTree uses bounded concurrency <= 6 (got ' + h1.cssMaxActive + ')');

    // find_nodes: manual DFS early exit on name query, findAllWithCriteria on type query
    h1.resetVisited();
    const byName = (await h1.runCmd('find_nodes', { name: 'Item', limit: 3 })).value;
    assert.equal(byName.length, 3);
    assert.ok(h1.visitedInFind < 20, 'find_nodes name query with limit=3 stopped early (visited ' + h1.visitedInFind + ' of 2500)');
    h1.criteriaCalls.length = 0;
    const byType = (await h1.runCmd('find_nodes', { type: 'TEXT', limit: 1 })).value;
    assert.equal(byType.length, 1);
    assert.equal(h1.criteriaCalls.length, 1, 'find_nodes with type used findAllWithCriteria and stopped after page 1');
    assert.deepEqual([...h1.criteriaCalls[0].types], ['TEXT']);

    // Shared text/effect style formatting in get_tokens and resolve_tokens (0.1px lh rounding)
    h1.figma.getStyleByIdAsync = async id => {
      if (id === 'TS:1') return { type: 'TEXT', name: 'H1', fontName: { family: 'Inter', style: 'Bold' }, fontSize: 18, lineHeight: { unit: 'PIXELS', value: 22.5 } };
      if (id === 'ES:1') return { type: 'EFFECT', name: 'CardShadow', effects: [{ type: 'DROP_SHADOW' }] };
      return null;
    };
    h1.figma.getLocalTextStylesAsync = async () => [{ name: 'H1', fontName: { family: 'Inter', style: 'Bold' }, fontSize: 18, lineHeight: { unit: 'PIXELS', value: 22.5 } }];
    h1.figma.getLocalEffectStylesAsync = async () => [{ name: 'CardShadow', effects: [{ type: 'DROP_SHADOW' }] }];
    const resolvedTok = (await h1.runCmd('resolve_tokens', { styleIds: ['TS:1', 'ES:1'], varIds: [] })).value;
    const localTok = (await h1.runCmd('get_tokens', {})).value;
    assert.equal(resolvedTok.styles[0].value, 'Inter Bold 18 lh22.5px');
    assert.equal(localTok.styles.text[0].value, 'Inter Bold 18 lh22.5px');
    assert.equal(resolvedTok.styles[1].value, 'drop_shadow');
    assert.equal(localTok.styles.effect[0].value, 'drop_shadow');

    // B. End-to-end Hub + real ui.html + real code.js: kind=bin, byte-identical PNGs, chunked per-page listing with limit, export_png preview:false, follower binary RPC
    const hub = new Hub();
    const resultKinds = [];
    const origRoute = hub.route.bind(hub);
    hub.route = (req, res) => {
      if (req.method === 'POST' && req.url.startsWith('/result')) {
        const u = new URL(req.url, hub.base);
        resultKinds.push({ id: u.searchParams.get('id'), kind: u.searchParams.get('kind') });
      }
      return origRoute(req, res);
    };
    await hub.start();
    assert.equal(hub.role, 'leader');

    const live = createPluginHost(baseSpec());
    // Wire live plugin to real plugin/ui.html script talking to hub
    const uiScript = uiSrc.match(/<script>([\\s\\S]*?)<\\/script>/)[1]
      .replaceAll('http://localhost:__PORT__', () => hub.base)
      .replaceAll('__SECRET__', () => config.secret);
    const uiCtx = vm.createContext({
      document: { getElementById: () => ({ textContent: '' }) },
      parent: { postMessage: m => { if (m && m.pluginMessage) setTimeout(() => live.ui.onmessage?.(m.pluginMessage), 0); } },
      fetch, URLSearchParams, setTimeout, clearTimeout, encodeURIComponent, Uint8Array,
      Date, Math, String, Number, Object, Array, Promise, Error, JSON, console,
    });
    vm.runInContext(uiScript, uiCtx);
    live.figma.ui.postMessage = m => setTimeout(() => uiCtx.onmessage?.({ data: { pluginMessage: m } }), 0);
    live.figma.ui.postMessage({ type: 'info', file: 'PerfApp', key: 'PERFKEY', page: 'Main', v: '1' });
    for (let i = 0; i < 40 && !(await hub.status()).files.length; i++) await sleep(50);
    assert.equal((await hub.status()).files.length, 1, 'live plugin connected to hub');

    // Intercept hub.call to inspect chunked snapshot_list calls
    const listCalls = [];
    const origCall = hub.call.bind(hub);
    hub.call = (cmd, args, file, opts) => {
      if (cmd === 'snapshot_list') listCalls.push(args);
      return origCall(cmd, args, file, opts);
    };

    const workDir = path.join(${JSON.stringify(tmp)}, 'perf-snap');
    fs.mkdirSync(workDir, { recursive: true });
    const s1 = await snapshot(hub, { root: workDir, limit: 2, skipPattern: 'draft' });
    assert.equal(s1.created, 2);
    assert.equal(s1.pending, 2);
    assert.equal(listCalls.length, 3, '1 pagesOnly call + 2 per-page calls (skipped page not fetched)');
    assert.equal(listCalls[0].pagesOnly, true);
    assert.deepEqual(listCalls[1].pageIds, ['P:1']);
    assert.deepEqual(listCalls[2].pageIds, ['P:2']);

    const s2 = await snapshot(hub, { root: workDir, limit: 10, skipPattern: 'draft' });
    assert.equal(s2.created, 2);
    assert.equal(s2.unchanged, 2);
    assert.equal(s2.pending, 0);

    // Verify kind=bin was used for PNGs and files on disk are byte-identical to mock exportAsync output
    const binCount = resultKinds.filter(x => x.kind === 'bin').length;
    assert.ok(binCount >= 6, 'export_png_bytes (4) and export_section_overview (2) traveled as kind=bin (got ' + binCount + ')');
    const snapBase = path.join(workDir, '.figma', 'perfapp');
    const mSnap = JSON.parse(fs.readFileSync(path.join(snapBase, 'manifest.json'), 'utf8'));
    assert.equal(mSnap.screens['S:2'].section, 'Inner');
    assert.equal(mSnap.screens['S:2'].sectionId, 'SEC:inner');
    assert.ok(mSnap.screens['S:2'].dir.includes('/inner/inner-screen-S-2'));
    assert.ok(fs.readFileSync(path.join(snapBase, 'INDEX.md'), 'utf8').includes('### Section "Inner"'));
    const writtenScreenPng = fs.readFileSync(path.join(snapBase, mSnap.screens['S:1'].dir, 'screen.png'));
    const expectedScreenPng = Buffer.from(live.expectedPngs.get('S:1@SCALE:2'));
    assert.equal(Buffer.compare(writtenScreenPng, expectedScreenPng), 0, 'screen.png is byte-identical to mock exportAsync Uint8Array');
    const writtenOverviewPng = fs.readFileSync(path.join(snapBase, mSnap.sections['SEC:inner'].dir, '_overview.png'));
    const expectedOverviewPng = Buffer.from(live.expectedPngs.get('SEC:inner@SCALE:0.5'));
    assert.equal(Buffer.compare(writtenOverviewPng, expectedOverviewPng), 0, '_overview.png is byte-identical to mock exportAsync Uint8Array');

    // Follower binary RPC returns byte-identical Buffer
    const follower = new Hub();
    await follower.start();
    assert.equal(follower.role, 'follower');
    const fPng = (await follower.call('export_png_bytes', { nodeId: 'S:1', scale: 2 })).value;
    assert.ok(Buffer.isBuffer(fPng) && Buffer.compare(fPng, expectedScreenPng) === 0, 'follower receives binary Buffer byte-identical to exportAsync');
    follower.stop();

    // export_png with preview:false does not call exportAsync twice (on wide node SEC:outer 2000x1000 @2x = 4000x2000 > previewMax 1200)
    const tools = buildTools(hub);
    const exportPngTool = tools.find(t => t.name === 'export_png');
    live.exportCalls['SEC:outer'] = 0;
    await exportPngTool.run({ nodeId: 'SEC:outer', scale: 2, preview: false });
    assert.equal(live.exportCalls['SEC:outer'], 1, 'export_png with preview:false calls exportAsync only once');
    live.exportCalls['SEC:outer'] = 0;
    await exportPngTool.run({ nodeId: 'SEC:outer', scale: 2, preview: true });
    assert.equal(live.exportCalls['SEC:outer'], 2, 'export_png with preview:true calls exportAsync twice when over previewMax');

    hub.stop();
    console.log('PERF_OK');
    process.exit(0);
  `;
  const c = spawn('node', ['--input-type=module', '-e', perfScript], { env: { ...env, FIG_BRIDGE_PORT: String(portPerf) }, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const perfOk = perfCheck.code === 0 && perfCheck.out.includes('PERF_OK');
ok(perfOk, `sync hash, visual changes, memoized traversal, kind=bin PNGs, preview:false, find_nodes early exit, nested sections, per-page listing${perfOk ? '' : `: ${perfCheck.err || perfCheck.out}`}`);

const batchDCheck = await new Promise(res => {
  const batchDScript = `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import crypto from 'node:crypto';
    import fs from 'node:fs';
    import http from 'node:http';
    import net from 'node:net';
    import path from 'node:path';
    import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)};
    import { connectCdp, findRunningPids, singletonLockPid, waitForPlugin } from ${JSON.stringify(new URL('../server/figma-app.mjs', import.meta.url).href)};
    import { restImage, restNodes } from ${JSON.stringify(new URL('../server/rest.mjs', import.meta.url).href)};
    import { buildTools } from ${JSON.stringify(new URL('../server/tools.mjs', import.meta.url).href)};

    // 1. waitForPlugin with title '' and exactly one new client, plus allowMultiple / matchSubstring
    {
      let pollCount = 0;
      const stub = {
        async status() {
          pollCount++;
          if (pollCount === 1) return { files: [{ file: 'Old', since: 50 }] };
          return { files: [{ file: 'Old', since: 50 }, { file: 'NewApp', since: 200 }] };
        },
      };
      const matched = await waitForPlugin(stub, '', 2, null, 100);
      assert.equal(matched, 'NewApp', 'waitForPlugin with title "" picks the single new client');

      const twoNew = { async status() { return { files: [{ file: 'A', since: 200 }, { file: 'B', since: 200 }] }; } };
      await assert.rejects(waitForPlugin(twoNew, '', 0, null, 100), /did not connect/, 'waitForPlugin with title "" rejects when >1 new clients');
      const multi = await waitForPlugin(twoNew, '', 0, null, 0, { allowMultiple: true });
      assert.equal(multi, 'A', 'waitForPlugin allowMultiple accepts >=1 client');

      let subCount = 0;
      const subStub = {
        async status() {
          subCount++;
          return subCount === 1
            ? { files: [{ file: 'WrongFile', since: 10 }] }
            : { files: [{ file: 'WrongFile', since: 10 }, { file: 'Target App', since: 20 }] };
        },
      };
      const picked = await waitForPlugin(subStub, 'target', 2, null, 0, { matchSubstring: true });
      assert.equal(picked, 'Target App', 'waitForPlugin honors --file filter over unrelated connected files');
    }

    // 2. connectCdp timeouts and close() rejection (Node 22+ WebSocket)
    if (typeof WebSocket === 'function') {
      const tcp = net.createServer(sock => sock.on('error', () => {}));
      await new Promise(r => tcp.listen(0, '127.0.0.1', r));
      const { port: tcpPort } = tcp.address();
      const t0 = Date.now();
      await assert.rejects(
        connectCdp('ws://127.0.0.1:' + tcpPort + '/devtools/page/1', { openTimeoutMs: 120 }),
        /timed out/,
      );
      assert.ok(Date.now() - t0 < 2000, 'connectCdp open timeout fails fast against silent TCP server');
      tcp.close();

      // Minimal WebSocket handshake server that never answers CDP send()
      const wsSockets = new Set();
      const wsSrv = http.createServer();
      wsSrv.on('upgrade', (req, sock) => {
        wsSockets.add(sock);
        sock.on('close', () => wsSockets.delete(sock));
        const key = req.headers['sec-websocket-key'];
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
      });
      await new Promise(r => wsSrv.listen(0, '127.0.0.1', r));
      const { port: wsPort } = wsSrv.address();
      const cdp = await connectCdp('ws://127.0.0.1:' + wsPort + '/devtools/page/1', { deadline: Date.now() + 150, sendTimeoutMs: 150 });
      await assert.rejects(cdp.send('Runtime.evaluate', {}), /timed out/, 'cdp.send times out against remaining deadline');
      cdp.close();

      const cdp2 = await connectCdp('ws://127.0.0.1:' + wsPort + '/devtools/page/1', { deadline: Date.now() + 5000 });
      const pendingCall = cdp2.send('Runtime.evaluate', {});
      cdp2.close();
      await assert.rejects(pendingCall, /closed/, 'cdp.close() rejects pending calls');
      for (const s of wsSockets) s.destroy();
      wsSrv.close();
    }

    // 3. Running-app detection: /proc/<pid>/exe (deleted) and SingletonLock
    {
      const tmpApp = path.join(${JSON.stringify(tmp)}, 'app-detect');
      const fakeBin = path.join(tmpApp, 'figma-linux-next');
      const procDir = path.join(tmpApp, 'proc');
      fs.mkdirSync(path.join(procDir, '4321'), { recursive: true });
      fs.writeFileSync(fakeBin, '');
      const realBin = fs.realpathSync(fakeBin);
      const lockPath = path.join(tmpApp, 'SingletonLock');
      const pids = findRunningPids(fakeBin, {
        procDir,
        lockPath,
        readlink: p => {
          if (p.endsWith('SingletonLock')) return 'my-host-9876';
          if (p.includes('4321')) return realBin + ' (deleted)';
          throw new Error('ENOENT');
        },
        isAlive: pid => pid === 9876,
      });
      assert.deepEqual(pids.sort((a, b) => a - b), [4321, 9876]);
      assert.equal(singletonLockPid(lockPath, { readlink: () => 'host-999999', isAlive: () => false }), null);
    }

    // 4. buildTools per-instance dedupe scope and rest_get_nodes nodeId schema
    {
      const stub = {
        role: 'leader',
        async call(cmd) {
          if (cmd === 'get_tokens') return { value: { collections: [], styles: { color: [], text: [], effect: [] } }, client: { id: 'c1', file: 'Same' } };
          return { value: null };
        },
      };
      const tA = buildTools(stub);
      const tB = buildTools(stub);
      const rA = await tA.find(t => t.name === 'get_tokens').run({});
      const rB = await tB.find(t => t.name === 'get_tokens').run({});
      assert.ok(!rA.content[0].text.startsWith('(same as') && !rB.content[0].text.startsWith('(same as'), 'lastSent scoped per buildTools call');
      const rNodes = tA.find(t => t.name === 'rest_get_nodes');
      assert.ok(Boolean(rNodes?.inputSchema?.properties?.nodeId), 'rest_get_nodes declares nodeId in inputSchema');
    }

    // 5. Corrupt REST cache JSON -> miss, and S3 image download error distinct from api.figma.com/token
    {
      const target = '/files/KCORRUPT/nodes?ids=1%3A1';
      const cacheDir = path.join(config.home, 'rest-cache');
      fs.mkdirSync(cacheDir, { recursive: true });
      const cacheFile = path.join(cacheDir, crypto.createHash('sha1').update(target).digest('hex') + '.json');
      fs.writeFileSync(cacheFile, '{broken json');
      let fetches = 0;
      const realFetch = globalThis.fetch;
      globalThis.fetch = async url => {
        fetches++;
        if (String(url).includes('/files/KCORRUPT/nodes')) {
          return { ok: true, status: 200, json: async () => ({ nodes: { '1:1': { document: { id: '1:1', name: 'Box', type: 'FRAME' } } } }) };
        }
        if (String(url).includes('/images/KIMG')) {
          return { ok: true, status: 200, json: async () => ({ images: { '1:1': 'https://s3.example.com/signed.png' } }) };
        }
        if (String(url).startsWith('https://s3.example.com/')) {
          return { ok: false, status: 403, text: async () => 'AccessDenied' };
        }
        throw new Error('unexpected url: ' + url);
      };
      try {
        const res = await restNodes('KCORRUPT', ['1:1']);
        assert.equal(res.cached, false, 'corrupt REST cache JSON treated as miss');
        assert.equal(fetches, 1);
        assert.equal(res.data.nodes['1:1'].document.name, 'Box');

        await assert.rejects(
          restImage('KIMG', '1:1', 2),
          err => err.message.includes('image download failed (403)') && !err.message.includes('FIGMA_TOKEN') && !err.message.includes('api.figma.com'),
          'S3 403 reports image download error instead of token/API error',
        );
      } finally {
        globalThis.fetch = realFetch;
      }
    }

    // 6. tools/measure.mjs & tools/render-html.mjs fixes with mock playwright
    {
      const toolsTestDir = path.join(${JSON.stringify(tmp)}, 'tools-test');
      const pwDir = path.join(toolsTestDir, 'node_modules', 'playwright');
      fs.mkdirSync(pwDir, { recursive: true });
      fs.copyFileSync(${JSON.stringify(path.join(root, 'tools/measure.mjs'))}, path.join(toolsTestDir, 'measure.mjs'));
      fs.copyFileSync(${JSON.stringify(path.join(root, 'tools/render-html.mjs'))}, path.join(toolsTestDir, 'render-html.mjs'));
      const logFile = path.join(toolsTestDir, 'pw-log.json');
      fs.writeFileSync(path.join(pwDir, 'package.json'), JSON.stringify({ type: 'module', main: 'index.mjs' }));
      fs.writeFileSync(path.join(pwDir, 'index.mjs'), \`
        import fs from 'node:fs';
        const logPath = \${JSON.stringify(logFile)};
        const record = entry => {
          const cur = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
          cur.push(entry);
          fs.writeFileSync(logPath, JSON.stringify(cur));
        };
        export const chromium = {
          async launch() {
            return {
              async newPage() {
                return {
                  async goto(url) {
                    record({ event: 'goto', url });
                    if (process.env.MOCK_GOTO_FAIL) throw new Error('boom goto');
                  },
                  async evaluate(fn, sel) {
                    if (String(fn).includes('fonts.ready')) return;
                    const makeEl = (text, color, top) => ({
                      childNodes: [{ nodeType: 3, textContent: text }],
                      getBoundingClientRect: () => ({ x: 0, y: top, width: 50, height: 20 }),
                      _color: color,
                    });
                    const els = [makeEl('SrgbLabel', 'color(srgb 0.2 0.3 0.4)', 0), makeEl('RgbaLabel', 'rgba(17, 34, 51, 0.5)', 20)];
                    globalThis.document = { body: { getBoundingClientRect: () => ({ x: 0, y: 0 }), querySelectorAll: () => els }, querySelector: () => null };
                    globalThis.getComputedStyle = el => ({ visibility: 'visible', display: 'block', fontSize: '12px', fontWeight: '400', fontFamily: 'Inter', color: el._color });
                    return fn(sel);
                  },
                  locator() { return { first() { return { async screenshot() { throw new Error('boom shot'); } }; } }; },
                };
              },
              async close() { record({ event: 'close' }); },
            };
          },
        };
      \`);

      const hashDir = path.join(toolsTestDir, 'dir#1');
      fs.mkdirSync(hashDir, { recursive: true });
      const htmlPath = path.join(hashDir, 'page.html');
      fs.writeFileSync(htmlPath, '<div>hi</div>');
      const figmaJson = path.join(toolsTestDir, 'rest.json');
      fs.writeFileSync(figmaJson, JSON.stringify({
        document: {
          id: '1:1', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
          children: [
            { id: '1:2', type: 'TEXT', characters: 'SrgbLabel', absoluteBoundingBox: { x: 0, y: 0, width: 50, height: 20 }, fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }], style: { fontSize: 12, fontWeight: 400, fontFamily: 'Inter' } },
            { id: '1:3', type: 'TEXT', characters: 'RgbaLabel', absoluteBoundingBox: { x: 0, y: 20, width: 50, height: 20 }, fills: [{ type: 'SOLID', color: { r: 0.0667, g: 0.1333, b: 0.2 } }], style: { fontSize: 12, fontWeight: 400, fontFamily: 'Inter' } },
            { id: '1:4', type: 'TEXT', characters: 'NoBox' },
          ],
        },
      }));

      const runTool = (script, toolArgs, extraEnv = {}) => new Promise(resolve => {
        const c = spawn('node', [path.join(toolsTestDir, script), ...toolArgs], { env: { ...process.env, ...extraEnv } });
        let out = '', err = '';
        c.stdout.on('data', d => out += d);
        c.stderr.on('data', d => err += d);
        c.on('close', code => resolve({ code, out, err }));
      });

      const mRes = await runTool('measure.mjs', ['--figma', figmaJson, '--page', htmlPath, '--threshold', '0', '--json']);
      assert.equal(mRes.code, 0, 'measure.mjs succeeds with missing child absoluteBoundingBox: ' + mRes.err);
      const mOut = JSON.parse(mRes.out);
      assert.equal(mOut.threshold, 0, 'measure.mjs respects --threshold 0');
      assert.equal(mOut.rows[0].issue, null, 'hex() ignores color(srgb ...) without bogus color mismatch');
      assert.equal(mOut.rows[1].issue, null, 'hex() parses rgba(...) accurately');
      let logs = JSON.parse(fs.readFileSync(logFile, 'utf8'));
      assert.ok(logs[0].url.includes('dir%231/page.html'), 'measure.mjs encodes # via pathToFileURL');
      assert.ok(logs.some(l => l.event === 'close'), 'measure.mjs closes browser');

      fs.rmSync(logFile, { force: true });
      const noRootJson = path.join(toolsTestDir, 'no-root-box.json');
      fs.writeFileSync(noRootJson, JSON.stringify({ document: { id: '1:1', type: 'FRAME', children: [] } }));
      const noRootRes = await runTool('measure.mjs', ['--figma', noRootJson, '--page', htmlPath]);
      assert.notEqual(noRootRes.code, 0);
      assert.ok(noRootRes.err.includes('absoluteBoundingBox'), 'measure.mjs rejects root node missing absoluteBoundingBox');
      assert.ok(!fs.existsSync(logFile), 'measure.mjs rejects missing root box before launching browser');

      fs.rmSync(logFile, { force: true });
      const rRes = await runTool('render-html.mjs', [htmlPath, path.join(toolsTestDir, 'out.png')]);
      assert.notEqual(rRes.code, 0);
      logs = JSON.parse(fs.readFileSync(logFile, 'utf8'));
      assert.ok(logs[0].url.includes('dir%231/page.html'), 'render-html.mjs encodes # via pathToFileURL');
      assert.ok(logs.some(l => l.event === 'close'), 'render-html.mjs closes browser in finally on error');
    }

    console.log('BATCHD_OK');
    process.exit(0);
  `;
  const c = spawn('node', ['--input-type=module', '-e', batchDScript], { env: { ...env, FIGMA_TOKEN: 'test-token' }, cwd: proj });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const batchDOk = batchDCheck.code === 0 && batchDCheck.out.includes('BATCHD_OK');
ok(batchDOk, `open helpers, dedupe scope, rest corrupt cache/S3 errors, and fidelity tools${batchDOk ? '' : `: ${batchDCheck.err || batchDCheck.out}`}`);

const portHandoff = await freePort();
const portHandoffBusy = await freePort();
const portHealthChk = await freePort();
const brief12Check = await new Promise(res => {
  const brief12Script = `
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import crypto from 'node:crypto';
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { config } from ${JSON.stringify(new URL('../server/config.mjs', import.meta.url).href)};
    import {
      detectViewOnly, findDevtoolsPort, findDevtoolsPortInfo, findRunningPids, formatCopyAge,
      groupOpenUrls, openFigmaFile, openFigmaFiles, resolveUserDataDir,
    } from ${JSON.stringify(new URL('../server/figma-app.mjs', import.meta.url).href)};
    import { h, fakePage } from ${JSON.stringify(new URL('./fake-dom.mjs', import.meta.url).href)};
    import { readCopies, recordCopy, findRecordedCopy } from ${JSON.stringify(new URL('../server/files.mjs', import.meta.url).href)};
    import { compareVersions, Hub } from ${JSON.stringify(new URL('../server/hub.mjs', import.meta.url).href)};
    import { snapshot } from ${JSON.stringify(new URL('../server/snapshot.mjs', import.meta.url).href)};
    import { buildTools } from ${JSON.stringify(new URL('../server/tools.mjs', import.meta.url).href)};

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const workRoot = path.join(${JSON.stringify(tmp)}, 'brief12');
    fs.mkdirSync(workRoot, { recursive: true });

    // 1. userDataDir resolution & snap process matching (fake /proc + fake home)
    {
      const fakeHome = path.join(workRoot, 'home-dirs');
      const nativeDir = path.join(fakeHome, '.config', 'figma-linux-next');
      const xdgRoot = path.join(fakeHome, 'xdg');
      const xdgDir = path.join(xdgRoot, 'figma-linux-next');
      const snapDir = path.join(fakeHome, 'snap', 'figma-linux-next', 'current', '.config', 'figma-linux-next');
      const flatpakDir = path.join(fakeHome, '.var', 'app', 'io.github.example.FigmaNext', 'config', 'figma-linux-next');
      fs.mkdirSync(nativeDir, { recursive: true });
      fs.mkdirSync(snapDir, { recursive: true });
      fs.mkdirSync(flatpakDir, { recursive: true });

      const snapProc = path.join(workRoot, 'proc-snap');
      fs.mkdirSync(path.join(snapProc, '1111'), { recursive: true });
      fs.mkdirSync(path.join(snapProc, '2222'), { recursive: true });
      fs.mkdirSync(path.join(snapProc, '3333'), { recursive: true });
      fs.writeFileSync(path.join(snapProc, '1111', 'cmdline'), '/snap/figma-linux-next/42/app/figma-linux-next\\0--enable-features=UseOzonePlatform\\0');
      fs.writeFileSync(path.join(snapProc, '2222', 'cmdline'), 'snap\\0run\\0other-app\\0');
      fs.writeFileSync(path.join(snapProc, '3333', 'cmdline'), '/snap/other-snap/9/bin/other\\0');

      const snapReadlink = p => {
        const s = p.replace(/\\\\/g, '/');
        if (s.endsWith('/1111/exe')) return '/snap/figma-linux-next/42/app/figma-linux-next';
        if (s.endsWith('/2222/exe')) return '/usr/bin/snap';
        if (s.endsWith('/3333/exe')) return '/snap/other-snap/9/bin/other';
        throw new Error('ENOENT');
      };
      const snapRealpath = p => {
        if (p.replace(/\\\\/g, '/') === '/snap/bin/figma-linux-next') return '/usr/bin/snap';
        throw new Error('ENOENT');
      };

      const pidsSnap = findRunningPids('/snap/bin/figma-linux-next', {
        procDir: snapProc,
        homeDir: fakeHome,
        readlink: snapReadlink,
        realpath: snapRealpath,
        exists: p => p.replace(/\\\\/g, '/') === '/snap/bin/figma-linux-next',
      });
      assert.deepEqual(pidsSnap, [1111], 'snap wrapper matches /snap/figma-linux-next/* and excludes /usr/bin/snap and other snaps');

      const resSnap = resolveUserDataDir('/snap/bin/figma-linux-next', {
        procDir: snapProc,
        homeDir: fakeHome,
        readlink: snapReadlink,
        realpath: snapRealpath,
        exists: p => p.replace(/\\\\/g, '/') === '/snap/bin/figma-linux-next',
      });
      assert.equal(resSnap.dir, snapDir, 'snap binary/exe resolves to ~/snap/figma-linux-next/current/.config/figma-linux-next');
      assert.equal(resSnap.source, 'snap');

      // cmdline --user-data-dir= overrides install type
      const cmdProc = path.join(workRoot, 'proc-cmd');
      fs.mkdirSync(path.join(cmdProc, '1112'), { recursive: true });
      fs.writeFileSync(path.join(cmdProc, '1112', 'cmdline'), '/snap/figma-linux-next/42/app/figma-linux-next\\0--user-data-dir=/tmp/from-cmdline\\0');
      const resCmd = resolveUserDataDir('/snap/bin/figma-linux-next', {
        procDir: cmdProc,
        homeDir: fakeHome,
        readlink: p => (p.replace(/\\\\/g, '/').endsWith('/1112/exe') ? '/snap/figma-linux-next/42/app/figma-linux-next' : (() => { throw new Error('ENOENT'); })()),
        realpath: snapRealpath,
        exists: p => p.replace(/\\\\/g, '/') === '/snap/bin/figma-linux-next',
      });
      assert.equal(resCmd.dir, '/tmp/from-cmdline', '--user-data-dir= in /proc/<pid>/cmdline overrides install type');
      assert.equal(resCmd.source, 'cmdline');

      // config override wins over cmdline & install type
      const resCfg = resolveUserDataDir('/snap/bin/figma-linux-next', {
        procDir: cmdProc,
        homeDir: fakeHome,
        userDataDir: '~/custom-data',
      });
      assert.equal(resCfg.dir, path.join(fakeHome, 'custom-data'), 'open.userDataDir wins over cmdline and install type');
      assert.equal(resCfg.source, 'config');

      // flatpak resolution
      const resFlatpak = resolveUserDataDir('/var/lib/flatpak/exports/bin/io.github.example.FigmaNext', {
        procDir: path.join(workRoot, 'empty-proc'),
        homeDir: fakeHome,
        realpath: () => '/usr/bin/bwrap',
        exists: p => p.replace(/\\\\/g, '/').includes('flatpak'),
      });
      assert.equal(resFlatpak.dir, flatpakDir, 'flatpak binary resolves to ~/.var/app/<app-id>/config/figma-linux-next');
      assert.equal(resFlatpak.source, 'flatpak');

      // native resolution with and without XDG_CONFIG_HOME
      const resXdg = resolveUserDataDir('/usr/bin/figma-linux-next', {
        procDir: path.join(workRoot, 'empty-proc'),
        homeDir: fakeHome,
        xdgConfigHome: xdgRoot,
        realpath: p => p,
        exists: () => true,
      });
      assert.equal(resXdg.dir, xdgDir, 'native respects XDG_CONFIG_HOME');

      // last-resort recent DevToolsActivePort (native stale vs snap recent)
      const staleNativePort = path.join(nativeDir, 'DevToolsActivePort');
      const freshSnapPort = path.join(snapDir, 'DevToolsActivePort');
      fs.writeFileSync(staleNativePort, '9999\\n');
      const oldDate = new Date(Date.now() - 5 * 24 * 3600 * 1000);
      fs.utimesSync(staleNativePort, oldDate, oldDate);
      fs.writeFileSync(freshSnapPort, '9222\\n');
      const resRecent = resolveUserDataDir('unknown-wrapper', {
        procDir: path.join(workRoot, 'empty-proc'),
        homeDir: fakeHome,
        pathEnv: '',
      });
      assert.equal(resRecent.dir, snapDir, 'last resort picks candidate with recent DevToolsActivePort');
      assert.equal(resRecent.source, 'recent-port');

      // findDevtoolsPort validates via GET /json/version and skips stale ports
      const cdpSrv = http.createServer((req, res) => {
        if (req.url === '/json/version') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Browser: 'Chrome/120.0' }));
          return;
        }
        res.writeHead(404); res.end();
      });
      await new Promise(r => cdpSrv.listen(0, '127.0.0.1', r));
      const liveCdpPort = cdpSrv.address().port;
      fs.writeFileSync(staleNativePort, '1\\n');
      fs.writeFileSync(freshSnapPort, liveCdpPort + '\\n');
      const foundPort = await findDevtoolsPort({
        binary: 'unknown-wrapper',
        procDir: path.join(workRoot, 'empty-proc'),
        homeDir: fakeHome,
        pathEnv: '',
      });
      assert.equal(foundPort, liveCdpPort, 'findDevtoolsPort validates port with /json/version and skips stale file');
      cdpSrv.close();
      const portInfoMissing = await findDevtoolsPortInfo({
        binary: 'unknown-wrapper',
        procDir: path.join(workRoot, 'empty-proc'),
        homeDir: fakeHome,
        pathEnv: '',
        readFile: () => { throw new Error('ENOENT'); },
      });
      assert.equal(portInfoMissing.port, null);
      assert.ok(
        portInfoMissing.checked.some(p => p.includes('.config'))
        && portInfoMissing.checked.some(p => p.includes('snap'))
        && portInfoMissing.checked.some(p => p.includes('.var')),
        'findDevtoolsPortInfo records all candidate DevToolsActivePort paths checked',
      );
    }

    // 2. Duplicate view-only flow, copies.json reuse/fresh, node-id preservation, snapshot copy folder & INDEX header
    if (typeof WebSocket === 'function') {
      const copiesFile = path.join(workRoot, 'copies.json');
      const probeSeq = values => { let i = 0; return { calls: () => i, send: async () => ({ result: { value: values[Math.min(i++, values.length - 1)] } }) }; };
      assert.equal(await detectViewOnly(probeSeq(['view'])), true);
      assert.equal(await detectViewOnly(probeSeq(['edit'])), false);
      const slowView = probeSeq(['', '', '', 'view']);
      assert.equal(await detectViewOnly(slowView, { waitMs: 2000, intervalMs: 10 }), true, 'view-only marker that appears late is still detected');
      assert.equal(slowView.calls(), 4);
      const loading = probeSeq(['']);
      assert.equal(await detectViewOnly(loading, { waitMs: 100, intervalMs: 10 }), false, 'no marker until timeout means editable');
      assert.ok(loading.calls() > 1, 'probe polls until timeout');
      assert.ok(formatCopyAge(new Date(Date.now() - 7200_000).toISOString()).includes('2h'));

      let copyCounter = 0;
      let modeScenario = 'view-only'; // 'view-only' | 'late-view' | 'late-after-plugin' | 'fallback-10s' | 'no-permission' | 'editable'
      let probeCalls = 0;
      let pluginTried = false;
      let targets = [];
      const sentTexts = [];
      let clientSeq = 0;
      let statusClients = [];
      let pickerLevels = null;
      let pickerAt = -1;
      let pickerStuck = false;
      let pickerClosed = 0;
      let pickedLabels = [];
      let pickerPage = null;
      let pickerModal = null;
      let pickerWrapper = null;
      let mouseClicks = 0;
      const pushCopy = () => {
        copyCounter++;
        const ck = 'COPYKEY' + copyCounter;
        targets.push({
          id: 't-copy-' + copyCounter,
          type: 'page',
          title: 'Orig File (Copy) – Figma',
          url: 'https://www.figma.com/design/' + ck + '/Orig-File-Copy',
          webSocketDebuggerUrl: 'ws://127.0.0.1:' + cdpPort + '/devtools/page/copy' + copyCounter,
        });
      };

      const cdpHttp = http.createServer((req, res) => {
        if (req.url === '/json/list') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(targets));
          return;
        }
        res.writeHead(404); res.end();
      });
      cdpHttp.on('upgrade', (req, sock) => {
        const key = req.headers['sec-websocket-key'];
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
        let buf = Buffer.alloc(0);
        const sendFrame = obj => {
          const payload = Buffer.from(JSON.stringify(obj), 'utf8');
          const hdr = payload.length < 126
            ? Buffer.from([0x81, payload.length])
            : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
          sock.write(Buffer.concat([hdr, payload]));
        };
        sock.on('data', chunk => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const opcode = buf[0] & 0x0f;
            const len0 = buf[1] & 0x7f;
            let off = 2;
            let len = len0;
            if (len0 === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            const masked = (buf[1] & 0x80) !== 0;
            const need = off + (masked ? 4 : 0) + len;
            if (buf.length < need) return;
            const mask = masked ? buf.subarray(off, off + 4) : null;
            const raw = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
            buf = buf.subarray(need);
            if (masked) for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % 4];
            if (opcode === 0x08) continue;
            let msg;
            try { msg = JSON.parse(raw.toString('utf8')); } catch { continue; }
            if (msg.method === 'Runtime.evaluate') {
              const expr = String(msg.params?.expression || '');
              let value = {};
              if (expr.includes('document.readyState')) {
                const targetUrl = req.url.includes('copy') ? (targets.find(t => t.id.startsWith('t-copy'))?.url || '') : (targets[0]?.url || '');
                const targetTitle = req.url.includes('copy') ? 'Orig File (Copy) – Figma' : 'Orig File – Figma';
                value = { ready: 'complete', hasCanvas: true, url: targetUrl, title: targetTitle };
              } else if (expr.includes('ask-to-edit')) {
                probeCalls++;
                if (modeScenario === 'late-view') value = probeCalls > 3 ? 'view' : '';
                else if (modeScenario === 'late-after-plugin') value = pluginTried ? 'view' : '';
                else value = modeScenario === 'view-only' || modeScenario === 'no-permission' ? 'view' : 'edit';
              } else if (expr.includes('where do you want your duplicate') && pickerPage) {
                value = pickerPage.evaluate(expr);
              } else if (expr.includes('where do you want your duplicate')) {
                value = pickerAt < 0 ? null : {
                  found: true,
                  title: pickerAt === 0 ? 'Where do you want your duplicate?' : 'Choose a location',
                  match: pickerAt === 0,
                  options: pickerLevels[pickerAt].map((label, i) => ({ label, x: 100, y: 100 + i * 40 })),
                  cancel: { x: 100, y: 20 },
                };
              } else if (expr.includes('duplicate to your drafts')) {
                value = modeScenario === 'no-permission' ? { seen: true, available: false } : { seen: true, available: true };
              }
              sendFrame({ id: msg.id, result: { result: { value } } });
            } else if (msg.method === 'Input.insertText') {
              sentTexts.push(msg.params?.text);
              sendFrame({ id: msg.id, result: {} });
            } else if (msg.method === 'Input.dispatchKeyEvent') {
              const lastText = sentTexts[sentTexts.length - 1];
              if (msg.params?.type === 'keyUp' && msg.params?.key === 'Enter') {
                if (lastText === 'Duplicate to your drafts' && modeScenario !== 'no-permission') {
                  if (pickerPage) { if (pickerModal) pickerWrapper.append(pickerModal); }
                  else if (pickerLevels) pickerAt = 0;
                  else pushCopy();
                } else if (lastText === 'fig-bridge') {
                  const isCopy = req.url.includes('copy');
                  if (!isCopy) pluginTried = true;
                  if (isCopy || modeScenario === 'editable') {
                    statusClients.push({
                      id: 'cli-' + (++clientSeq),
                      file: isCopy ? 'Orig File (Copy)' : 'Orig File',
                      page: 'Page 1',
                      since: Date.now() + 10,
                    });
                  }
                }
              }
              if (msg.params?.type === 'keyUp' && msg.params?.key === 'Escape' && pickerAt >= 0) { pickerAt = -1; pickerClosed++; }
              if (msg.params?.type === 'keyUp' && msg.params?.key === 'Escape' && pickerModal?.parentElement) { pickerModal.remove(); pickerClosed++; }
              sendFrame({ id: msg.id, result: {} });
            } else if (msg.method === 'Input.dispatchMouseEvent') {
              if (msg.params?.type === 'mouseReleased' && pickerPage) {
                mouseClicks++;
                const hit = pickerPage.elementAt(msg.params.x, msg.params.y);
                if (hit) pickedLabels.push(hit.innerText);
                if (hit && pickerModal?.contains(hit) && hit.innerText === "Pedro's team") { pickerModal.remove(); pushCopy(); }
              }
              if (msg.params?.type === 'mouseReleased' && pickerAt >= 0) {
                if (msg.params.y === 20) { pickerAt = -1; pickerClosed++; }
                else if (!pickerStuck) {
                  pickedLabels.push(pickerLevels[pickerAt][(msg.params.y - 100) / 40]);
                  pickerAt++;
                  if (pickerAt >= pickerLevels.length) { pickerAt = -1; pushCopy(); }
                }
              }
              sendFrame({ id: msg.id, result: {} });
            } else {
              sendFrame({ id: msg.id, result: {} });
            }
          }
        });
      });
      await new Promise(r => cdpHttp.listen(0, '127.0.0.1', r));
      const cdpPort = cdpHttp.address().port;

      const stubHub = {
        role: 'leader',
        async status() { return { role: 'leader', files: statusClients }; },
      };

      const resetTargets = (origKey = 'ORIGKEY1') => {
        targets = [{
          id: 't-orig',
          type: 'page',
          title: 'Orig File – Figma',
          url: 'https://www.figma.com/design/' + origKey + '/Orig-File',
          webSocketDebuggerUrl: 'ws://127.0.0.1:' + cdpPort + '/devtools/page/orig',
        }];
      };

      const deps = {
        skipPlatformCheck: true,
        copiesFile,
        viewOnlyWaitSec: 0,
        viewOnlyProbe: { waitMs: 300, intervalMs: 20 },
        dupWaitMs: 3000,
        launch: async ({ url }) => {
          if (url.includes('COPYKEY')) {
            const m = url.match(/design\\/([^/]+)/);
            if (!targets.some(t => t.url.includes(m[1]))) {
              targets.push({
                id: 't-copy-reopen-' + m[1],
                type: 'page',
                title: 'Orig File (Copy) – Figma',
                url,
                webSocketDebuggerUrl: 'ws://127.0.0.1:' + cdpPort + '/devtools/page/copy-reopen',
              });
            }
          }
          return cdpPort;
        },
      };

      // 2a. View-only signal triggers duplication, keeps node-id, writes copies.json atomically
      resetTargets('ORIGKEY1');
      modeScenario = 'view-only';
      const dup1 = await openFigmaFile(stubHub, {
        url: 'https://www.figma.com/design/ORIGKEY1/Orig-File?node-id=10-20',
        duplicate: 'auto',
        _deps: deps,
      });
      assert.equal(dup1.duplicated, true);
      assert.equal(dup1.reusedCopy, false);
      assert.equal(dup1.key, 'COPYKEY1');
      assert.ok(dup1.url.includes('COPYKEY1') && dup1.url.includes('node-id=10-20'), 'copy URL keeps original node-id');
      const savedCopies1 = readCopies(copiesFile);
      assert.equal(savedCopies1.ORIGKEY1.copyKey, 'COPYKEY1');
      assert.equal(savedCopies1.ORIGKEY1.originalName, 'Orig File');
      assert.equal(fs.readdirSync(workRoot).filter(f => f.endsWith('.tmp')).length, 0, 'copies.json atomic write leaves no .tmp');

      // 2b. Reopening same original reuses copy from copies.json and reports age
      targets = [];
      const dupReuse = await openFigmaFile(stubHub, {
        url: 'https://www.figma.com/design/ORIGKEY1/Orig-File?node-id=99-88',
        duplicate: 'auto',
        _deps: deps,
      });
      assert.equal(dupReuse.reusedCopy, true);
      assert.equal(dupReuse.key, 'COPYKEY1');
      assert.ok(dupReuse.url.includes('node-id=99-88'), 'reused copy keeps new node-id');
      assert.ok(dupReuse.copyAge && dupReuse.copyAge.endsWith('ago'), 'reused copy returns age');

      // 2c. freshCopy duplicates again and updates copies.json
      resetTargets('ORIGKEY1');
      const dupFresh = await openFigmaFile(stubHub, {
        url: 'https://www.figma.com/design/ORIGKEY1/Orig-File?node-id=1-2',
        duplicate: 'auto',
        freshCopy: true,
        _deps: deps,
      });
      assert.equal(dupFresh.reusedCopy, false);
      assert.equal(dupFresh.key, 'COPYKEY2');
      assert.equal(readCopies(copiesFile).ORIGKEY1.copyKey, 'COPYKEY2');

      // 2d. Not detected as view-only and plugin does not connect: no copy, error suggests --duplicate
      resetTargets('ORIGKEY2');
      modeScenario = 'fallback-10s';
      await assert.rejects(
        openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGKEY2/Orig-File', duplicate: 'auto', _deps: deps }),
        /--duplicate/,
      );
      assert.equal(readCopies(copiesFile).ORIGKEY2, undefined);

      // 2e. No-permission / unavailable Duplicate command fails clearly
      resetTargets('ORIGKEY3');
      modeScenario = 'no-permission';
      await assert.rejects(
        openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGKEY3/Orig-File', duplicate: true, _deps: deps }),
        /Duplicate to your drafts.*unavailable/i,
      );

      // 2e2. duplicate: false & devMode: true never duplicate even if view-only
      resetTargets('ORIGKEY1');
      modeScenario = 'editable';
      const noDup = await openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGKEY1/Orig-File', duplicate: false, _deps: deps });
      assert.equal(noDup.duplicated, false);
      assert.equal(noDup.key, 'ORIGKEY1');
      const devModeNoDup = await openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGKEY1/Orig-File', duplicate: 'auto', devMode: true, _deps: deps });
      assert.equal(devModeNoDup.duplicated, false);
      assert.equal(devModeNoDup.key, 'ORIGKEY1');

      // 2g. "Ask to edit" renders a few polls after the canvas: still duplicated
      resetTargets('ORIGLATE1');
      modeScenario = 'late-view';
      probeCalls = 0;
      const lateDup = await openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGLATE1/Orig-File', duplicate: 'auto', _deps: deps });
      assert.equal(lateDup.duplicated, true, 'late view-only marker duplicates');
      assert.ok(probeCalls >= 4, 'probe polled until the marker appeared');
      assert.ok(readCopies(copiesFile).ORIGLATE1?.copyKey, 'late view-only copy recorded');

      // 2h. Editable toolbar: auto never duplicates
      resetTargets('ORIGEDIT1');
      modeScenario = 'editable';
      const editAuto = await openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGEDIT1/Orig-File', duplicate: 'auto', _deps: deps });
      assert.equal(editAuto.duplicated, false, 'editable file is not duplicated');
      assert.equal(editAuto.key, 'ORIGEDIT1');
      assert.equal(readCopies(copiesFile).ORIGEDIT1, undefined);

      // 2i. Marker only appears after the probe timed out: the plugin-timeout path re-checks and duplicates
      resetTargets('ORIGLATE2');
      modeScenario = 'late-after-plugin';
      pluginTried = false;
      const lateDup2 = await openFigmaFile(stubHub, { url: 'https://www.figma.com/design/ORIGLATE2/Orig-File', duplicate: 'auto', _deps: deps });
      assert.equal(lateDup2.duplicated, true, 're-check after plugin timeout duplicates');
      assert.ok(readCopies(copiesFile).ORIGLATE2?.copyKey, 're-check copy recorded');

      // 2j. "Where do you want your duplicate?" picker: one team, then a second drafts/project level
      const openPick = (origKey, team) => {
        resetTargets(origKey);
        pickedLabels = [];
        pickerClosed = 0;
        return openFigmaFile(stubHub, { url: 'https://www.figma.com/design/' + origKey + '/Orig-File', duplicate: true, duplicateTeam: team, _deps: deps });
      };
      modeScenario = 'view-only';
      pickerLevels = [["Pedro's team"]];
      const pickOne = await openPick('ORIGPICK1', null);
      assert.equal(pickOne.duplicated, true, 'single team is picked');
      assert.deepEqual(pickedLabels, ["Pedro's team"]);
      pickerLevels = [["Pedro's team"], ['Drafts', 'Project A']];
      const pickTwo = await openPick('ORIGPICK2', null);
      assert.equal(pickTwo.duplicated, true, 'second level picks drafts');
      assert.deepEqual(pickedLabels, ["Pedro's team", 'Drafts']);

      // 2k. Several teams without open.duplicateTeam: dialog closed, error lists names
      pickerLevels = [['Team A', 'Team B']];
      await assert.rejects(openPick('ORIGPICK3', null), err => {
        assert.match(err.message, /several destinations: "Team A", "Team B"/);
        assert.match(err.message, /open\.duplicateTeam/);
        return true;
      });
      assert.equal(pickerAt, -1, 'picker closed after failure');
      assert.ok(pickerClosed >= 1);
      assert.equal(readCopies(copiesFile).ORIGPICK3, undefined);

      // 2l. Several teams with open.duplicateTeam (case-insensitive)
      const pickCfg = await openPick('ORIGPICK4', 'team b');
      assert.equal(pickCfg.duplicated, true);
      assert.deepEqual(pickedLabels, ['Team B']);
      await assert.rejects(openPick('ORIGPICK5', 'Team Z'), /"Team Z" matches none.*"Team A", "Team B"/);
      assert.equal(pickerAt, -1);

      // 2m. Click does nothing: timeout error describes the dialog and closes it
      pickerLevels = [["Pedro's team"]];
      pickerStuck = true;
      await assert.rejects(openPick('ORIGPICK6', null), /no copy tab appeared.*last dialog seen: "Where do you want your duplicate[?]" with options "Pedro's team"; picked "Pedro's team"/);
      assert.equal(pickerAt, -1, 'stuck picker closed after timeout');
      pickerStuck = false;
      pickerLevels = null;

      // 2n. Comments sidebar open as a dialog next to the duplicate modal, both in an aria-modal wrapper: clicks the team row
      const commentsPanel = () => h('div', { role: 'dialog', 'aria-label': 'Comments', rect: [900, 0, 300, 800] },
        h('h3', {}, 'R #111 · Icons Ana 4 months ago'),
        h('button', { rect: [900, 10, 50, 20] }, 'Sort/Filter'),
        h('button', { rect: [960, 10, 50, 20] }, 'Settings'),
        h('div', { role: 'button', rect: [900, 100, 300, 60] }, 'Select comment by Ana'),
        h('button', { rect: [1150, 10, 40, 20] }, 'More Actions'));
      pickerModal = h('div', { rect: [300, 200, 400, 300] },
        h('h2', { rect: [320, 210, 300, 30] }, 'Where do you want your duplicate?'),
        h('p', {}, 'The duplicated file will be added to your drafts'),
        h('div', { role: 'button', rect: [320, 260, 360, 40] }, "Pedro's team"),
        h('button', { rect: [600, 450, 80, 30] }, 'Cancel'));
      pickerWrapper = h('div', { 'aria-modal': 'true', rect: [0, 0, 1200, 800] }, commentsPanel());
      pickerPage = fakePage(h('body', {}, pickerWrapper));
      mouseClicks = 0;
      const pickSidebar = await openPick('ORIGPICK7', null);
      assert.equal(pickSidebar.duplicated, true, 'team row clicked despite the Comments panel');
      assert.deepEqual(pickedLabels, ["Pedro's team"]);

      // 2o. Only the sidebar is open: nothing is clicked and the error says no duplicate dialog was seen
      pickerModal = null;
      pickerWrapper = h('div', { 'aria-modal': 'true', rect: [0, 0, 1200, 800] }, commentsPanel());
      pickerPage = fakePage(h('body', {}, pickerWrapper));
      mouseClicks = 0;
      await assert.rejects(openPick('ORIGPICK8', null), /no "Where do you want your duplicate[?]" dialog was seen.*other open panels: .*"Comments"/);
      assert.equal(mouseClicks, 0, 'side panel is never clicked');
      assert.equal(readCopies(copiesFile).ORIGPICK8, undefined);
      pickerPage = null;

      // 2f. Snapshot for a recorded copy shares original folder and puts original link/key in INDEX.md
      const copyProj = path.join(workRoot, 'copy-proj');
      fs.mkdirSync(copyProj, { recursive: true });
      const snapCopiesFile = path.join(workRoot, 'snap-copies.json');
      recordCopy('ORIGSNAP1', {
        copyKey: 'COPYSNAP1',
        copyUrl: 'https://www.figma.com/design/COPYSNAP1/Checkout-Flow-Copy',
        createdAt: new Date().toISOString(),
        originalName: 'Checkout Flow',
      }, snapCopiesFile);
      assert.ok(findRecordedCopy('Checkout Flow (Copy)', '', snapCopiesFile)?.originalKey === 'ORIGSNAP1');
      const copySnapHub = {
        async call(cmd, args) {
          if (cmd === 'info') return { value: { file: 'Checkout Flow (Copy)' }, client: { id: 'c-copy', fileKey: '' } };
          if (cmd === 'snapshot_list') return { value: [{ id: 'p1', name: 'App', sections: [], screens: [] }] };
          if (cmd === 'get_tokens') return { value: { collections: [], styles: { color: [], text: [], effect: [] } } };
          if (cmd === 'resolve_tokens') return { value: { styles: [], vars: [] } };
          throw new Error('unexpected cmd ' + cmd);
        },
      };
      const copySnapRes = await snapshot(copySnapHub, { root: copyProj, copiesFile: snapCopiesFile });
      assert.equal(path.basename(copySnapRes.dir), 'checkout-flow', 'copy snapshot uses original folder name');
      const copyIdx = fs.readFileSync(path.join(copySnapRes.dir, 'INDEX.md'), 'utf8');
      assert.ok(copyIdx.includes('ORIGSNAP1') && copyIdx.includes('https://www.figma.com/design/ORIGSNAP1'), 'INDEX.md header includes original key and link');

      cdpHttp.close();
    }

    // 3. Old leader detection, graceful idle hand-off between two Hubs in one process, and installer /health check
    {
      assert.equal(compareVersions('0.6.0', '0.7.0'), -1);
      assert.equal(compareVersions('0.10.0', '0.7.0'), 1);
      assert.equal(compareVersions('v0.7.0', '0.7.0'), 0);

      // 3a. Old leader warning & idle hand-off
      const oldLeader = new Hub({ version: '0.6.0', port: ${portHandoff} });
      await oldLeader.start();
      assert.equal(oldLeader.role, 'leader');

      const newFollower = new Hub({ version: '0.7.0', port: ${portHandoff} });
      await newFollower.start();
      assert.equal(newFollower.role, 'follower');
      assert.ok(newFollower.staleLeaderNote().includes('leader is v0.6.0, this session is v0.7.0; close old Claude Code sessions'));

      const fTools = buildTools(newFollower);
      const statusRes = await fTools.find(t => t.name === 'status').run({});
      assert.ok(statusRes.content[0].text.includes('leader is v0.6.0, this session is v0.7.0; close old Claude Code sessions'), 'status reports old leader warning');

      // After serving status, oldLeader steps down cleanly
      for (let i = 0; i < 40 && oldLeader.role === 'leader'; i++) await sleep(20);
      assert.equal(oldLeader.role, 'follower', 'old leader becomes follower once idle');

      // On next call, newFollower gets connection error and takes over via existing takeover path
      const nextStatus = await fTools.find(t => t.name === 'status').run({});
      assert.equal(newFollower.role, 'leader', 'newer follower takes over on next connection error');
      assert.ok(nextStatus.content[0].text.includes('role: leader'));

      // Newer leader ignores older follower
      const oldJoiner = new Hub({ version: '0.6.0', port: ${portHandoff} });
      await oldJoiner.start();
      assert.equal(oldJoiner.role, 'follower');
      await oldJoiner.status();
      await sleep(50);
      assert.equal(newFollower.role, 'leader', 'newer leader does not step down for older follower');

      oldJoiner.stop();
      oldLeader.stop();
      newFollower.stop();

      // 3b. Leader with an in-flight job waits until idle before stepping down
      const busyLeader = new Hub({ version: '0.6.0', port: ${portHandoffBusy} });
      await busyLeader.start();
      const pollReq = http.request({
        host: '127.0.0.1',
        port: ${portHandoffBusy},
        method: 'GET',
        path: '/next?client=busy-c1&file=BusyFile&page=P1&v=1',
        headers: { 'X-Fig-Bridge-Secret': config.secret },
      });
      const jobPromise = new Promise(resolve => {
        pollReq.on('response', res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
        });
      });
      pollReq.end();
      await sleep(80);

      const inflightCall = busyLeader.call('get_tree', { nodeId: '1:1' });
      const job = await jobPromise;
      assert.equal(busyLeader.pending.size, 1);

      const newer = new Hub({ version: '0.7.0', port: ${portHandoffBusy} });
      await newer.start();
      // Tool error on newer follower while busyLeader is still older includes the warning
      const newerTools = buildTools(newer);
      await assert.rejects(
        newerTools.find(t => t.name === 'get_tree').run({ nodeId: '1:1', file: 'MissingFile' }),
        /leader is v0\.6\.0, this session is v0\.7\.0; close old Claude Code sessions/,
      );
      await sleep(60);
      assert.equal(busyLeader.role, 'leader', 'leader stays active while a job is in flight');

      await fetch(busyLeader.base + '/result?id=' + job.id + '&kind=json', {
        method: 'POST',
        headers: { 'X-Fig-Bridge-Secret': config.secret },
        body: JSON.stringify({ id: '1:1', name: 'Root', type: 'FRAME' }),
      });
      await inflightCall;
      for (let i = 0; i < 40 && busyLeader.role === 'leader'; i++) await sleep(20);
      assert.equal(busyLeader.role, 'follower', 'leader steps down once in-flight job completes');
      await newer.status();
      assert.equal(newer.role, 'leader');
      busyLeader.stop();
      newer.stop();

      // 3c. Installer check-running.mjs against mock /health
      const hSrv = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name: 'fig-bridge', version: '0.6.0' }));
          return;
        }
        res.writeHead(404); res.end();
      });
      await new Promise(r => hSrv.listen(${portHealthChk}, '127.0.0.1', r));
      const chkOut = await new Promise(resolve => {
        const c = spawn('node', [${JSON.stringify(path.join(root, 'scripts/check-running.mjs'))}], {
          env: { ...process.env, FIG_BRIDGE_HOME: path.join(workRoot, 'chk-home'), FIG_BRIDGE_PORT: String(${portHealthChk}) },
        });
        let out = '';
        c.stdout.on('data', d => out += d);
        c.on('close', code => resolve({ code, out }));
      });
      assert.equal(chkOut.code, 0);
      assert.ok(chkOut.out.includes('fig-bridge v0.6.0') && chkOut.out.includes('Restart'), 'installer health check warns when fig-bridge is running');
      hSrv.close();
    }

    // 4. Multi-link grouping, continue-on-error, and clientId snapshot targeting for same-name files
    {
      const grouped = groupOpenUrls([
        'https://www.figma.com/design/K1/App?node-id=1-1',
        'https://www.figma.com/proto/K1/App?node-id=2-2',
        'https://www.figma.com/board/B1/Jam',
        'https://www.figma.com/file/K2/Other?node-id=3-3',
      ]);
      assert.equal(grouped.groups.length, 2);
      assert.equal(grouped.groups[0].key, 'K1');
      assert.equal(grouped.groups[0].urls.length, 2);
      assert.equal(grouped.groups[1].key, 'K2');
      assert.equal(grouped.invalid.length, 1);

      const openedKeys = [];
      const snapClients = [];
      const batch = await openFigmaFiles(
        { role: 'leader' },
        [
          'https://www.figma.com/design/KA/AppA?node-id=1-1',
          'https://www.figma.com/design/KA/AppA?node-id=1-2',
          'https://www.figma.com/design/KB/AppB',
          'https://www.figma.com/design/KC/AppC',
        ],
        {
          skipPlatformCheck: true,
          snapshotOpts: { root: workRoot },
          openOne: async (_hub, { url }) => {
            openedKeys.push(url);
            if (url.includes('/KB/')) throw new Error('no copy permission');
            if (url.includes('/KC/')) return { file: 'App C (Copy)', clientId: 'cid-c', url: 'https://www.figma.com/design/COPYC/App-C-Copy', duplicated: true };
            return { file: 'App A', clientId: 'cid-a', url };
          },
          runSnapshot: async (_hub, opts) => {
            snapClients.push(opts.clientId);
            return { dir: path.join(workRoot, opts.clientId), ms: 10, total: 1, created: 1, updated: 0, unchanged: 0, removed: 0 };
          },
        },
      );
      assert.equal(openedKeys.length, 3, 'duplicate links for same key opened only once');
      assert.equal(batch.ok, false, 'batch reports ok=false when one file failed');
      assert.equal(batch.results.length, 3);
      assert.equal(batch.results[0].ok, true);
      assert.equal(batch.results[1].ok, false);
      assert.equal(batch.results[2].ok, true);
      assert.deepEqual(snapClients, ['cid-a', 'cid-c'], 'snapshot targets connected clientId per file and continues after error');

      // Two connected clients with the exact same file name targeted cleanly by clientId
      const sameNameHub = new Hub({ port: await (async () => {
        const net = await import('node:net');
        return new Promise(r => { const s = net.default.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
      })() });
      await sameNameHub.start();
      const c1 = sameNameHub.clientFor(new URL(sameNameHub.base + '/next?client=tab1&file=SameName&page=P1&v=1'));
      const c2 = sameNameHub.clientFor(new URL(sameNameHub.base + '/next?client=tab2&file=SameName&page=P1&v=1'));
      c1.lastSeen = Date.now();
      c2.lastSeen = Date.now();
      // Dispatching with clientId picks tab2 even though two files are named SameName
      let gotCmdOn2 = null;
      c2.waiter = () => {
        const j = c2.queue.shift();
        if (!j) return;
        gotCmdOn2 = j;
        const p = sameNameHub.pending.get(j.id);
        sameNameHub.pending.delete(j.id);
        p.resolve({ file: 'SameName', page: 'P1', editorType: 'figma' });
      };
      const infoRes = await sameNameHub.call('info', {}, 'SameName', { clientId: 'tab2' });
      assert.equal(gotCmdOn2?.cmd, 'info');
      assert.equal(infoRes.client.id, 'tab2', 'clientId avoids collision when two files have the same name');
      sameNameHub.stop();
    }

    console.log('BRIEF12_OK');
    process.exit(0);
  `;
  // too long for a Windows command line, so run it from a file
  const brief12File = path.join(tmp, 'brief12.mjs');
  fs.writeFileSync(brief12File, brief12Script);
  const c = spawn('node', [brief12File], {
    env: { ...env, FIG_BRIDGE_HOME: path.join(tmp, 'brief12-home') },
    cwd: proj,
  });
  let out = '', err = '';
  c.stdout.on('data', d => out += d);
  c.stderr.on('data', d => err += d);
  c.on('close', code => res({ code, out, err }));
});
const brief12Ok = brief12Check.code === 0 && brief12Check.out.includes('BRIEF12_OK');
ok(brief12Ok, `snap/flatpak userDataDir, view-only duplicate & copies.json, version hand-off, and multi-link open${brief12Ok ? '' : `: ${brief12Check.err || brief12Check.out}`}`);

// CLI multi-link open flags & error validation
const cliOpenMultiBad = await runNode('server/cli.mjs', ['open', 'https://www.figma.com/board/B1/Jam', 'https://www.figma.com/board/B2/Jam']);
ok(cliOpenMultiBad.code !== 0 && cliOpenMultiBad.err.includes('/board/'), 'CLI open rejects when all URLs are unsupported');
const cliOpenMultiFileFlag = await runNode('server/cli.mjs', ['open', '--file', 'Foo', 'https://www.figma.com/design/A1/One', 'https://www.figma.com/design/A2/Two']);
ok(cliOpenMultiFileFlag.code !== 0 && cliOpenMultiFileFlag.err.includes('--file'), 'CLI open rejects --file with multiple URLs');
const cliOpenDupFlagsHelp = await runNode('server/cli.mjs', ['--help']);
ok(
  cliOpenDupFlagsHelp.code === 0
  && cliOpenDupFlagsHelp.out.includes('--duplicate')
  && cliOpenDupFlagsHelp.out.includes('--no-duplicate')
  && cliOpenDupFlagsHelp.out.includes('--fresh-copy'),
  'CLI --help documents --duplicate, --no-duplicate, and --fresh-copy',
);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} failure(s)` : '\nall tests passed');
process.exit(failures ? 1 : 0);
