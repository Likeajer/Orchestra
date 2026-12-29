// Real HTTP gateway, companion, grant store, stdio MCP and approvals. Only the model port is synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { localDecision } from '../dot/control-store.mjs';
import { manageIdentity } from '../dot/control-identity.mjs';
import { id } from '../peer/common.mjs';
import { lab } from '../peer/test-lab.mjs';
import { bindMobile, unbindMobile } from '../peer/mobile.mjs';
import { collaboration } from '../peer/collab.mjs';
import { gatewayInit, startGateway } from './gateway.mjs';
import { grantOwner, setupOwner, startOwner } from './owner.mjs';

async function fixture(t, features = {}) {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'owner-mcp-'));
  const hub = join(temp, 'gateway'),
    root = join(temp, 'device'),
    project = join(temp, 'project');
  mkdirSync(project);
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const origin = 'http://127.0.0.1:' + probe.address().port;
  await new Promise((done) => probe.close(done));
  gatewayInit(hub, { origin, device_ref: 'studio', plaintext: true, ...features });
  const gateway = await startGateway(hub);
  const channel = JSON.parse(readFileSync(join(hub, 'device.json')));
  const policy = {
    device_ref: 'studio',
    command: process.execPath,
    projects: [{ project_ref: 'course', cwd: project, allow: ['dispatch', 'message'] }],
  };
  setupOwner(root, channel, policy);
  let app, client;
  const executions = [];
  const host = {
    status: () => 'online',
    inspect: async () => ({ state: 'idle' }),
    close: async () => {},
    async run(request, emit) {
      request.beforeSubmit();
      executions.push(request.operationId);
      const ids = { threadId: request.threadId ?? id(), operationId: request.operationId, turnId: id() };
      await emit({ ...ids, state: 'bound' });
      await emit({ ...ids, state: 'started' });
      return { ...ids, state: 'completed', resultText: 'Checked locally' };
    },
  };
  t.after(async () => {
    await client?.close();
    await app?.close();
    await gateway.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await assert.rejects(startOwner(root, { host }), { controlCode: 'DISABLED' });
  writeFileSync(join(root, 'policy.json'), JSON.stringify({ ...policy, enabled: true }));
  app = await startOwner(root, { host });
  client = new Client({ name: 'mobile-acceptance', version: '1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      stderr: 'ignore',
      args: [join(import.meta.dirname, 'main.mjs'), 'client', '--config', join(hub, 'client.json')],
    })
  );
  async function call(name, args = {}) {
    const response = client.callTool({ name: 'orchestra_' + name, arguments: args });
    // The caller cannot reply to its own request. The second credential must fetch the durable envelope.
    for (let n = 0; n < 120; n++) {
      if (await app.poll()) break;
      await delay(25);
    }
    return (await response).structuredContent;
  }
  return {
    origin,
    channel,
    hub,
    root,
    app,
    client,
    call,
    executions,
    async restart() {
      await app.close();
      app = await startOwner(root, { host });
    },
  };
}

test('owner MCP preserves approval, same-ID recovery, device and grant boundaries', async (t) => {
  const f = await fixture(t);
  const names = (await f.client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('orchestra_send_message') && names.includes('orchestra_read_progress'));
  assert.ok(!names.includes('orchestra_wake_manager') && !names.includes('orchestra_develop'));
  const pairing = await f.call('overview');
  assert.equal(pairing.error, 'PAIRING_REQUIRED');
  const grant = grantOwner(f.root, pairing.pairing_ref, {
    project: 'course',
    actions: ['dispatch', 'message'],
    controls: ['result'],
  });
  assert.equal((await f.call('overview')).data.projects[0].project_ref, 'course');
  const args = {
    device_ref: 'studio',
    project_ref: 'course',
    objective: 'Check the interface',
    acceptance_criteria: ['report'],
    request_id: id(),
    permission_profile: 'read-only',
    dry_run: false,
  };
  const prepared = await f.call('dispatch_task', args);
  assert.equal(prepared.data.state, 'awaiting_approval');
  assert.equal(f.executions.length, 0);
  localDecision(join(f.root, 'control.sqlite'), prepared.data.operation_ref, 'approve');
  await f.app.tick();
  let final;
  for (let n = 0; n < 12; n++) {
    final = await f.call('task_brief', { request_id: args.request_id });
    if (final.data?.state === 'completed') break;
  }
  assert.equal(final.data.state, 'completed');
  assert.equal((await f.call('read_result', { request_id: args.request_id })).data.text, 'Checked locally');
  await f.restart();
  assert.equal((await f.call('dispatch_task', args)).data.operation_ref, final.data.operation_ref);
  assert.equal(f.executions.length, 1);
  assert.equal((await f.call('dispatch_task', { ...args, objective: 'changed' })).error, 'REQUEST_CONFLICT');
  manageIdentity(f.root, 'revoke', { ref: grant.grant_id });
  assert.equal((await f.call('task_brief', { operation_ref: final.data.operation_ref })).error, 'FORBIDDEN');
});

