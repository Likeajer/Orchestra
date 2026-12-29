import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopQueue } from './control-desktop.mjs';

const threadId = '019abcde-0000-7000-8000-0123456789ab';
const otherId = '019abcde-0000-7000-8000-0123456789ac';
const fixedTime = Date.parse('2026-12-27T00:00:00Z');

/** Real directory and SQLite fixtures; all app-server requests are recorded locally. */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dot-desktop-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home'), bridgeRoot = join(root, 'bridge'), cwd = join(root, 'project');
  const sessions = join(home, 'sessions');
  for (const directory of [sessions, cwd, join(bridgeRoot, 'tasks')]) mkdirSync(directory, { recursive: true });
  const path = join(sessions, `rollout-${threadId}.jsonl`);
  const userHeader = { type: 'session_meta', payload: { id: threadId, session_id: threadId, cwd, source: 'vscode', originator: 'codex_work_desktop', thread_source: 'user' } };
  writeFileSync(path, JSON.stringify(userHeader)+'\n');
  const thread = { id: threadId, sessionId: threadId, cwd, path, source: 'vscode', originator: 'codex_work_desktop',
    threadSource: 'user', parentThreadId: null, attachedToThreadId: null, forkedFromId: null, ephemeral: false,
    canAcceptDirectInput: null, status: { type: 'notLoaded' }, createdAt: 42, updatedAt: 50, name: 'Desktop test' };
  const request = { threadId, cwd, operationId: 'op-1', text: 'locally approved 中文' };
  const allowlist = [{ threadId, cwd, expiresAt: '2026-12-28T00:00:00Z' }];
  const state = { goal: null, archived: false, time: fixedTime, failAdd: false, badReceipt: false, queue: [], calls: [] };
  const queue = createDesktopQueue({ home, bridgeRoot, allowlist, now: () => state.time,
    rpcFactory: async () => {
      if(state.connectionErrors>0){
        state.connectionErrors--;
        throw Object.assign(Error('fixture busy'),{code:'ERR_SQLITE_ERROR'});
      }
      return {
      async request(method, params) {
        state.calls.push({ method, params });
        if (method === 'thread/list') {
          assert.deepEqual(params.includedThreadIds, [threadId]);
          assert.equal(params.archived, false);
          assert.equal(params.useStateDbOnly, true);
          return { data: state.archived ? [] : [{ ...thread }], nextCursor: null };
        }
        assert.equal(params.threadId, threadId);
        if (method === 'thread/goal/get') return { goal: state.goal };
        if (method === 'thread/queue/list') return { data: state.queue, nextCursor: null };
        if (method === 'thread/queue/add') {
          const item = { id: 'native-queue-1', clientUserMessageId: params.clientUserMessageId, input: params.input };
          state.queue.push(item);
          if (state.failAdd) throw Error('transport failed after delivery');
          return { queuedSubmission: state.badReceipt ? { ...item, clientUserMessageId: 'different' } : item };
        }
        throw Error(`Unexpected method ${method}`);
      },
      close() {},
    }},
  });
  return { root, home, bridgeRoot, cwd, thread, allowlist, state, queue, request, userHeader,
    adds: () => state.calls.filter(call => call.method === 'thread/queue/add') };
}

test('exact approved root queues native text using a stable operation identity', async t => {
  const f = fixture(t);
  const inspected = await f.queue.inspect(f.request);
  assert.equal(inspected.state, 'available');
  assert.match(inspected.revision, /^[a-f0-9]{64}$/u);
  assert.deepEqual(await f.queue.inspect(f.request), inspected);
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision: inspected.revision }), { state: 'queued' });
  assert.equal(f.adds().length, 1);
  assert.equal(f.adds()[0].params.threadId, threadId);
  assert.deepEqual(f.adds()[0].params.input, [{ type: 'text', text: f.request.text }]);
  assert.match(f.adds()[0].params.clientUserMessageId, /^orchestra-dot-[a-f0-9]{64}$/u);
  assert.deepEqual(await f.queue.observe(f.request), { state: 'queued' });
  // A native item with the exact operation identity is adopted without a second append.
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision: inspected.revision }), { state: 'queued' });
  assert.equal(f.adds().length, 1);
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision: inspected.revision, text: 'different' }), { state: 'unknown' });
  assert.equal(f.adds().length, 1);
  f.state.queue.length = 0;
  assert.deepEqual(await f.queue.observe(f.request), { state: 'unknown' });
  assert.ok(f.state.calls.every(call => ['thread/list', 'thread/goal/get', 'thread/queue/list', 'thread/queue/add', 'thread/turns/list'].includes(call.method)));
});

