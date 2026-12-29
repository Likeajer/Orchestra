// Site principal and native RPC are fixtures; discovery, filesystem identity,
// role checks, control service and receipts use isolated real storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mobileDesktop} from './mobile-desktop.mjs';
import {initIdentity,desktopOwner} from './control-identity.mjs';
import {registry,openControl} from './control-service.mjs';
import {controlRpc} from './control-contract.mjs';

test('project grants discover existing and new user roots, with exact ownership, revocation and routing',async t=>{
  const root=mkdtempSync(join(realpathSync.native(tmpdir()),'desktop-projects-'));
  const home=join(root,'home'),bridgeRoot=join(root,'bridge'),sessions=join(home,'sessions');
  const dirs=['lab','code','lab-other'].map(d=>join(root,d));
  for(const path of [sessions,join(bridgeRoot,'tasks'),...dirs])mkdirSync(path,{recursive:true});
  initIdentity(root);
  const db=new DatabaseSync(join(home,'state_5.sqlite'));
  const history=new DatabaseSync(join(home,'thread_history_1.sqlite'));
  let service;
  t.after(async()=>{await service?.close();history.close();db.close();rmSync(root,{recursive:true,force:true})});
  db.exec('create table threads(id,cwd,name,archived,updated_at,source,thread_source,attached_thread_parent_id,originator,creator_user_id,creator_account_id)');
  history.exec('create table thread_turns(thread_id,turn_id,status,started_at,completed_at,rollout_ordinal)');
  const registryConfig=registry({device_ref:'fixture',command:process.execPath,enabled:true,projects:dirs.map((cwd,i)=>({
    project_ref:'p'+i,cwd,allow:['dispatch','message','wake'],approval:'preauthorized'}))});
  const a='a'.repeat(32),b='b'.repeat(32);
  const rules={grant_id:a,projects:['p0','p1','p2'],desktop:[],allow:['result'],desktop_projects:{
    expires_at:new Date(Date.now()+600000).toISOString(),owner_hmac:desktopOwner(root,'user','account'),open_queued:true,
    roots:['p0','p1'].map(project=>({project,scope:registryConfig.projects.get(project).scope}))}};
  const write=()=>writeFileSync(join(root,'control-capabilities.json'),JSON.stringify(rules));
  write();
  const native=new Map(),inputs=new Map(),goals=new Set();
  function add(cwd,name,user='user',source='user',fork=null){
    const id=randomUUID(),path=join(sessions,'rollout-'+id+'.jsonl');
    const meta={id,session_id:id,source:'vscode',originator:'Codex Desktop',thread_source:source,cwd,forked_from_id:fork};
    writeFileSync(path,JSON.stringify({type:'session_meta',payload:meta})+'\n');
    db.prepare("insert into threads values(?,?,?,0,200,'vscode',?,null,'Codex Desktop',?,'account')").run(id,cwd,name,source,user);
    history.prepare("insert into thread_turns values(?,?,'completed',100,200,1)").run(id,randomUUID());
    native.set(id,{id,sessionId:id,cwd,path,createdAt:100,updatedAt:200,source:'vscode',originator:'Codex Desktop',
      threadSource:null,canAcceptDirectInput:null,name,ephemeral:false,parentThreadId:null,attachedToThreadId:null,
      forkedFromId:null,status:{type:'notLoaded'}});
    return id;
  }
  const first=add(dirs[0],'same title');
  add(dirs[2],'outside');add(dirs[0],'foreign','someone');add(dirs[0],'unattributed',null);
  add(dirs[0],'child','user','subagent');add(dirs[0],'fork','user','user',first);
  const paused=add(dirs[0],'protected');goals.add(paused);
  const opened=[],queues=new Map();
  let connections=0;
  const gate={allowed:g=>g===a||g===b,permit:()=>true};
  const config=mobileDesktop(root,registryConfig,gate,{home,bridgeRoot,openThread:async(id,claim)=>{
    if(!await claim())return false;
    opened.push(id);return true;
  },rpcFactory:async()=>{
    connections++;
    return {close(){},async request(method,p){
      if(method==='thread/list')return {data:[native.get(p.includedThreadIds[0])],nextCursor:null};
      if(method==='thread/goal/get')return {goal:goals.has(p.threadId)?{status:'paused'}:null};
      if(method==='thread/queue/list')return {data:queues.get(p.threadId)??[],nextCursor:null};
      if(method==='thread/queue/add'){
        assert.ok(!inputs.has(p.threadId));inputs.set(p.threadId,p.input[0].text);
        const queuedSubmission={...p,id:randomUUID()};
        queues.set(p.threadId,[queuedSubmission]);return {queuedSubmission};
      }
      throw Error(method);
    }};
  }});
  service=await openControl({root,...config,host:{close:async()=>{}},accessGate:gate.allowed});
  const call=async(name,args={},actor=a)=>(await controlRpc(service,{identify:()=>actor})('tools/call',{name:'orchestra_'+name,arguments:args})).structuredContent;
  const search=()=>call('search_threads',{workspace_type:'desktop'});
  const page=await search();
  assert.equal(connections,1);
  assert.deepEqual(page.data.threads.map(x=>x.title).sort(),['protected','same title']);
  const blocked=page.data.threads.find(x=>x.title==='protected');
  assert.equal(blocked.state,'blocked');assert.equal(blocked.expected_revision,null);
  assert.deepEqual(blocked.capabilities,['read_metadata']);
  const second=add(dirs[1],'same title');
  const visible=(await search()).data.threads.filter(x=>x.title==='same title');
  assert.equal(visible.length,2);
  assert.equal((await call('search_threads',{workspace_type:'desktop'},b)).data.threads.length,0);
  const send=(s,id,actor=a)=>call('send_message',{device_ref:'fixture',thread_ref:s.thread_ref,expected_revision:s.expected_revision,
    request_id:id,message:'report '+s.project_ref,dry_run:false},actor);
  assert.equal((await send(visible[0],'wrong',b)).ok,false);
  const receipts=await Promise.all(visible.map((s,i)=>send(s,'report-'+i)));
  assert.ok(receipts.every(x=>x.data?.route==='desktop_queue'&&x.data.state==='queued'));
  assert.equal(inputs.get(first),'report p0');assert.equal(inputs.get(second),'report p1');
  assert.equal((await send(visible[0],'report-0')).data.operation_ref,receipts[0].data.operation_ref);
  // Advance only the temporary ledger. A second queued item and a new Goal
  // independently block navigation. Never resend or reopen the same operation.
  await config.activatePending(service.store);assert.deepEqual(opened,[]);
  service.store.run('UPDATE operations SET created=?',new Date(Date.now()-30000).toISOString());
  queues.get(first).push({id:'local'});goals.add(second);
  await config.activatePending(service.store);assert.deepEqual(opened,[]);
  queues.get(first).pop();goals.delete(second);
  await config.activatePending(service.store);await config.activatePending(service.store);
  assert.deepEqual(opened,[first,second]);assert.equal(inputs.size,2);
  db.prepare('update threads set archived=1 where id=?').run(first);
  assert.equal((await send(visible.find(s=>s.project_ref==='p0'),'archived')).ok,false);
  rules.desktop_projects.roots.pop();write();
  assert.equal((await send(visible.find(s=>s.project_ref==='p1'),'revoked')).ok,false);
  assert.equal((await search()).data.threads.some(t=>t.title==='protected'),true);
  assert.equal(inputs.size,2);
});
