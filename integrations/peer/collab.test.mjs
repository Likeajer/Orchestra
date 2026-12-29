// Cross-boundary acceptance for the peer transport, owner approvals and local work ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lab } from './test-lab.mjs';
import { id } from './common.mjs';
import { collaboration } from './collab.mjs';
import { runLocal } from './collab-run.mjs';
import { boundary } from './wire.mjs';
import { slot } from './collab-store.mjs';
import { verifyCurrent } from './collab-sync.mjs';
import { callCollab, collabTools } from './collab-contract.mjs';

const rejected = (code) => (error) => error.code === code;
function owner(n, contact) {
  const coop = collaboration(n.store),
    peer_ref = contact.peer_ref;
  const plan = (command, request_id = id()) => coop.plan({ peer_ref, request_id, command });
  const decide = (op) => coop.approve(op.operation_ref, op.approval_ref, true);
  const act = (command) => decide(plan(command));
  const list = (type) => coop.list({ peer_ref, type }).items;
  return { ...n, peer_ref, contact, coop, plan, decide, act, list };
}
async function pair(t, options = {}) {
  const setup = lab(t, { per_minute: 300, ...options });
  const [a, b] = await setup.link();
  const A = owner(setup.a, a),
    B = owner(setup.b, b);
  const sync = async () => {
    for (const n of [A, B, A, B]) {
      await n.worker.tick();
      setup.advance(110);
    }
  };
  const open = async () => {
    A.coop.join(A.peer_ref);
    B.coop.join(B.peer_ref);
    await sync();
    assert.equal(A.coop.channels()[0].state, 'active');
  };
  return { ...setup, A, B, open, sync };
}
test('P1 default off and double opt-in. Ordinary text never becomes a scope or an action', async (t) => {
  const { A, B, sync } = await pair(t);
  assert.equal(A.coop.available(), false);
  assert.equal(callCollab(A.store, 'orchestra_collab_list', {}).error, 'DISABLED');
  A.coop.join(A.peer_ref);
  await sync();
  assert.equal(A.coop.channels()[0].state, 'joining');
  B.coop.join(B.peer_ref);
  await sync();
  assert.equal(B.coop.channels()[0].state, 'active');
  const cmd = { type: 'scope_request', project: 'course', actions: ['public_status'], fields: ['status'] };
  const op = A.approve(A.draft(A.contact, JSON.stringify(cmd)));
  await sync();
  assert.equal(A.status(op).state, 'received');
  assert.equal(B.call('inbox').items.length, 1);
  assert.equal(B.list('scope').length, 0);
  const p = A.plan(cmd);
  assert.throws(() => A.coop.approve(p.operation_ref, id(), true), rejected('CHECK_FAILED'));
  assert.equal(A.decide(p).state, 'accepted_local');
  await sync();
  assert.equal(B.list('scope').length, 1);
  assert.equal(B.call('inbox').items.length, 1);
  assert.ok(collabTools.every((t) => t.annotations && t.inputSchema && t.outputSchema));
});

