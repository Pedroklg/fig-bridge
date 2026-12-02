import { spawn, fork } from 'node:child_process';
import fs from 'node:fs';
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'figbridge-'));
const env = { ...process.env, FIG_BRIDGE_HOME: tmp, FIG_BRIDGE_OUT: path.join(tmp, 'out'), FIG_BRIDGE_PORT: String(port) };
let failures = 0;
const ok = (cond, label) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${label}`); if (!cond) failures++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const proj = path.join(tmp, 'project');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
function mcp(name) {
  const p = spawn('node', [path.join(root, 'server/index.mjs')], { env, cwd: proj, stdio: ['pipe', 'pipe', 'pipe'] });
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

const plugin = fork(path.join(root, 'test/mock-figma.mjs'), { env, silent: true });
await sleep(800);

let r = await a.tool('status');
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
const flowsMd = fs.readFileSync(path.join(snapDir, 'flows.md'), 'utf8');
ok(flowsMd.includes('[Task dialog] "Cancel" (click) → [Task list]'), 'flows.md with resolved destination');
ok(flowsMd.includes('## Component states') && /"Dialog footer" \(hover\) ×2 · 1 screen/.test(flowsMd) && !flowsMd.split('## Component states')[0].includes('hover'), 'flows.md separates navigation from states and groups repeats');
const tokMd = fs.readFileSync(path.join(snapDir, 'tokens.md'), 'utf8');
ok(tokMd.includes('style paint **Brand/Primary**') && tokMd.includes('library') && tokMd.includes('var color **Border/default** (Colors): Light → Neutral/500') && /Colors: #FFFFFF bg ×1/.test(tokMd), 'tokens.md with used (library) and observed');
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
  && !builtManifestRaw.includes('__PORT__')
  && !builtUi.includes('__PORT__')
  && fs.existsSync(path.join(pluginOut, 'code.js'))
  && !fs.existsSync(path.join(pluginOut, 'manifest.template.json')),
  'build-plugin injects configured port and omits template'
);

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
const cliEnv = { ...process.env, FIG_BRIDGE_HOME: cliHome, FIG_BRIDGE_OUT: path.join(cliHome, 'out'), FIG_BRIDGE_PORT: String(port2) };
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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failures ? `\n${failures} failure(s)` : '\nall tests passed');
process.exit(failures ? 1 : 0);