test('whitelist, real cwd, expiry and changed native revision fail closed before add', async t => {
  const f = fixture(t);
  assert.equal((await f.queue.inspect({ ...f.request, threadId: otherId })).state, 'unavailable');
  assert.equal((await f.queue.inspect({ ...f.request, threadId: 'Desktop test' })).state, 'unavailable');
  assert.equal((await f.queue.inspect({ ...f.request, cwd: f.root })).state, 'unavailable');
  assert.equal(f.state.calls.length, 0);
  const inspected = await f.queue.inspect(f.request);
  f.thread.updatedAt++;
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision: inspected.revision }), { state:'failed',code:'STALE_TARGET' });
  f.thread.updatedAt--;
  f.state.time = Date.parse(f.allowlist[0].expiresAt);
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision: inspected.revision }), { state:'failed',code:'FORBIDDEN' });
  assert.equal(f.adds().length, 0);
});

test('Desktop output churn cannot invalidate a queued append, but a new turn or queue generation must',async t=>{
  const f=fixture(t);
  const turns=new DatabaseSync(join(f.home,'thread_history_1.sqlite'));
  const queue=new DatabaseSync(join(f.home,'queue_1.sqlite'));
  turns.exec('CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,rollout_ordinal)');
  turns.exec('CREATE TABLE thread_items(thread_id,turn_id,item_type,rollout_ordinal)');
  turns.prepare("INSERT INTO thread_turns VALUES(?,?,'inProgress',100,null,1)").run(threadId,otherId);
  queue.exec('CREATE TABLE queued_thread_revisions(thread_id,revision)');
  queue.prepare('INSERT INTO queued_thread_revisions VALUES(?,1)').run(threadId);
  try{
    const {revision}=await f.queue.inspect(f.request);
    turns.prepare("INSERT INTO thread_items VALUES(?,?,'agentMessage',2)").run(threadId,otherId);
    for(let i=0;i<8;i++){
      f.thread.updatedAt+=5;
      assert.equal((await f.queue.inspect(f.request)).revision,revision);
    }
    turns.exec("UPDATE thread_turns SET status='completed', completed_at=150");
    assert.equal((await f.queue.inspect(f.request)).revision,revision);
    queue.exec('UPDATE queued_thread_revisions SET revision=2');
    assert.equal((await f.queue.enqueue({...f.request,revision})).code,'STALE_TARGET');
    const changed=await f.queue.inspect(f.request);
    turns.prepare("INSERT INTO thread_turns VALUES(?,?,'inProgress',200,null,2)").run(threadId,threadId);
    assert.equal((await f.queue.enqueue({...f.request,revision:changed.revision})).code,'STALE_TARGET');
    assert.equal(f.adds().length,0);
    const beforeSteer=await f.queue.inspect(f.request);
    turns.prepare("INSERT INTO thread_items VALUES(?,?,'userMessage',3)").run(threadId,threadId);
    assert.equal((await f.queue.enqueue({...f.request,revision:beforeSteer.revision})).code,'STALE_TARGET');
    const latest=await f.queue.inspect(f.request);
    f.thread.updatedAt++;
    assert.equal((await f.queue.enqueue({...f.request,revision:latest.revision})).state,'queued');
    assert.equal(f.adds().length,1);
  }finally{queue.close();turns.close()}
});

test('a late receipt uses only matching indexed input even after many newer turns',async t=>{
  const f=fixture(t),{revision}=await f.queue.inspect(f.request);
  await f.queue.enqueue({...f.request,revision});
  const submitted=f.state.queue.pop();
  const db=new DatabaseSync(join(f.home,'thread_history_1.sqlite'));
  try{
    db.exec('CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,rollout_ordinal);'+
      'CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,rollout_ordinal)');
    const add=db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)');
    const user=JSON.stringify({type:'userMessage',clientId:submitted.clientUserMessageId,content:submitted.input});
    add.run(threadId,otherId,'userMessage',user,1);
    add.run(threadId,otherId,'agentMessage',JSON.stringify({phase:'final_answer',text:'exact answer'}),2);
    for(let i=0;i<10;i++)db.prepare("INSERT INTO thread_turns VALUES(?,?,'completed',1,2,?)").run(threadId,i?'later-'+i:otherId,i);
    const a={...f.request,readResult:true};
    assert.deepEqual(await f.queue.observe(a),{state:'completed',resultText:'exact answer'});
    assert.equal((await f.queue.observe({...a,text:'other'})).state,'unknown');
    add.run(threadId,otherId,'userMessage','{}',3);
    assert.equal((await f.queue.observe(a)).resultText,null);
    assert.equal(f.adds().length,1);
  }finally{db.close()}
});