const policy = { actions: ['public_status'], fields: ['status'] };
const proposal = (scope_id, deadline, extra = {}) => ({
  type: 'propose',
  scope_id,
  action: 'public_status',
  deadline,
  goal: '检查联调状态',
  deliverable: '阶段',
  acceptance: '由收件人确认。',
  units: 1,
  ...extra,
});
const target = (t) => ({ task_id: t.task_id, version: t.version });
async function grant(env, extra = {}, privileges = policy) {
  const { A, B, sync, clock } = env;
  const req = A.act({ type: 'scope_request', project: 'course', ...privileges });
  await sync();
  const scope_id = req.event.scope_id;
  const grant = B.act({
    type: 'grant',
    scope_id,
    ...privileges,
    until: clock() + 3600000,
    per_task: 1,
    total: 3,
    snapshot: { status: 'ready' },
    ...extra,
  });
  await sync();
  assert.equal(A.list('scope').find((s) => s.scope_id === scope_id)?.state, 'granted');
  assert.equal(grant.event.snapshot, undefined);
  return scope_id;
}
test('P1 review binds scope, version, quota, output and receipt. A private snapshot stays local', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock } = env;
  await env.open();
  const scope = await grant(env, { total: 1, snapshot: { status: 'ready', user_field: 'private_field' } });
  const cmd = proposal(scope, clock() + 900000);
  assert.throws(() => A.plan({ ...cmd, units: 2 }), rejected('BUDGET_EXCEEDED'));
  assert.throws(() => A.plan({ ...cmd, action: 'agent_summary' }), rejected('SCOPE_DENIED'));
  const req = id(),
    preview = A.plan(cmd, req);
  assert.equal(A.plan(cmd, req).operation_ref, preview.operation_ref);
  assert.throws(() => A.plan({ ...cmd, goal: 'other' }, req), rejected('REQUEST_CONFLICT'));
  const sent = A.decide(preview);
  await sync();
  const key = target(sent.event),
    local = { peer_ref: B.peer_ref, ...key };
  assert.equal(A.coop.lookup({ request_id: req }).state, 'received');
  assert.equal(B.list('task')[0].state, 'proposed');
  assert.throws(() => runLocal(B.store, local), rejected('FORBIDDEN'));
  assert.equal(
    callCollab(B.store, 'orchestra_collab_draft', {
      peer_ref: B.peer_ref,
      request_id: id(),
      command: { type: 'decision', ...key, decision: 'accept' },
    }).error,
    'INVALID_ARGUMENT'
  );
  const yes = { type: 'decision', ...key, decision: 'accept' };
  const prior = B.plan(yes);
  assert.equal(B.list('scope')[0].spent, 0);
  B.decide(prior);
  assert.throws(() => B.decide(prior), rejected('CHECK_FAILED'));
  assert.equal(B.list('scope')[0].spent, 1);
  await sync();
  assert.throws(() => A.plan(cmd), rejected('BUDGET_EXCEEDED'));
  const result = runLocal(B.store, local);
  assert.deepEqual(result.data, { status: 'ready' });
  assert.throws(() => runLocal(B.store, local), rejected('NEEDS_REVIEW'));
  assert.equal(A.list('task')[0].state, 'assigned');
  const share = B.act({ type: 'deliver', ...key, until: clock() + 60000 });
  await sync();
  const get = { peer_ref: A.peer_ref, ...key, artifact_ref: share.event.artifact_ref };
  assert.deepEqual(A.coop.readArtifact(get).data, { status: 'ready' });
  assert.equal(JSON.stringify(A.coop.list()).includes('private_field'), false);
  assert.equal(A.list('task')[0].state, 'delivered');
  A.act({ type: 'review', ...key, verdict: 'accepted' });
  await sync();
  assert.equal(B.list('task')[0].state, 'accepted');
  B.act({ type: 'revoke_scope', scope_id: scope });
  await sync();
  assert.throws(() => A.coop.readArtifact(get), rejected('SCOPE_DENIED'));
  assert.equal(A.list('task')[0].state, 'invalidated');
  assert.equal(A.call('list').items[0].state, 'active');
});
test('P1 operator decision, crash after reservation, no second execution or automatic refund', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock } = env;
  await env.open();
  const scope = await grant(env);
  const key = target(A.act(proposal(scope, clock() + 60000)).event);
  await sync();
  B.act({ type: 'decision', ...key, decision: 'accept' });
  const job = { peer_ref: B.peer_ref, ...key };
  let calls = 0;
  function broken() {
    calls++;
    throw Error('crash');
  }
  assert.throws(() => runLocal(B.store, job, broken), rejected('WORKER_FAILED'));
  assert.throws(() => runLocal(B.store, job, broken), rejected('NEEDS_REVIEW'));
  assert.equal(calls, 1);
  assert.equal(B.list('task')[0].work_state, 'needs_review');
  assert.equal(B.list('scope')[0].spent, 1);
  B.act({ type: 'abandon', ...key, reason: 'local job stopped' });
  await sync();
  assert.equal(A.list('task')[0].state, 'abandoned');
});
test('P1 opt-in status rule is bounded, causal and inert on text, receipts and its own replies', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock } = env;
  await env.open();
  const scope = await grant(env, { auto_status: { max_replies: 1, min_interval_ms: 2000, timeout_ms: 30000 } });
  A.act(proposal(scope, clock() + 90000));
  await sync();
  assert.equal(A.list('task')[0].automated, true);
  assert.equal(A.list('task')[0].state, 'delivered');
  A.act(proposal(scope, clock() + 90000));
  await sync();
  await sync();
  assert.equal(B.list('task')[1].state, 'proposed');
  assert.equal(B.list('scope')[0].spent, 1);
  assert.equal(B.coop.events().items.filter((x) => x.kind === 'delivery').length, 1);
  assert.equal(A.call('inbox').items.length, 0);
});
test('P1 end subscription offline, stale nonces and lane isolation, then enroll without old permissions', async (t) => {
  const env = await pair(t),
    { A, B, sync } = env;
  await env.open();
  await grant(env);
  const old = slot(A.store, A.peer_ref);
  const route = boundary(A.contact);
  const request = A.plan({ type: 'scope_request', project: 'other', ...policy });
  A.coop.leave(A.peer_ref);
  assert.throws(() => A.decide(request), rejected('DISABLED'));
  await sync();
  assert.equal(B.coop.channels()[0].state, 'closed');
  await env.open();
  const current = slot(A.store, A.peer_ref);
  assert.notEqual(current.channel, old.channel);
  assert.equal(A.list('scope').length, 0);
  assert.equal((await A.request('subscription', { ...route, nonce: old.nonce, intent: 'join' })).state, 'closed');
  await assert.rejects(B.request('pull', { ...route, after: 0, channel_id: old.channel }), rejected('REVOKED'));
  await assert.rejects(
    env.c.request('pull', { ...route, after: 0, channel_id: current.channel }),
    rejected('FORBIDDEN')
  );
  const op = A.approve(A.draft(A.contact, 'still text'));
  await sync();
  assert.equal(A.status(op).state, 'received');
  assert.equal(B.call('inbox').items[0].text, 'still text');
});

