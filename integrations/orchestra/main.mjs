#!/usr/bin/env node
// All privileged decisions stay in the operator's terminal. MCP never registers these commands.
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { relayOrigin, parse, readPrivate, privateFile } from '../peer/common.mjs';
import { errorCode, reject } from '../dot/control-contract.mjs';
import { manageIdentity } from '../dot/control-identity.mjs';
import { localDecision } from '../dot/control-store.mjs';
import { clientFile, gatewayInit, startGateway, ownerTools } from './gateway.mjs';
import { setupOwner, grantOwner, deployment, startOwner, runOwner } from './owner.mjs';

const text = (file) =>
  readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
const credential = (file) => readPrivate(dirname(resolve(file)), basename(file));
const csv = (value) => (value ? value.split(',').map((s) => s.trim()) : []);
const {
  values: opts,
  positionals: [command, key],
} = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(
      [
        'home',
        'device',
        'origin',
        'host',
        'port',
        'cert',
        'key',
        'config',
        'channel',
        'policy',
        'project',
        'actions',
        'controls',
        'desktop-thread',
        'out',
        'file',
      ].map((k) => [k, { type: 'string' }])
    ),
    ...Object.fromEntries(
      ['test-loopback', 'peer', 'collab', 'workshop', 'wake', 'external'].map((k) => [k, { type: 'boolean' }])
    ),
  },
});
const root = opts.home ? resolve(opts.home) : null;
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());

// Direct ChatGPT/Codex access uses streamable HTTP. This stdio facade serves clients without remote MCP.
async function expose(tools, invoke, service) {
  const server = new Server({ name: 'orchestra-owner', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    let packet;
    try {
      if (!tools.some((tool) => tool.name === params.name)) reject('INVALID_ARGUMENT');
      packet = await invoke(params.name, params.arguments ?? {});
    } catch (e) {
      packet = { ok: false, error: errorCode(e), data: null };
    }
    return {
      isError: !packet.ok,
      structuredContent: packet,
      content: [{ type: 'text', text: JSON.stringify(packet) }],
    };
  });
  // Local Control also consumes operator approvals in the absence of further model calls.
  const timer = service ? setInterval(() => service.tick().catch(() => {}), 1000) : null;
  try {
    await server.connect(new StdioServerTransport());
    await new Promise((done) => {
      process.stdin.once('end', done);
      process.stdin.once('close', done);
      stop.signal.addEventListener('abort', done, { once: true });
    });
  } finally {
    clearInterval(timer);
    await server.close();
    await service?.close();
  }
}
function ownerClient() {
  const config = parse(clientFile, credential(opts.config));
  const origin = relayOrigin(config.origin, config.plaintext);
  function send(route, method, body, type) {
    return fetch(origin + route, {
      method,
      body,
      headers: { authorization: 'Bearer ' + config.owner_key, ...(type ? { 'content-type': type } : {}) },
      signal: AbortSignal.timeout(35000),
      redirect: 'error',
    });
  }
  async function rpc(method, params = {}) {
    const res = await send(
      '/mcp',
      'POST',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      'application/json'
    );
    if (!res.ok) reject(res.status === 401 ? 'FORBIDDEN' : 'SOURCE_UNAVAILABLE');
    return (await res.json()).result;
  }
  return { config, send, rpc };
}
async function main() {
  if (command === 'client' || command === 'upload' || command === 'download') {
    const { config, send, rpc } = ownerClient();
    if (command === 'upload') {
      const result = await send('/upload', 'POST', readFileSync(opts.file), 'application/zip');
      if (!result.ok) reject('SOURCE_UNAVAILABLE');
      return result.json();
    }
    if (command === 'download') {
      if (!/^[a-f0-9]{32}$/.test(key)) reject('INVALID_ARGUMENT');
      const result = await send('/download/' + key, 'GET');
      if (!result.ok) reject('SOURCE_UNAVAILABLE');
      writeFileSync(opts.out, Buffer.from(await result.arrayBuffer()), { flag: 'wx', mode: 0o600 });
      return { downloaded: true };
    }
    const expected = ownerTools(config);
    const listed = await rpc('tools/list');
    if (JSON.stringify(listed.tools) !== JSON.stringify(expected)) reject('STALE_TARGET');
    return expose(
      expected,
      async (name, args) => (await rpc('tools/call', { name, arguments: args })).structuredContent
    );
  }
  if (!root) reject('INVALID_ARGUMENT');
  if (command === 'gateway-init')
    return gatewayInit(root, {
      device_ref: opts.device,
      origin: opts.origin,
      plaintext: !!opts['test-loopback'],
      peer: !!opts.peer,
      collab: !!opts.collab,
      wake: !!opts.wake,
      workshop: !!opts.workshop,
    });
  if (command === 'gateway') {
    const gateway = await startGateway(root, {
      host: opts.host,
      port: opts.port ? Number(opts.port) : undefined,
      cert: opts.cert,
      key: opts.key,
    });
    console.log(JSON.stringify({ ready: true, port: gateway.server.address().port }));
    await new Promise((done) => stop.signal.addEventListener('abort', done, { once: true }));
    return gateway.close();
  }
  if (command === 'init') return setupOwner(root, credential(opts.channel), JSON.parse(text(opts.policy)));
  if (command === 'stop') {
    writeFileSync(join(root, 'STOP'), 'disabled', { mode: 0o600 });
    return { stopped: true };
  }
  if (command === 'enable') {
    const file = join(root, 'policy.json');
    const policy = JSON.parse(text(privateFile(file)));
    writeFileSync(file, JSON.stringify({ ...policy, enabled: true }, null, 2), { mode: 0o600 });
    if (existsSync(join(root, 'STOP'))) unlinkSync(join(root, 'STOP'));
    return { enabled: true };
  }
  if (command === 'agent') return runOwner(root, stop.signal);
  if (command === 'dot') {
    const app = await startOwner(root);
    return expose(app.tools, app.local, app);
  }
  if (['show', 'approve', 'deny', 'publish'].includes(command)) {
    if (!/^[a-f0-9]{32}$/.test(key)) reject('INVALID_ARGUMENT');
    return localDecision(
      privateFile(join(root, 'control.sqlite')),
      key,
      command,
      command === 'publish' ? text(opts.file) : undefined
    );
  }
  if (command === 'grant')
    return grantOwner(root, key, {
      project: opts.project,
      actions: csv(opts.actions),
      external: !!opts.external,
      thread: opts['desktop-thread'],
      controls: csv(opts.controls),
    });
  if (['requests', 'list', 'revoke'].includes(command)) {
    const result = manageIdentity(root, command, { ref: key, ...(command === 'requests' ? deployment(root) : {}) });
    return Array.isArray(result) ? result.map(({ principal_id, ...publicInfo }) => publicInfo) : result;
  }
  reject('INVALID_ARGUMENT');
}
try {
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result));
} catch (e) {
  console.error(e.controlCode ?? 'OWNER_CONFIGURATION_OR_TRANSPORT_ERROR');
  process.exitCode = 1;
}