test('archive, Goal (including paused), fork, child, missing identity and wrong originator fail closed', async t => {
  const f = fixture(t);
  const cases = [
    [f.state, 'archived', true],
    [f.state, 'goal', { status: 'paused' }],
    [f.state, 'goal', { status: 'complete' }],
    [f.thread, 'parentThreadId', otherId],
    [f.thread, 'attachedToThreadId', otherId],
    [f.thread, 'forkedFromId', otherId],
    [f.thread, 'parentThreadId', undefined],
    [f.thread, 'canAcceptDirectInput', false],
    [f.thread, 'canAcceptDirectInput', undefined],
    [f.thread, 'status', { type: 'systemError' }],
    [f.thread, 'originator', 'codex_cli_rs'],
    [f.thread, 'threadSource', 'subagent'],
    [f.thread, 'cwd', realpathSync(f.root)],
  ];
  for (const [object, key, value] of cases) {
    const old = object[key]; object[key] = value;
    assert.equal((await f.queue.inspect(f.request)).state, 'unavailable', key);
    object[key] = old;
  }
  assert.equal((await f.queue.inspect(f.request)).state, 'available');
  assert.equal(f.adds().length, 0);
});

test('a missing indexed source requires the matching positive native user header', async t => {
  const f = fixture(t);
  f.thread.threadSource = null;
  assert.equal((await f.queue.inspect(f.request)).state, 'available');
  const wrong = structuredClone(f.userHeader); wrong.payload.thread_source = 'subagent';
  writeFileSync(f.thread.path, JSON.stringify(wrong)+'\n');
  assert.equal((await f.queue.inspect(f.request)).state, 'unavailable');
  assert.equal(f.adds().length, 0);
});

test('local Bridge manager identity, pending commit, team registration and unreadable registry deny access', async t => {
  const f = fixture(t);
  const folder = join(f.bridgeRoot, 'tasks', 'task_fixture');
  mkdirSync(folder);
  const snapshot = managerThreadId => ({ taskId: 'task_fixture', manifest: { managerThreadId } });
  const file = join(folder, 'task.json');
  writeFileSync(file, JSON.stringify(snapshot(otherId)));
  assert.equal((await f.queue.inspect(f.request)).state, 'available');
  for (const value of [threadId, f.thread.name]) {
    writeFileSync(file, JSON.stringify(snapshot(value)));
    assert.equal((await f.queue.inspect(f.request)).state, 'unavailable');
  }
  writeFileSync(file, JSON.stringify(snapshot(otherId)));
  const pending = join(folder, 'pending.json');
  writeFileSync(pending, JSON.stringify({ snapshot: snapshot(threadId) }));
  assert.equal((await f.queue.inspect(f.request)).state, 'unavailable');
  writeFileSync(pending, JSON.stringify({ snapshot: snapshot(otherId) }));
  mkdirSync(join(f.bridgeRoot, 'manager'));
  const watchdog = join(f.bridgeRoot, 'manager', 'manager-watchdog.json');
  writeFileSync(watchdog, JSON.stringify({records:{task_fixture:{binding:{originalThreadId:otherId,currentExecutionId:threadId}}}}));
  assert.equal((await f.queue.inspect(f.request)).state, 'unavailable');
  writeFileSync(watchdog, JSON.stringify({records:{}}));
  mkdirSync(join(f.home, 'orchestra'));
  const db = new DatabaseSync(join(f.home, 'orchestra', 'team.sqlite'));
  try {
    db.exec('CREATE TABLE teams(project TEXT, parent TEXT, body TEXT)');
    db.prepare('INSERT INTO teams VALUES(?,?,?)').run(f.cwd, threadId, '{}');
    assert.equal((await f.queue.inspect(f.request)).state, 'unavailable');
    db.exec('DELETE FROM teams');
    assert.equal((await f.queue.inspect(f.request)).state, 'available');
    writeFileSync(file, '{');
    assert.equal((await f.queue.inspect(f.request)).state, 'unavailable');
  } finally { db.close(); }
  assert.equal(f.adds().length, 0);
});

test('transport failure after native append stays unknown until actual queue membership is observed', async t => {
  const f = fixture(t);
  f.state.connectionErrors=1;
  const { revision } = await f.queue.inspect(f.request);
  assert.ok(revision);
  f.state.connectionErrors=3;
  assert.deepEqual(await f.queue.enqueue({...f.request,revision}),{state:'failed',code:'SOURCE_UNAVAILABLE'});
  assert.equal(f.adds().length,0);
  f.state.connectionErrors=2;
  f.state.failAdd = true;
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision }), { state: 'unknown' });
  assert.deepEqual(await f.queue.observe(f.request), { state: 'queued' });
  f.state.queue.length = 0;
  assert.deepEqual(await f.queue.observe(f.request), { state: 'unknown' });
  assert.equal(f.adds().length, 1);
  f.state.failAdd = false; f.state.badReceipt = true;
  assert.deepEqual(await f.queue.enqueue({ ...f.request, revision, operationId: 'op-2' }), { state: 'unknown' });
  assert.equal(f.adds().length, 2);
});