test('P1 withdrawal clears an offline delivery before dequeue and fences an in-flight disclosure', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock } = env;
  await env.open();
  const scope_id = await grant(env);
  const key = target(A.act(proposal(scope_id, clock() + 120000)).event);
  await sync();
  B.act({ type: 'decision', ...key, decision: 'accept' });
  await sync();
  runLocal(B.store, { peer_ref: B.peer_ref, ...key });
  const op = B.act({ type: 'deliver', ...key, until: clock() + 90000 });
  await B.worker.tick();
  assert.equal(B.coop.lookup(op).state, 'relay_accepted');
  await assert.rejects(verifyCurrent(A.store, A.peer_ref, A.request), rejected('NEEDS_REVIEW'));
  B.act({ type: 'revoke_scope', scope_id });
  await B.worker.tick();
  const route = { ...boundary(B.contact), channel_id: slot(B.store, B.peer_ref).channel };
  const waiting = await A.request('pull', { ...route, after: 0 });
  assert.deepEqual(
    waiting.items.map((m) => JSON.parse(m.text).event.type),
    ['revoke_scope']
  );
  const send = {
    ...route,
    message_id: id(),
    kind: 'collab',
    sent_at: clock(),
    expires_at: clock() + 20000,
    reply_to: null,
    text: JSON.stringify({ v: 1, event: op.event }),
  };
  await assert.rejects(B.request('submit', send), rejected('SCOPE_DENIED'));
  await assert.rejects(B.request('submit', { ...send, text: '{"v":2}' }), rejected('INVALID_VERSION'));
  await sync();
  assert.equal(A.list('task')[0].state, 'invalidated');
  assert.equal(A.coop.events().items.filter((e) => e.kind === 'delivery').length, 0);
  assert.equal(B.coop.lookup(op).state, 'expired');
});
test('P1 dry runs, cross-scope references, unauthorized fields and superseded review are closed', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock, advance } = env;
  await env.open();
  const cmd = { type: 'scope_request', project: 'course', ...policy },
    request_id = id();
  assert.equal(A.coop.plan({ command: cmd, peer_ref: A.peer_ref, request_id, dry_run: true }).state, 'preview');
  assert.throws(() => A.plan(cmd, request_id), rejected('REQUEST_CONFLICT'));
  assert.equal(A.coop.events().items.length, 0);
  const req = A.act(cmd);
  await sync();
  const base = {
    type: 'grant',
    scope_id: req.event.scope_id,
    until: clock() + 80000,
    total: 2,
    per_task: 1,
    snapshot: { status: 'ready' },
    ...policy,
  };
  assert.throws(() => B.plan({ ...base, fields: ['status', 'summary'] }), rejected('SCOPE_DENIED'));
  B.act(base);
  await sync();
  const p = proposal(base.scope_id, clock() + 20000);
  assert.throws(() => A.plan({ ...p, scope_id: id() }), rejected('NOT_FOUND'));
  assert.throws(() => A.plan({ ...p, path: 'secret' }), rejected('INVALID_ARGUMENT'));
  const key = target(A.act(p).event);
  await sync();
  const stale = B.plan({ type: 'decision', ...key, decision: 'accept' });
  B.act({ type: 'decision', ...key, decision: 'clarify', note: '请明确版本' });
  await sync();
  const v2 = A.act({ ...p, task_id: key.task_id, base_version: 1, goal: 'v2' });
  assert.equal(v2.event.version, 2);
  await sync();
  assert.throws(() => B.decide(stale), rejected('STALE_VERSION'));
  assert.equal(B.list('revision')[0].state, 'clarify');
  assert.equal(B.list('scope')[0].spent, 0);
  advance(21000);
  assert.throws(() => B.plan({ type: 'decision', ...target(v2.event), decision: 'accept' }), rejected('EXPIRED'));
});
test('P1 dropped submit/ACK responses resume with the same event and one budget reservation', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock, advance } = env;
  await env.open();
  const scope = await grant(env);
  const req = A.act(proposal(scope, clock() + 200000));
  const { synchronizer } = await import('./sync.mjs');
  const { fail } = await import('./common.mjs');
  const drop = (node, method) =>
    synchronizer(node.store, async (action, p) => {
      const result = await node.request(action, p);
      if (action === method && p.channel_id) fail('UNAVAILABLE');
      return result;
    });
  await drop(A, 'submit').tick();
  await drop(B, 'ack').tick();
  assert.equal(A.coop.lookup(req).state, 'accepted_local');
  advance(10000);
  await sync();
  assert.equal(A.coop.lookup(req).state, 'received');
  assert.equal(B.list('task').length, 1);
  B.act({ type: 'decision', decision: 'accept', ...target(req.event) });
  await drop(B, 'submit').tick();
  advance(10000);
  await sync();
  for (const n of [A, B]) {
    assert.equal(n.list('scope')[0].spent, 1);
    assert.equal(n.coop.events().items.filter((e) => e.kind === 'decision').length, 1);
  }
});