test('credential separation, blocked impersonation and no owner action from an unauthorized tool', async (t) => {
  const f = await fixture(t);
  const owner = JSON.parse(readFileSync(join(f.hub, 'client.json')));
  const app = await fetch(f.origin + '/agent/next', { headers: { 'X-Orchestra-Device': owner.owner_key } });
  assert.equal(app.status, 401);
  const mcp = (auth) =>
    fetch(f.origin + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + auth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'orchestra_send_message', arguments: { owner: id(), device_ref: 'other' } },
      }),
    });
  assert.equal((await mcp(f.channel.device_key)).status, 401);
  assert.equal((await (await mcp(owner.owner_key)).json()).result.structuredContent.error, 'INVALID_ARGUMENT');
  assert.equal(await f.app.poll(), 0);
  assert.equal(f.executions.length, 0);
});

test('self-hosted Mobile requires both a device grant and an explicit collaboration binding, only offers drafts', async (t) => {
  const f = await fixture(t, { peer: true, collab: true });
  const tools = (await f.client.listTools()).tools.filter((t) => t.name.startsWith('orchestra_collab_'));
  assert.equal(tools.length, 5);
  assert.ok(tools.every((t) => t.inputSchema.properties.device_ref.enum[0] === 'studio'));
  const { a, b, link } = lab(t),
    [x, y] = await link();
  const owner = collaboration(a.store),
    other = collaboration(b.store);
  owner.join(x.peer_ref);
  other.join(y.peer_ref);
  for (const n of [a, b, a]) await n.worker.tick();
  const pairing = await f.call('overview');
  const grant = grantOwner(f.root, pairing.pairing_ref, { project: 'course', actions: ['message'] });
  const device_ref = 'studio';
  bindMobile(a.store, f.root, grant.grant_id);
  assert.equal((await f.call('collab_list', { device_ref })).error, 'DISABLED');
  unbindMobile(a.store, f.root);
  bindMobile(a.store, f.root, grant.grant_id, true);
  const channels = (await f.call('collab_list', { device_ref })).data.channels;
  assert.equal(channels[0].state, 'active');
  const args = {
    device_ref,
    peer_ref: channels[0].peer_ref,
    request_id: id(),
    command: {
      type: 'scope_request',
      project: 'course',
      actions: ['public_status'],
      fields: ['status'],
    },
  };
  const packet = await f.call('collab_draft', args);
  assert.equal(packet.data.state, 'pending_approval');
  await a.worker.tick();
  await b.worker.tick();
  assert.equal(other.list().items.length, 0);
  const detail = owner.show(packet.data.operation_ref);
  owner.approve(detail.operation_ref, detail.approval_ref, true);
  await a.worker.tick();
  await b.worker.tick();
  await a.worker.tick();
  assert.equal(other.list().items[0].state, 'requested');
  assert.equal((await f.call('collab_status', { device_ref, request_id: args.request_id })).data.state, 'received');
  manageIdentity(f.root, 'revoke', { ref: grant.grant_id });
  assert.equal((await f.call('collab_list', { device_ref })).error, 'FORBIDDEN');
  assert.equal(f.executions.length, 0);
});
