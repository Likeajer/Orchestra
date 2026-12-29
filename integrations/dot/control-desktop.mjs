import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const defaultBridgeRoot = resolve(import.meta.dirname, '../../.bridge-data');
const desktopOriginators = new Set(['codex_work_desktop', 'codex_desktop', 'Codex Desktop']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable = () => ({ revision: '', state: 'unavailable' });
const unknown = () => ({ state: 'unknown' });
const unsent = code => ({state:'failed',code});

// The caller owns the durable operation journal and the one-time local approval.
// This ID is the native receipt identity, independent of mutable approvals and text.
function clientMessageId(operationId) {
  if (typeof operationId !== 'string' || !operationId || operationId.length > 256) throw Error('operation identity');
  return `orchestra-dot-${digest(operationId)}`;
}

function pathKey(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw Error('absolute path required');
  const canonical = realpathSync.native(path);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function directoryKey(path) {
  const key = pathKey(path);
  if (!statSync(key).isDirectory()) throw Error('not a directory');
  return key;
}

function exists(path) {
  try { lstatSync(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function json(path) { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')); }

function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function collectBinding(binding,protectedIds){
  if(!record(binding)||typeof binding.originalThreadId!=='string'||
    binding.currentExecutionId!==undefined&&typeof binding.currentExecutionId!=='string')throw Error('invalid binding');
  protectedIds.add(binding.originalThreadId);
  if(binding.currentExecutionId)protectedIds.add(binding.currentExecutionId);
}
function collectTask(task,taskId,protectedIds){
  if(!record(task)||task.taskId!==taskId||!record(task.manifest))throw Error('invalid task');
  const {managerThreadId,managerBinding}=task.manifest;
  if(managerThreadId!==undefined){
    if(typeof managerThreadId!=='string')throw Error('invalid manager');
    protectedIds.add(managerThreadId);
  }
  if(managerBinding!==undefined)collectBinding(managerBinding,protectedIds);
}

// One snapshot for a directory read. A real send always reads fresh role data,
// including pending commits, before calling the queue writer.
function roleSnapshot(home,bridgeRoot){
  const ids=new Set(),teams=[];
  const tasks=join(bridgeRoot,'tasks');
  for(const entry of readdirSync(tasks,{withFileTypes:true})){
    if(!entry.isDirectory()){
      if(entry.isSymbolicLink()||entry.name.startsWith('task_'))throw Error('invalid task directory');
      continue;
    }
    const folder=join(tasks,entry.name),pending=join(folder,'pending.json');
    collectTask(json(join(folder,'task.json')),entry.name,ids);
    if(exists(pending))collectTask(json(pending).snapshot,entry.name,ids);
  }
  const watchdog=join(bridgeRoot,'manager','manager-watchdog.json');
  if(exists(watchdog)){
    const records=json(watchdog).records;
    if(!record(records))throw Error('invalid watchdog');
    for(const entry of Object.values(records))collectBinding(entry?.binding,ids);
  }
  const team=join(home,'orchestra','team.sqlite');
  if(exists(team)){
    const db=new DatabaseSync(team,{readOnly:true});
    try{
      for(const row of db.prepare('SELECT parent,body,json_valid(body) AS valid FROM teams').iterate()){
        if(!row.valid||typeof row.body!=='string')throw Error('invalid team');
        ids.add(row.parent);teams.push(row.body);
      }
    }finally{db.close()}
  }
  const dot=join(bridgeRoot,'dot-private'),projects=join(dot,'projects');
  const register=file=>{
    const binding=json(file);
    if(!record(binding)||!uuid.test(binding.parent))throw Error('invalid team');
    ids.add(binding.parent);
  };
  if(exists(join(dot,'team.json')))register(join(dot,'team.json'));
  if(exists(projects))for(const entry of readdirSync(projects,{withFileTypes:true})){
    if(!entry.isDirectory()||!/^[a-f0-9]{64}$/.test(entry.name))throw Error('invalid project');
    register(join(projects,entry.name,'team.json'));
  }
  return ({threadId,name})=>!ids.has(threadId)&&!(name&&ids.has(name))&&!teams.some(body=>body.includes(threadId));
}

export function isDesktopThreadUnmanaged({home,bridgeRoot,threadId,name}){
  try{return roleSnapshot(home,bridgeRoot)({threadId,name})}catch{return false}
}

async function localRpc({ command, home }) {
  // The isolated control build supplies the method-restricted JSON-RPC transport.
  const { connectDesktopQueueRpc } = await import('./control-queue.mjs');
  return connectDesktopQueueRpc({ command, home });
}

/** Some native Host versions omit the optional analytics classification in indexed
 * reads. The original session header can prove a root user session in that case.
 */
function rootUserHeader(path, thread, cwd) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const lineEnd = buffer.subarray(0, length).indexOf(10);
    if (lineEnd < 0) return false;
    const header = JSON.parse(buffer.toString('utf8', 0, lineEnd));
    const meta = header.payload;
    const source = thread.source === 'appServer' ? 'mcp' : thread.source;
    return header.type === 'session_meta' && meta?.id === thread.id && meta.session_id === thread.id &&
      meta.originator === thread.originator && meta.source === source && meta.thread_source === 'user' &&
      !meta.parent_thread_id && !meta.forked_from_id && !meta.attached_to_thread_id && directoryKey(meta.cwd) === cwd;
  } finally { closeSync(fd); }
}

function materialized(thread, threadId, cwd, home) {
  if (thread?.id !== threadId || thread.sessionId !== threadId || thread.parentThreadId !== null ||
      thread.attachedToThreadId !== null || thread.forkedFromId !== null || thread.ephemeral !== false ||
      !['user', null].includes(thread.threadSource) || !desktopOriginators.has(thread.originator) ||
      !['vscode', 'appServer'].includes(thread.source) || ![true, null].includes(thread.canAcceptDirectInput) ||
      !['notLoaded', 'idle', 'active'].includes(thread.status?.type) ||
      (thread.name !== null && typeof thread.name !== 'string') ||
      !Number.isSafeInteger(thread.createdAt) || thread.createdAt <= 0 ||
      !Number.isSafeInteger(thread.updatedAt) || thread.updatedAt < thread.createdAt) return false;
  if (directoryKey(thread.cwd) !== cwd) return false;
  const sessions = directoryKey(join(home, 'sessions'));
  const path = pathKey(thread.path);
  const child = relative(sessions, path);
  if (!child || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`) ||
      !path.endsWith(`${threadId}.jsonl`) || !statSync(path).isFile()) return false;
  // The Store build reports a human-readable originator but may omit the
  // indexed source. Require the materialized root header for that variant.
  return (thread.originator !== 'Codex Desktop' && thread.threadSource === 'user') || rootUserHeader(path, thread, cwd);
}

// Cross-process turns/list may synthesize "interrupted" for a live turn that
// this reader does not own. Read the owner's persisted status, never its text.
function turnStatus(home,threadId,rollout,turnId) {
  const file=join(home,'thread_history_1.sqlite');
  if(exists(file)){
    const db=new DatabaseSync(file,{readOnly:true,timeout:500});
    try{
      const select='SELECT turn_id,status,started_at,completed_at FROM thread_turns WHERE thread_id=?';
      const row=turnId?db.prepare(select+' AND turn_id=?').get(threadId,turnId):
        db.prepare(select+' ORDER BY rollout_ordinal DESC LIMIT 1').get(threadId);
      if(row&&!turnId&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_items'").get()){
        // A real user steer within the same turn is a new input. Assistant
        // deltas, tool completions and changes to status do not advance it.
        row.input=db.prepare("SELECT rollout_ordinal FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type='userMessage' "+
          "ORDER BY rollout_ordinal DESC LIMIT 1").get(threadId,row.turn_id)?.rollout_ordinal;
      }
      if(row)return row;
    }finally{db.close()}
  }
  // Legacy rollouts may not have a history projection. Read only complete
  // lines from a bounded tail of the verified thread; retain lifecycle facts.
  const fd=openSync(rollout,'r');
  try{
    const size=statSync(rollout).size,start=Math.max(0,size-2*1024*1024);
    const buf=Buffer.alloc(size-start);
    const n=readSync(fd,buf,0,buf.length,start);
    const lines=buf.toString('utf8',0,n).split('\n');
    for(let i=lines.length-2;i>=(start?1:0);i--){
      if(!/task_started|task_complete|turn_aborted/.test(lines[i]))continue;
      const {type,payload:p,timestamp}=JSON.parse(lines[i]);
      if(type!=='event_msg'||!uuid.test(p?.turn_id)||turnId&&p.turn_id!==turnId)continue;
      const status={task_started:'inProgress',task_complete:'completed',turn_aborted:'interrupted'}[p.type];
      if(typeof status==='string')return {status,turn_id:p.turn_id,started_at:Math.floor(Date.parse(timestamp)/1000)};
    }
  }finally{closeSync(fd)}
}
// updatedAt moves on each model or tool output. Only input boundaries and
// native queue changes invalidate a pending append to the same concrete root.
function appendVersion(home,thread,cwd,expiresAt){
  const id=thread.id,turn=turnStatus(home,id,thread.path);
  let generation=null;
  const file=join(home,'queue_1.sqlite');
  if(exists(file)){
    const db=new DatabaseSync(file,{readOnly:true,timeout:500});
    try{generation=db.prepare('SELECT revision FROM queued_thread_revisions WHERE thread_id=?').get(id)?.revision??0}
    finally{db.close()}
  }
  // Legacy roots without a verifiable turn retain the conservative timestamp guard.
  const anchor=digest(['append-v2',id,cwd,expiresAt,thread.createdAt,pathKey(thread.path),turn?.turn_id??thread.updatedAt,turn?.input]);
  return {turn,anchor,revision:digest([anchor,generation])};
}

// Read the indexed, exact submission rather than pulling five entire research
// turns over stdio. Late receipts remain verifiable after many newer turns.
function indexedDelivery(home,threadId,id,matches,readResult){
  const file=join(home,'thread_history_1.sqlite');
  if(!exists(file))return;
  const db=new DatabaseSync(file,{readOnly:true,timeout:500});
  try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_items'").get())return;
    db.exec('BEGIN');
    const found=db.prepare("SELECT turn_id,item_json FROM thread_items WHERE thread_id=? AND item_type='userMessage' "+
      "AND json_extract(item_json,'$.clientId')=? LIMIT 2").all(threadId,id);
    if(!found.length){
      // An indexed thread with no matching item is not proof of a rejection.
      if(db.prepare('SELECT 1 FROM thread_turns WHERE thread_id=? LIMIT 1').get(threadId))return unknown();
      return; // legacy, no projection for this thread
    }
    const turn=found[0].turn_id;
    if(found.length!==1||!uuid.test(turn)||!matches(JSON.parse(found[0].item_json).content))return unknown();
    const status=db.prepare('SELECT status FROM thread_turns WHERE thread_id=? AND turn_id=?').get(threadId,turn)?.status;
    if(status==='failed'||status==='interrupted')return {state:'failed'};
    if(status!=='completed')return {state:status==='inProgress'?'started':'delivered'};
    if(!readResult)return {state:'completed'};
    const users=db.prepare("SELECT count(*) n FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type='userMessage'").get(threadId,turn);
    if(users.n!==1)return {state:'completed',resultText:null};
    const final=db.prepare("SELECT item_json FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type='agentMessage' "+
      "AND coalesce(json_extract(item_json,'$.phase'),'final_answer')='final_answer' ORDER BY rollout_ordinal DESC LIMIT 1").get(threadId,turn);
    const text=final&&JSON.parse(final.item_json).text;
    return {state:'completed',resultText:typeof text==='string'?text:null};
  }finally{db.close()}
}

function activity(turn, queue) {
  const depth = queue.nextCursor === null ? queue.data.length : null;
  const state = turn?.status === 'inProgress' ? 'running' :
    queue.data.length ? 'queued' :
    depth === 0 && ['completed','interrupted','failed'].includes(turn?.status) ? 'idle' : 'unknown';
  const at = turn?.completed_at ?? turn?.started_at;
  return {state,queue_depth:depth,last_turn_status:turn?.status??null,
    last_active:Number.isSafeInteger(at)?new Date(at*1000).toISOString():null,observed_at:new Date().toISOString()};
}

/** A separate Dot adapter. The allowlist and optional policy are supplied by local code only.
 * No turn lifecycle RPC is issued. The receiver decides when to consume queued input.
 */
export function createDesktopQueue({ command, home, bridgeRoot = process.env.CDX_DSH_DATA_DIR || defaultBridgeRoot,
  allowlist = [], isUnmanaged = isDesktopThreadUnmanaged, rpcFactory = localRpc, now = Date.now } = {}) {

  // Re-evaluate a function-backed whitelist on every call, including the last pre-add check.
  async function grant(threadId, cwd) {
    if (!uuid.test(threadId) || !isAbsolute(home) || !isAbsolute(bridgeRoot)) return null;
    const key = directoryKey(cwd);
    const entries = typeof allowlist === 'function' ? await allowlist(threadId) : allowlist;
    if (!Array.isArray(entries)) return null;
    const matches = entries.filter(entry => entry?.threadId === threadId);
    if (matches.length !== 1) return null;
    const entry = matches[0];
    if (typeof entry.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/u.test(entry.expiresAt) ||
        !(Date.parse(entry.expiresAt) > now()) || directoryKey(entry.cwd) !== key) return null;
    return { cwd: key, expiresAt: entry.expiresAt };
  }

  async function connect() {
    if (rpcFactory === localRpc && (typeof command !== 'string' || !isAbsolute(command))) throw Error('explicit local Host command required');
    // Two short-lived readers can overlap while the previous Host releases
    // its SQLite files. Only retry the initial read-only connection handshake.
    // Never wrap a queue write, an authorization decision, or an entire operation.
    for(const pause of [0,100,300]){
      if(pause)await delay(pause);
      try{return await rpcFactory({command,home})}
      catch(e){if(e.code!=='ERR_SQLITE_ERROR'||pause===300)throw e}
    }
  }

  /** Read exactly the whitelisted root and confirm it remains active, unmanaged and goal-free. */
  async function probe(rpc, threadId, cwd, directoryCheck) {
    const approved = await grant(threadId, cwd);
    if (!approved) return unavailable();
    const result = await rpc.request('thread/list', { includedThreadIds: [threadId], archived: false, useStateDbOnly: true,
      modelProviders: [], sourceKinds: ['vscode', 'appServer'], limit: 2 });
    if (!Array.isArray(result?.data) || result.data.length !== 1 || result.nextCursor !== null) return unavailable();
    const thread = result.data[0];
    if (!materialized(thread, threadId, approved.cwd, home)) return unavailable();
    if ((await rpc.request('thread/goal/get', { threadId }))?.goal !== null ||
        await (directoryCheck??isUnmanaged)({ home, bridgeRoot, threadId, cwd: approved.cwd, name: thread.name }) !== true)
      return directoryCheck?{state:'protected'}:unavailable();
    const current = await grant(threadId, cwd);
    if (!current || current.expiresAt !== approved.expiresAt) return unavailable();
    return {rollout:thread.path,...appendVersion(home,thread,approved.cwd,approved.expiresAt),state:'available'};
  }

  // Queue disappearance alone can mean consumption, deletion, or loss of visibility.
  async function queueItem(rpc, threadId, id) {
    let cursor;
    const seen = new Set();
    for (let page = 0; page < 100; page++) {
      const result = await rpc.request('thread/queue/list', { threadId, limit: 100, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(result?.data) || !result.data.every(item => typeof item?.id === 'string' && item.id && typeof item.clientUserMessageId === 'string')) throw Error('queue receipt');
      const matching = result.data.find(item => item.clientUserMessageId === id);
      if (matching) return matching;
      if (result.nextCursor === null) return undefined;
      if (typeof result.nextCursor !== 'string' || !result.nextCursor || seen.has(result.nextCursor)) throw Error('queue cursor');
      cursor = result.nextCursor;
      seen.add(cursor);
    }
    throw Error('incomplete queue');
  }

  function sameInput(item, text) {
    return Array.isArray(item.input) && item.input.length === 1 && item.input[0]?.type === 'text' && item.input[0].text === text;
  }

  // Reuse one read-only transport and one role snapshot across a directory
  // query. The per-target native identity and Goal checks remain independent.
  async function inspectOne(rpc,threadId,cwd,liveStatus,roles){
    const {rollout,turn,...live}=await probe(rpc,threadId,cwd,roles);
    if(live.state!=='available')return live;
    const queue=await rpc.request('thread/queue/list',{threadId,limit:liveStatus?100:1});
    if(!Array.isArray(queue?.data)||!(queue.nextCursor===null||typeof queue.nextCursor==='string'))return unavailable();
    return liveStatus?{...live,activity:activity(turn,queue)}:live;
  }
  return {
    // A cold Desktop thread may need a navigation. Only a single known
    // submission in an idle, unchanged root is eligible. This never sends.
    async confirmPending({threadId,cwd,operationId,textHash,anchor}){
      let rpc;
      try{
        if(!await grant(threadId,cwd))return false;
        rpc=await connect();
        const live=await probe(rpc,threadId,cwd);
        // This operation itself changed the queue generation. Match the input
        // boundary plus exact, sole queue entry instead of the pre-add generation.
        if(!anchor||live.state!=='available'||live.anchor!==anchor)return false;
        const queue=await rpc.request('thread/queue/list',{threadId,limit:2});
        if(queue.nextCursor!==null||queue.data?.length!==1)return false;
        const [item]=queue.data;
        if(item.clientUserMessageId!==clientMessageId(operationId)||item.input?.length!==1||
          item.input[0].type!=='text'||digest(item.input[0].text)!==textHash)return false;
        const last=turnStatus(home,threadId,live.rollout);
        return last?.status==='completed';
      }catch{return false}
      finally{await rpc?.close()}
    },
    async inspectMany(entries){
      const result=new Map();
      if(!entries.length)return result;
      let rpc;
      try{
        const roles=isUnmanaged===isDesktopThreadUnmanaged?roleSnapshot(home,bridgeRoot):isUnmanaged;
        rpc=await connect();
        for(const {threadId,cwd} of entries){
          try{result.set(threadId,await inspectOne(rpc,threadId,cwd,true,roles))}
          catch{result.set(threadId,unavailable())}
        }
      }catch{/* Missing role state or native reader leaves all other entries unavailable. */}
      finally{await rpc?.close()}
      return result;
    },
    async inspect({ threadId, cwd, liveStatus=false }) {
      let rpc;
      try {
        if (!await grant(threadId, cwd)) return unavailable();
        rpc = await connect();
        return await inspectOne(rpc,threadId,cwd,liveStatus);
      } catch { return unavailable(); }
      finally { await rpc?.close(); }
    },
    async enqueue({ threadId, cwd, revision, text, operationId, beforeSubmit }) {
      let rpc,attempted=false;
      try {
        const id = clientMessageId(operationId);
        if(typeof text!=='string'||!text.trim())return unsent('INVALID_ARGUMENT');
        if(!await grant(threadId,cwd))return unsent('FORBIDDEN');
        rpc = await connect();
        const live = await probe(rpc, threadId, cwd);
        if(live.state!=='available')return unsent('THREAD_BLOCKED');
        const prior = await queueItem(rpc, threadId, id);
        if (prior) return sameInput(prior, text) ? { state: 'queued' } : unknown();
        if(live.revision!==revision)return unsent('STALE_TARGET');
        // Queue scanning can take time. Recheck the target, goal and local roles just before add.
        const current = await probe(rpc, threadId, cwd);
        if(current.state!=='available')return unsent('THREAD_BLOCKED');
        if(current.revision!==revision)return unsent('STALE_TARGET');
        try { beforeSubmit?.(); } catch(e) { return unsent(e.controlCode??'FORBIDDEN'); }
        attempted=true;
        // The durable caller marks sending before this single RPC and never resubmits uncertainty.
        const receipt = await rpc.request('thread/queue/add', { threadId, input: [{ type: 'text', text }], clientUserMessageId: id });
        if (typeof receipt?.queuedSubmission?.id !== 'string' || !receipt.queuedSubmission.id ||
            receipt.queuedSubmission.clientUserMessageId !== id || !sameInput(receipt.queuedSubmission, text)) return unknown();
        return { state: 'queued' };
      } catch { return attempted?unknown():unsent('SOURCE_UNAVAILABLE'); }
      finally { await rpc?.close(); }
    },
    async observe({ threadId, cwd, operationId, textHash, text, readResult=false }) {
      let rpc;
      try {
        const id = clientMessageId(operationId);
        if (!await grant(threadId, cwd)) return unknown();
        rpc = await connect();
        const live=await probe(rpc,threadId,cwd);
        if (live.state !== 'available') return unknown();
        const expected = textHash ?? (typeof text==='string' ? digest(text) : undefined);
        const matches = input => input?.length === 1 && input[0].type === 'text' && digest(input[0].text) === expected;
        const pending = await queueItem(rpc, threadId, id);
        if (pending) return matches(pending.input) ? { state: 'queued' } : unknown();
        const indexed=indexedDelivery(home,threadId,id,matches,readResult);
        if(indexed)return indexed;
        // Match the exact native client ID and input. Only the enrolled Mobile
        // route may return a final answer from a single-input matched turn.
        const turns = await rpc.request('thread/turns/list', { threadId, limit: 5, sortDirection: 'desc', itemsView: 'full' });
        const hits = turns.data.filter(turn => turn.items.some(item => item.type === 'userMessage' &&
          item.clientId === id && matches(item.content)));
        if (hits.length !== 1 || !uuid.test(hits[0].id)) return unknown();
        const status = readResult?turnStatus(home,threadId,live.rollout,hits[0].id)?.status:hits[0].status;
        if(!status)return unknown();
        if (status === 'completed') {
          if(!readResult)return {state:'completed'};
          if(hits[0].status!=='completed')return {state:'started'}; // refresh an older item snapshot
          const users=hits[0].items.filter(item=>item.type==='userMessage');
          const final=hits[0].items.findLast(item=>item.type==='agentMessage'&&
            (item.phase==='final_answer'||item.phase==null)&&typeof item.text==='string');
          return {state:'completed',resultText:users.length===1?final?.text??null:null};
        }
        if (status === 'failed' || status === 'interrupted') return { state: 'failed' };
        return { state: status === 'inProgress' ? 'started' : 'delivered' };
      } catch { return unknown(); }
      finally { await rpc?.close(); }
    },
  };
}