async function team(t, share_with) {
  const env = await pair(t),
    { A, B, sync, clock } = env;
  await env.open();
  const [a2, c] = await env.link(env.a, env.c, 'client');
  const A2 = owner(env.a, a2),
    C = owner(env.c, c);
  A2.coop.join(A2.peer_ref);
  C.coop.join(C.peer_ref);
  const all = async () => {
    await sync();
    await C.worker.tick();
    await sync();
    await C.worker.tick();
  };
  await all();
  const back = await grant(
    env,
    { per_task: 2, total: 6, snapshot: { api_version: 'v3', user_field: 'user_id' } },
    { actions: ['publish_contract'], fields: ['api_version', 'user_field'] }
  );
  const front = await grant(
    { ...env, A: A2, B: C, sync: all },
    { per_task: 3, total: 6, snapshot: {} },
    { actions: ['implement_client'], fields: ['api_version', 'client_field'] }
  );
  const base = { type: 'team_invite', project: 'course', until: clock() + 900000 };
  const { team_id } = A.act({ ...base, role: 'backend' }).event;
  A2.act({ ...base, team_id, role: 'client' });
  await all();
  for (const n of [B, C]) n.act({ type: 'team_response', team_id, join: true });
  await all();
  const first = target(
    A.act(proposal(back, clock() + 650000, { action: 'publish_contract', team_id, units: 2 })).event
  );
  const second = target(
    A2.act(proposal(front, clock() + 650000, { action: 'implement_client', team_id, units: 3, depends_on: [first] }))
      .event
  );
  await all();
  assert.throws(() => C.plan({ type: 'decision', ...second, decision: 'accept' }), rejected('DEPENDENCY_BLOCKED'));
  assert.throws(() => A2.plan({ type: 'dependencies', ...second }), rejected('DEPENDENCY_BLOCKED'));
  B.act({ type: 'decision', ...first, decision: 'accept' });
  runLocal(B.store, { peer_ref: B.peer_ref, ...first });
  const out = B.act({ type: 'deliver', ...first, until: clock() + 200000, share_with });
  await all();
  A.act({ type: 'review', ...first, verdict: 'accepted' });
  await all();
  return { ...env, A2, C, first, second, all, team_id, back, front, out };
}
test('P2 coordinator cannot use private evidence as a dependency or reuse another member’s artifact', async (t) => {
  const { A2, C, first, second, out } = await team(t, []);
  assert.throws(() => A2.plan({ type: 'dependencies', ...second }), rejected('SCOPE_DENIED'));
  assert.throws(
    () => C.coop.readArtifact({ peer_ref: C.peer_ref, ...first, artifact_ref: out.event.artifact_ref }),
    rejected('NOT_FOUND')
  );
  assert.equal(C.list('task')[0].state, 'blocked');
  assert.equal(C.list('scope')[0].spent, 0);
});
test('P2 loss of an upstream relationship invalidates reviewed inputs on a different active link', async (t) => {
  const { B, A2, C, second, all, clock } = await team(t, ['client']);
  A2.act({ type: 'dependencies', ...second });
  await all();
  C.act({ type: 'decision', ...second, decision: 'accept' });
  await all();
  const data = runLocal(C.store, { peer_ref: C.peer_ref, ...second });
  assert.deepEqual(data.data, { api_version: 'v3', client_field: 'user_id' });
  const pending = C.plan({ type: 'deliver', ...second, until: clock() + 60000 });
  B.coop.leave(B.peer_ref);
  await all();
  assert.equal(A2.list('task')[0].state, 'invalidated');
  assert.equal(C.list('task')[0].state, 'invalidated');
  assert.throws(() => C.decide(pending), rejected('NOT_ACTIVE'));
  assert.equal(C.list('task')[0].work_state, null);
});
test('P2 member exit revokes access without unpairing; same alias cannot receive an older task', async (t) => {
  const { A, B, C, team_id, first, second, all, out } = await team(t, ['client']);
  B.act({ type: 'team_leave', team_id });
  await all();
  assert.throws(
    () => A.coop.readArtifact({ peer_ref: A.peer_ref, ...first, artifact_ref: out.event.artifact_ref }),
    rejected('SCOPE_DENIED')
  );
  assert.equal(C.list('task')[0].state, 'invalidated');
  assert.throws(() => C.plan({ type: 'decision', ...second, decision: 'accept' }), rejected('DEPENDENCY_BLOCKED'));
  assert.equal(B.call('list').items[0].state, 'active');
});

