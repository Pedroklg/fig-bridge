import readline from 'node:readline';
import { VERSION, log } from './config.mjs';
import { Hub } from './hub.mjs';
import { buildTools } from './tools.mjs';

const hub = new Hub();
const ready = hub.start().catch(e => {
  hub.role = 'error';
  hub.error = String(e?.message || e);
  log(`hub start failed: ${hub.error}`);
});
const tools = buildTools(hub);
const byName = new Map(tools.map(t => [t.name, t]));

const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

async function handle({ id, method, params }) {
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fig-bridge', version: VERSION } } });
    case 'tools/list':
      return send({ id, result: { tools: tools.map(({ run, ...t }) => t) } });
    case 'tools/call': {
      const tool = byName.get(params?.name);
      if (!tool) return send({ id, error: { code: -32602, message: `unknown tool: ${params?.name}` } });
      await ready;
      try { return send({ id, result: await tool.run(params.arguments || {}) }); }
      catch (e) { return send({ id, result: { content: [{ type: 'text', text: `error: ${e.message}` }], isError: true } }); }
    }
    case 'ping':
      return send({ id, result: {} });
    default:
      if (id !== undefined && !String(method).startsWith('notifications/')) send({ id, error: { code: -32601, message: `method not supported: ${method}` } });
  }
}

readline.createInterface({ input: process.stdin })
  .on('line', line => { let msg; try { msg = JSON.parse(line); } catch { return; } handle(msg).catch(e => log(e.stack)); })
  .on('close', () => { hub.stop(); process.exit(0); });
