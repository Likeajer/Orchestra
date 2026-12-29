// Four real Bridges, an independent relay and four MCP clients. No private queues or model calls.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { laboratory, until } from './demo.mjs';

const uid = () => randomBytes(16).toString('hex');
const target = (t) => ({ task_id: t.task_id, version: t.version });
const roles = [
  {
    name: 'b',
    role: 'backend',
    action: 'publish_contract',
    actions: ['publish_contract', 'agent_summary'],
    fields: ['api_version', 'user_field', 'summary'],
    units: 2,
  },
  {
    name: 'c',
    role: 'client',
    action: 'implement_client',
    actions: ['implement_client'],
    fields: ['api_version', 'client_field'],
    units: 3,
  },
  {
    name: 'd',
    role: 'reviewer',
    action: 'verify_contract',
    actions: ['verify_contract'],
    fields: ['api_version', 'verified'],
    units: 2,
  },
];
export async function collabDemo(codex = undefined) {
  const lab = laboratory(),
    hosts = [],
    bridges = {},
    clients = {},
    contacts = {},
    tasks = [],
    grants = {},
    evidence = [];
  const names = ['a', 'b', 'c', 'd'],
    others = names.slice(1);
  const project = 'course',
    untilAt = Date.now() + 3600000,
    api_version = 'v' + uid().slice(0, 8);
  const ref = (from, to) => contacts[from][to];
  function file(value) {
    const path = lab.homes(uid() + '.json');
    writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    return ['--file', path];
  }
  async function lists(user, peer, type) {
    const data = await clients[user].call('collab_list', { peer_ref: ref(user, peer), type });
    return data.items;
  }
  async function waitTask(user, peer, task, state) {
    return until(async () =>
      (await lists(user, peer, 'task')).find(
        (t) => t.task_id === task.task_id && t.version === task.version && t.state === state
      )
    );
  }
  // Every outbound request uses the public approval flow. The test owner checks the exact event before approval.
  async function act(from, to, command, byTool = false) {
    const peer_ref = ref(from, to),
      request_id = uid();
    const payload = { peer_ref, request_id, command };
    const op = byTool
      ? await clients[from].call('collab_draft', payload)
      : lab.admin(from, 'collab-plan', file(payload));
    assert.equal(op.state, 'pending_approval');
    const preview = byTool ? lab.admin(from, 'collab-show', [op.operation_ref]) : op;
    assert.deepEqual(preview.command, command);
    assert.equal(preview.peer_ref, peer_ref);
    const receipt = lab.admin(from, 'collab-approve', [op.operation_ref], [preview.approval_ref]);
    assert.equal(receipt.state, 'accepted_local');
    assert.deepEqual(receipt.event, preview.event);
    const ack = await until(async () => {
      const r = await clients[from].call('collab_status', { request_id });
      if (['rejected', 'expired', 'revoked', 'needs_review'].includes(r.state))
        throw Error(command.type + ' ' + r.state + ' ' + r.error);
      return r.state === 'received' && r;
    });
    assert.equal(ack.event_id, receipt.event_id);
    assert.ok(ack.received_at);
    const event = await until(async () =>
      (await clients[to].call('collab_events', { peer_ref: ref(to, from), limit: 100 })).items.find(
        (x) => x.dir === 'in' && x.event_id === ack.event_id
      )
    );
    assert.equal(event.error, null, command.type + ' rejected at destination: ' + event.error);
    evidence.push({ from, to, type: command.type, event_id: ack.event_id, state: ack.state });
    return receipt.event;
  }
  try {
    lab.command('relay', 'relay-init');
    const relay = await lab.daemon('relay', 'relay', ['--port', '0', '--test-loopback']);
    const devices = Object.fromEntries(names.map((n) => [n, lab.create(n, relay.ready.url)]));
    for (const name of others) {
      const { invite } = lab.pair('a', name);
      lab.admin(name, 'pair-info', [invite.invite_ref]);
    }
    for (const n of names) {
      contacts[n] = {};
      const rows = lab.admin(n, 'info').contacts;
      for (const peer of n === 'a' ? others : ['a']) {
        const row = rows.find((x) => x.verified_device === devices[peer].fingerprint);
        assert.equal(row.state, 'active');
        contacts[n][peer] = row.peer_ref;
        lab.admin(n, 'collab-open', [row.peer_ref]);
      }
      bridges[n] = await lab.daemon(n);
    }
    for (const n of names) {
      clients[n] = codex ? await codex(lab, n) : await lab.connect(n, false, true);
      hosts.push(clients[n]);
      await until(
        async () =>
          (await clients[n].call('collab_list')).channels.filter((x) => x.state === 'active').length ===
          (n === 'a' ? 3 : 1)
      );
    }
    // All three opt into their own scopes. Only the locally reviewed fields may be exported.
    let team_id;
    for (const { name, role, actions, fields, units } of roles) {
      const scope = await act('a', name, { type: 'scope_request', project, actions, fields }, true);
      grants[name] = scope.scope_id;
      const grant = await act(name, 'a', {
        type: 'grant',
        scope_id: scope.scope_id,
        actions,
        fields,
        per_task: units,
        total: 10,
        until: untilAt,
        snapshot: name === 'b' ? { api_version, user_field: 'user_id' } : {},
      });
      assert.equal(grant.snapshot, undefined);
      const invite = await act(
        'a',
        name,
        { type: 'team_invite', project, role, until: untilAt, ...(team_id ? { team_id } : {}) },
        true
      );
      if (!team_id) team_id = invite.team_id;
      assert.equal(invite.team_id, team_id);
      await act(name, 'a', { type: 'team_response', team_id, join: true });
    }
    // Send the topology before work starts. A dependent task cannot be approved until exact evidence is released.
    for (const { name, role, action, units } of roles) {
      const task = await act(
        'a',
        name,
        {
          type: 'propose',
          team_id,
          scope_id: grants[name],
          action,
          units,
          depends_on: tasks.map(target),
          deadline: untilAt - 5000,
          goal: '核对接口 ' + role,
          deliverable: '仅返回授权字段',
          acceptance: '同一接口版本及字段名',
        },
        true
      );
      await waitTask(name, 'a', task, tasks.length ? 'blocked' : 'proposed');
      if (tasks.length)
        lab.admin(
          name,
          'collab-plan',
          file({
            peer_ref: ref(name, 'a'),
            request_id: uid(),
            command: { type: 'decision', ...target(task), decision: 'accept' },
          }),
          [],
          'DEPENDENCY_BLOCKED'
        );
      tasks.push(task);
    }
    const deliveries = [];
    for (const [index, { name }] of roles.entries()) {
      const key = target(tasks[index]),
        local = { peer_ref: ref(name, 'a'), ...key };
      if (index) await act('a', name, { type: 'dependencies', ...key }, true);
      await waitTask(name, 'a', key, 'proposed');
      await act(name, 'a', { type: 'decision', ...key, decision: 'accept' });
      const result = lab.admin(name, 'collab-run', file(local));
      assert.equal(result.state, 'review_pending');
      assert.equal((await waitTask('a', name, key, 'assigned')).artifact_ref, undefined);
      const share_with = index === 0 ? ['client', 'reviewer'] : index === 1 ? ['reviewer'] : [];
      const shared = await act(name, 'a', {
        type: 'deliver',
        ...key,
        until: untilAt - 10000 - index * 1000,
        share_with,
      });
      const get = { peer_ref: ref('a', name), ...key, artifact_ref: shared.artifact_ref };
      const artifact = await clients.a.call('collab_artifact', get);
      assert.deepEqual(artifact.data, result.data);
      assert.equal(artifact.data.api_version, api_version);
      assert.equal(artifact.sha256, shared.sha256);
      if (!index) {
        await clients.c.call('collab_artifact', { ...get, peer_ref: ref('c', 'a') }, 'NOT_FOUND');
        assert.equal(artifact.data.user_field, 'user_id');
      }
      if (index === 1) assert.equal(artifact.data.client_field, 'user_id');
      if (index === 2) assert.equal(artifact.data.verified, true);
      await act('a', name, { type: 'review', ...key, verdict: 'accepted' }, true);
      await waitTask(name, 'a', key, 'accepted');
      deliveries.push({
        ...key,
        role: roles[index].role,
        sha256: artifact.sha256,
        state: 'accepted',
        data: artifact.data,
      });
    }
    // The local agent can prepare a summary through MCP. It takes two distinct owner decisions to save and share it.
    const agent = await act(
      'a',
      'b',
      {
        type: 'propose',
        scope_id: grants.b,
        action: 'agent_summary',
        units: 1,
        deadline: untilAt - 5000,
        goal: '写一条可公开的联调摘要',
        deliverable: '一句话',
        acceptance: '不含私有信息',
      },
      true
    );
    await act('b', 'a', { type: 'decision', ...target(agent), decision: 'accept' });
    const summary = '接口已确认 ' + api_version;
    await act('b', 'a', { type: 'agent_result', ...target(agent), summary }, true);
    const pending = await waitTask('a', 'b', agent, 'assigned');
    assert.equal(pending.stage, 'review_pending');
    assert.equal(JSON.stringify(pending).includes(summary), false);
    const reviewed = await act('b', 'a', { type: 'deliver', ...target(agent), until: untilAt - 10000 });
    assert.equal(reviewed.data.summary, summary);
    await act('a', 'b', { type: 'review', ...target(agent), verdict: 'accepted' }, true);

    // A new revision supersedes the entire downstream chain. An offline reviewer learns it after restart.
    await bridges.d.stop();
    const { version, task_id, ...previous } = tasks[0];
    const revised = await act(
      'a',
      'b',
      { ...previous, task_id, base_version: version, goal: '复核更新后的接口' },
      true
    );
    assert.equal(revised.version, 2);
    await waitTask('c', 'a', tasks[1], 'invalidated');
    const old = await lists('a', 'b', 'revision');
    assert.ok(old.some((r) => r.task_id === task_id && r.sha256 === deliveries[0].sha256 && r.state === 'accepted'));
    bridges.d = await lab.daemon('d');
    await waitTask('d', 'a', tasks[2], 'invalidated');
    await act('a', 'b', { type: 'cancel', ...target(revised), reason: '变更需重新规划' }, true);
    await waitTask('b', 'a', revised, 'cancel_requested');
    await act('b', 'a', { type: 'cancel_response', ...target(revised), agree: true });
    await waitTask('a', 'b', revised, 'cancelled');
    await act('c', 'a', { type: 'team_leave', team_id });
    assert.equal((await lists('a', 'c', 'team'))[0].state, 'left');
    for (const n of names) {
      assert.equal((await clients[n].call('inbox')).items.length, 0);
      const log = await clients[n].call('collab_events', { limit: 100 });
      assert.ok(log.items.every((e) => !e.error && !('body' in e) && !('goal' in e)));
    }
    return {
      case: 'P1-P2',
      transport: 'four independent Bridges + MCP + loopback relay',
      tools: clients.a.tools.map((t) => t.name),
      deliveries,
      confirmedEvents: evidence.length,
      proposal: evidence.find((e) => e.type === 'propose'),
      agentSummary: 'owner_reviewed',
      superseded: 2,
      offlineReviewer: 'invalidated_on_reconnect',
      cancel: 'confirmed',
      left: 1,
      textInboxMessages: 0,
    };
  } finally {
    if (codex) for (const host of hosts) await host.close();
    await lab.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  console.log(JSON.stringify(await collabDemo(), null, 2));