test('P2 crossed cancellation and delivery preserve the reviewed result, budget and explicit refusal', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock } = env;
  await env.open();
  const scope = await grant(env);
  const key = target(A.act(proposal(scope, clock() + 180000)).event);
  await sync();
  B.act({ type: 'decision', ...key, decision: 'accept' });
  runLocal(B.store, { peer_ref: B.peer_ref, ...key });
  const delivery = B.act({ type: 'deliver', ...key, until: clock() + 90000 });
  A.act({ type: 'cancel', ...key, reason: 'late' });
  await sync();
  await sync();
  const current = A.list('task')[0];
  assert.equal(current.state, 'delivered');
  assert.equal(current.cancel_outcome, 'declined');
  assert.equal(current.sha256, delivery.event.sha256);
  assert.equal(A.list('scope')[0].spent, 1);
  assert.equal(B.list('scope')[0].spent, 1);
  const log = A.coop.events().items;
  assert.ok(log.some((e) => e.subject?.task_id === key.task_id && e.subject.stage === 'accept'));
  assert.ok(log.every((e) => !e.error && !JSON.stringify(e).includes('late')));
});

test('P1 retry after a pre-commit disconnect preserves proposal before cancellation', async (t) => {
  const env = await pair(t),
    { A, B, sync, clock, advance } = env;
  await env.open();
  const scope = await grant(env);
  const op = A.act(proposal(scope, clock() + 400000));
  const { synchronizer } = await import('./sync.mjs');
  const { fail } = await import('./common.mjs');
  await synchronizer(A.store, async (action, p) => {
    if (action === 'submit' && p.channel_id) fail('UNAVAILABLE');
    return A.request(action, p);
  }).tick();
  A.act({ type: 'cancel', ...target(op.event), reason: 'reconsider' });
  advance(20000);
  await sync();
  assert.equal(B.list('task')[0].state, 'cancel_requested');
  assert.deepEqual(
    B.coop
      .events()
      .items.slice(-2)
      .map((e) => e.kind),
    ['propose', 'cancel']
  );
  assert.equal(B.list('scope')[0].spent, 0);
});
