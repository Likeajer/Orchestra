import {realpathSync,statSync} from 'node:fs';
import {join,relative} from 'node:path';
import {digest} from './control-values.mjs';
import {actions,errorCode,policySchema,reject} from './control-contract.mjs';
import {fresh,openControlStore,reference,requestKey} from './control-store.mjs';
import {acquireWriterLease,createScheduler} from './control-scheduler.mjs';
import {managerTarget} from './control-wake.mjs';
import {turnControls} from './control-turns.mjs';

// Bind a grant to the registered physical directory, including replacements at the same path.
export function directory(cwd){
  const path=realpathSync.native(cwd),s=statSync(path,{bigint:true});
  if(!s.isDirectory()||relative(cwd,path)!=='')reject('STALE_TARGET');
  return reference(path,String(s.dev),String(s.ino));
}
export function registry(raw){
  const config=policySchema.parse(raw);
  if(!config.enabled)reject('DISABLED');
  const projects=new Map(),desktop=new Map(),paths=new Set(),native=new Set();
  for(const p of config.projects){
    const location=directory(p.cwd);
    if(projects.has(p.project_ref)||paths.has(location))reject('INVALID_ARGUMENT');
    paths.add(location);
    const scope=reference(config.device_ref,p.project_ref,location);
    const project={...p,location,scope};
    projects.set(p.project_ref,project);
    for(const d of p.desktop){
      if(native.has(d.threadId)||!config.desktopHome||!p.allow.includes('message'))reject('INVALID_ARGUMENT');
      native.add(d.threadId);
      const ref=reference(scope,'desktop',d.threadId);
      desktop.set(ref,{...d,cwd:p.cwd,project,ref});
    }
  }
  return {config,projects,desktop};
}

// A writer lease fences both the control ledger and the dedicated Codex home.
// All CLI decisions are consumed here, never inside the public MCP handler.
export async function openControl({root,registry:{config,projects,desktop},host,queue,wakes,enabled=()=>true,notify,accessGate,permit,owns,workshop,matches,refresh}){
  if(permit&&!accessGate)reject('FORBIDDEN');
  if([...projects.values()].some(p=>p.development)&&(!workshop||!permit||!accessGate))reject('FORBIDDEN');
  const lease=await acquireWriterLease(root);
  let store,scheduler;
  try{
    store=openControlStore(join(root,'control.sqlite'));
    // Switching authentication must not resume, settle, or discard the other
    // mode's unfinished requests. Check under the same lease as startup recovery.
    if(owns&&store.rows("SELECT DISTINCT principal FROM operations WHERE phase NOT IN ('done','rejected')").some(r=>!owns(r.principal)))
      reject('RECONCILE_REQUIRED');
    scheduler=createScheduler({root,lease,store,host,authorize,capacity:config.capacity,workshop});
    assertEnabled();
    await scheduler.recover();
  }catch(e){store?.db.close();await lease.close();throw e}
  const {one,rows,get,change,session}=store;
  const turns=turnControls({root,device:config.device_ref,desktopHome:config.desktopHome,projects,host,store,authorize,own,visible,overview,permitted,assertPrincipal,assertEnabled,brief});
  const receipt=row=>turns.receipt(row,config.device_ref);
  const denied=(action,code)=>store.audit(action,code);
  function assertEnabled(){
    lease.assertOwned();
    if(!enabled())reject('DISABLED');
  }
  // The authenticated connector grants one immutable authorization ID. A
  // missing, expired or revoked grant cannot claim another grant's operation.
  function assertPrincipal(principal){
    if(!accessGate){if(principal!==null)reject('FORBIDDEN');return}
    if(typeof principal!=='string'||!/^[a-f0-9]{32}$/.test(principal))reject('FORBIDDEN');
    let valid=false;
    try{valid=accessGate(principal)===true}catch{/* fail closed */}
    if(!valid)reject('FORBIDDEN');
  }
  function own(row,principal){
    if(!row||row.principal!==principal)reject('TARGET_NOT_FOUND');
  }
  function desktopApproval(entry,principal){
    return accessGate&&principal!==null&&entry?.project.approval==='preauthorized'&&entry.approval==='preauthorized'?'preauthorized':'local';
  }
  // The device policy and current OAuth grant must both authorize the action.
  // External targets require an explicit external grant even on the same project.
  function permitted(p,action,principal,external=false){
    if(!p?.allow.includes(action))return false;
    if(!permit)return true;
    try{return permit(principal,p.project_ref,action,external)===true}catch{return false}
  }
  function allowed(p,action,principal,external=false){
    if(!permitted(p,action,principal,external))reject('FORBIDDEN');
    try{if(directory(p.cwd)!==p.location)reject('STALE_TARGET')}
    catch{reject('STALE_TARGET')}
    return p;
  }
  function publicDesktop(entry,principal){
    if(entry.catalogRef)return entry.catalogRef;
    return permit?reference(entry.ref,principal):entry.ref;
  }
  function desktopEntry(ref,principal){
    return permit?[...desktop.values()].find(entry=>publicDesktop(entry,principal)===ref):desktop.get(ref);
  }
  function externalRoute(route){return route==='desktop_queue'||route==='manager'}
  function projectActions(p,principal){
    return p.allow.filter(action=>action==='wake'?permitted(p,action,principal,true):
      permitted(p,action,principal)||action==='message'&&permitted(p,action,principal,true));
  }
  function grantedProjects(project_ref,principal){
    const granted=[...projects.values()].filter(p=>(!project_ref||p.project_ref===project_ref)&&(!permit||projectActions(p,principal).length));
    if(project_ref&&!granted.length)reject('FORBIDDEN');
    return granted;
  }
  // Recheck revocation and identity on replay, approval and actual queue consumption.
  function authorize(row,principal=row?.principal??null){
    assertEnabled();
    assertPrincipal(principal);
    own(row,principal);
    const p=allowed(projects.get(row.project),row.action,principal,externalRoute(row.route));
    const entry=row.route==='desktop_queue'?desktopEntry(row.thread,principal):null;
    if(row.scope!==p.scope||row.route==='desktop_queue'&&(!entry||entry.project!==p||
      matches&&(!matches(entry)||row.phase!=='rejected'&&JSON.parse(row.binding).native!==entry.threadId)))reject('FORBIDDEN');
    if(row.approval==='preauthorized'&&p.approval!=='preauthorized')reject('FORBIDDEN');
    if(row.route==='desktop_queue'&&row.approval==='preauthorized'&&desktopApproval(entry,principal)!=='preauthorized')reject('FORBIDDEN');
    // The copy narrows the permitted directory after the same policy checks as every other task.
    if(p.development&&!row.dry&&row.phase!=='rejected')return workshop.boundProject(p,JSON.parse(row.binding));
    return p;
  }
  function visible(row,principal=row?.principal??null){
    try{if(row?.phase==='rejected')return false;authorize(row,principal);return true}catch{return false}
  }
  async function managers(principal,granted=[...projects.values()]){
    assertEnabled();assertPrincipal(principal);
    const authorized=granted.filter(p=>permitted(p,'wake',principal,true));
    if(!authorized.length)return [];
    if(!wakes)reject('SOURCE_UNAVAILABLE');
    // The Bridge's private GET is a device-wide candidate inventory. Do not
    // contact it without external wake permission for a selected project.
    const current=authorized.filter(p=>{
      try{allowed(p,'wake',principal,true);return true}catch{return false}
    });
    if(!current.length)return [];
    let list;
    try{list=await wakes.list()}catch{reject('SOURCE_UNAVAILABLE')}
    assertEnabled();assertPrincipal(principal);
    return list.flatMap(c=>{
      const p=current.find(p=>permitted(p,'wake',principal,true)&&relative(p.cwd,c.workspace)==='');
      if(!p)return [];
      allowed(p,'wake',principal,true);
      return [{...managerTarget(c,p,permit?principal:null),candidate:c,project:p}];
    });
  }
  async function desktopStatus(entry,liveStatus=false){
    if(!queue||Date.parse(entry.expiresAt)<=Date.now())reject('STALE_TARGET');
    const observed=await queue.inspect({threadId:entry.threadId,cwd:entry.cwd,liveStatus});
    if(observed.state!=='available'||!observed.revision)reject('THREAD_BLOCKED');
    return {native:entry.threadId,revision:observed.revision,...(observed.anchor?{anchor:observed.anchor}:{}),
      ...(observed.activity?{activity:observed.activity}:{})};
  }
  function sessionBusy(ref){
    return Boolean(one("SELECT 1 FROM operations WHERE thread=? AND phase IN ('scheduled','sending')",ref));
  }
  async function overview({project_ref,before},principal,onlyThread){
    const granted=grantedProjects(project_ref,principal);
    const threads=[];
    for(const s of rows('SELECT * FROM sessions WHERE principal IS ? ORDER BY rowid DESC',principal)){
      const p=projects.get(s.project);
      if(onlyThread&&s.ref!==onlyThread||!granted.includes(p)||s.scope!==p.scope||!permitted(p,'message',principal))continue;
      threads.push({project_ref:s.project,thread_ref:s.ref,expected_revision:s.revision,
        route:'codex',approval:p.approval,state:s.blocked?'blocked':sessionBusy(s.ref)?'busy':'idle'});
    }
    const entries=[...desktop.values()].filter(entry=>(!onlyThread||publicDesktop(entry,principal)===onlyThread)&&granted.includes(entry.project)&&permitted(entry.project,'message',principal,true));
    const mayWake=()=>granted.some(p=>permitted(p,'wake',principal,true));
    let desktop_available=Boolean(queue)&&(!permit||entries.length>0),wake_available=Boolean(wakes)&&(!permit||mayWake()),targets=[];
    const batch=matches&&queue?.inspectMany?await queue.inspectMany(entries):null;
    if(batch)desktop_available=false;
    for(const entry of entries){
      try{
        assertEnabled();assertPrincipal(principal);
        allowed(entry.project,'message',principal,true);
        const ref=publicDesktop(entry,principal);
        const observed=batch?batch.get(entry.threadId):await desktopStatus(entry,Boolean(entry.project.desktopOnly));
        if(!observed||batch&&(!matches(entry)||!['protected','available'].includes(observed.state)))continue;
        const {revision,activity}=observed;
        const catalog=entry.catalogRef?{workspace_ref:entry.workspaceRef,title:entry.title}:{};
        if(observed.state==='protected'){
          threads.push({project_ref:entry.project.project_ref,thread_ref:ref,label:entry.label,...catalog,
            route:'desktop_queue',approval:desktopApproval(entry,principal),expected_revision:null,state:'blocked'});
          continue;
        }
        if(batch)desktop_available=true;
        threads.push({project_ref:entry.project.project_ref,thread_ref:ref,label:entry.label,...catalog,...(activity?{activity}:{}),
          route:'desktop_queue',approval:desktopApproval(entry,principal),expected_revision:reference(ref,revision),state:'queue_only'});
      }catch{if(!batch)desktop_available=false}
    }
    if(!onlyThread&&wakes&&mayWake())try{targets=(await managers(principal,granted)).map(m=>m.view)}
    catch{wake_available=false}
    const cursor=before?one('SELECT rowid,* FROM operations WHERE op=?',before):null;
    if(before&&!visible(cursor,principal))reject('TARGET_NOT_FOUND');
    const operations=[];
    const page=store.db.prepare('SELECT * FROM operations WHERE principal IS ? AND rowid<? AND (? IS NULL OR project=?) ORDER BY rowid DESC');
    if(!onlyThread)for(const row of page.iterate(principal,cursor?.rowid??Number.MAX_SAFE_INTEGER,project_ref??null,project_ref??null)){
      if(visible(row,principal))operations.push(receipt(row));
      if(operations.length===20)break;
    }
    assertEnabled();assertPrincipal(principal);
    // An asynchronous inspection may outlive an action grant. Filter the
    // assembled targets again before exposing any of their identifiers.
    const current=grantedProjects(project_ref,principal);
    return {device_ref:config.device_ref,harness:'codex',projects:current.map(p=>({project_ref:p.project_ref,allow:projectActions(p,principal),approval:p.approval})),
      threads:threads.filter(t=>permitted(projects.get(t.project_ref),'message',principal,t.route==='desktop_queue')),
      managers:targets.filter(t=>permitted(projects.get(t.project_ref),'wake',principal,true)),operations,
      wake_available:wake_available&&(!permit||mayWake()),
      desktop_available:desktop_available&&(!permit||entries.some(entry=>permitted(entry.project,'message',principal,true)))};
  }
  async function brief(args,principal){
    const row=args.operation_ref?get(args.operation_ref):args.request_id?
      one('SELECT * FROM operations WHERE request_key=?',requestKey(principal,args.request_id)):
      one('SELECT * FROM operations WHERE task=? AND principal IS ? ORDER BY rowid DESC LIMIT 1',args.task_ref,principal);
    own(row,principal);
    if(row.phase==='rejected'){
      // The rejected action is not a target and has no public receipt. Under
      // OAuth only an independently established, still-permitted scope may
      // return its sticky refusal code.
      if(permit){if(!row.project)reject('TARGET_NOT_FOUND');authorize(row,principal)}
      reject(row.code);
    }
    authorize(row,principal);
    if(row.route!=='codex'&&['unknown','observing'].includes(row.phase)){
      // Recheck older receipts on demand without maintaining an unbounded background scan.
      if(row.route==='desktop_queue'||Date.now()-Date.parse(row.created)>900000)await serial(()=>reconcile([get(row.op)]));
      const current=get(row.op);
      authorize(current,principal);
      return receipt(current);
    }
    return receipt(row);
  }

  // Never accept a project, native ID or sleep epoch inferred from language.
  async function preflight(action,args,principal,recordTarget=()=>{},previous){
    if(args.device_ref!==config.device_ref)reject('DEVICE_OFFLINE');
    if(action==='wake'){
      if(![...projects.values()].some(p=>permitted(p,'wake',principal,true)))reject('FORBIDDEN');
      const target=(await managers(principal)).find(m=>m.view.manager_ref===args.manager_ref&&m.view.task_ref===args.task_ref
        &&m.view.expected_revision===args.expected_revision);
      if(!target)reject('STALE_TARGET');
      allowed(target.project,'wake',principal,true);
      recordTarget({p:target.project,route:'manager',manager:args.manager_ref});
      if(!target.view.eligible)reject(target.view.state==='running'?'ALREADY_RUNNING':'THREAD_BLOCKED');
      return {p:target.project,route:'manager',binding:target.identity,task:args.task_ref,manager:args.manager_ref};
    }
    let p,thread=args.thread_ref,s;
    if(action==='message'){
      const entry=desktopEntry(thread,principal);
      if(entry){
        p=allowed(entry.project,action,principal,true);
        recordTarget({p,route:'desktop_queue',thread});
        const textHash=digest(args.message);
        if(!args.dry_run&&!previous){
          const existing=one("SELECT * FROM operations WHERE principal IS ? AND thread=? AND route='desktop_queue' AND dry=0 "+
            "AND phase IN ('approval','ready','checking','sending','observing','unknown') AND json_extract(binding,'$.textHash')=? ORDER BY rowid DESC LIMIT 1",
            principal,thread,textHash);
          if(existing&&visible(existing,principal))throw Object.assign(Error('DUPLICATE_PENDING'),{
            controlCode:'DUPLICATE_PENDING',relatedOperation:existing.op});
        }
        const binding=await desktopStatus(entry);
        allowed(p,action,principal,true);
        if(reference(thread,binding.revision)!==args.expected_revision)reject('STALE_TARGET');
        return {p,route:'desktop_queue',binding:{...binding,textHash},thread};
      }
      s=session(thread);
      own(s,principal);
      p=allowed(projects.get(s.project),action,principal);
      recordTarget({p,route:'codex',thread});
      if(s.scope!==p.scope||s.revision!==args.expected_revision)reject('STALE_TARGET');
      if(s.blocked)reject('THREAD_BLOCKED');
    }else{
      p=allowed(projects.get(args.project_ref),action,principal);
      recordTarget({p,route:'codex'});
    }
    if(one("SELECT 1 FROM operations WHERE route='codex' AND scope=? AND phase='unknown'",p.scope))reject('RECONCILE_REQUIRED');
    let binding={},cwd=p.cwd;
    if(p.development){
      if(!workshop||(!s&&args.permission_profile!=='isolated-development'))reject('FORBIDDEN');
      if(s){
        const original=one("SELECT binding FROM operations WHERE principal=? AND project=? AND thread=? AND action='dispatch' AND dry=0 AND phase!='rejected'",principal,p.project_ref,thread);
        if(!original)reject('STALE_TARGET');
        binding=workshop.binding(JSON.parse(original.binding));
      }else{
        binding=previous?JSON.parse(previous.binding):await workshop.prepare(p,principal,args,()=>assertPrincipal(principal));
      }
      // New ZIP dry runs discard their temporary extraction. A message, even
      // in dry-run mode, always checks the existing thread's exact directory.
      if(s||!args.dry_run)cwd=workshop.boundProject(p,binding).cwd;
    }else if(action==='dispatch'&&args.permission_profile!=='read-only')reject('FORBIDDEN');
    if(!s||!sessionBusy(thread)){
      const check=await host.inspect({cwd,...(s?{threadId:s.native,restore:true,lastTurnId:s.last_turn,lastStatus:store.lastStatus(s)}:{})});
      allowed(p,action,principal);
      if(!['idle','busy'].includes(check.state)||s&&check.threadId!==s.native)reject(s?'THREAD_BLOCKED':'DEVICE_OFFLINE');
    }
    return {p,route:'codex',binding,thread};
  }

  // An ACK or a grant alone cannot prove a native turn. Require the original Host receipt.
  function observeWake(row,c){
    const b=JSON.parse(row.binding);
    if(!c||Object.keys(b).some(k=>k!=='taskRevision'&&c[k]!==b[k]))return false;
    if(['sent','acknowledged','accepted'].includes(c.status)&&/^codex-child-turn:[0-9a-f-]{36}$/i.test(c.transportReceipt??'')){
      change(row.op,'started','done');
      return true;
    }
    if(c.status==='sending'){change(row.op,'queued','observing');return true}
    return false;
  }
  async function execute(row){
    try{
      const p=authorize(row);
      const args=JSON.parse(row.body);
      if(row.route==='codex'){
        scheduler.schedule(row,p);
        return;
      }
      const binding=JSON.parse(row.binding);
      if(row.route==='desktop_queue'){
        // A local operation ref is not proof of submission. Persist the exact
        // point of possible delivery, after the last native preflight.
        store.change(row.op,'queued','checking');
        const reply=await queue.enqueue({cwd:p.cwd,threadId:binding.native,revision:binding.revision,
          operationId:row.op,text:args.message,beforeSubmit:()=>{
            authorize(row);
            store.change(row.op,'queued','sending');
          }});
        if(reply.state==='queued'){change(row.op,'queued','observing');return}
        if(reply.state==='failed')reject(reply.code??'DOWNSTREAM_REJECTED');
      }else{
        store.change(row.op,'queued','sending');
        if(observeWake(row,await wakes.wake(binding,()=>authorize(row))))return;
      }
      reject('RECONCILE_REQUIRED');
    }catch(e){
      const code=errorCode(e);
      if(get(row.op)?.phase==='checking'&&code==='INTERNAL')change(row.op,'failed','done','SOURCE_UNAVAILABLE');
      else if(code==='INTERNAL'||code==='RECONCILE_REQUIRED')change(row.op,'unknown','unknown','RECONCILE_REQUIRED');
      else change(row.op,'failed','done',code);
    }
  }
  // Serialize asynchronous preflights as well as SQLite writes. A duplicate sees the same receipt.
  let tail=Promise.resolve();
  function serial(fn){
    const result=tail.then(fn);
    tail=result.catch(()=>{});
    return result;
  }
  async function submit(action,args,principal){
    assertEnabled();
    assertPrincipal(principal);
    const key=requestKey(principal,args.request_id);
    if(one('SELECT 1 FROM turn_controls WHERE request_key=?',key))reject('REQUEST_CONFLICT');
    const prior=one('SELECT * FROM operations WHERE request_key=?',key);
    if(prior){
      own(prior,principal);
      // A refusal before resolving a project has no target to expose. Keep
      // its original error and idempotency key within the caller's namespace.
      if(prior.project)authorize(prior,principal);
      if(prior.fingerprint!==digest([action,args]))reject('REQUEST_CONFLICT');
      if(prior.phase==='rejected'){
        if(prior.code==='DUPLICATE_PENDING')throw Object.assign(Error(prior.code),{
          controlCode:prior.code,relatedOperation:JSON.parse(prior.binding).relatedOperation});
        reject(prior.code);
      }
      if(!prior.project)reject('FORBIDDEN');
      return receipt(prior);
    }
    let checked,context;
    try{
      checked=await preflight(action,args,principal,target=>{context=target});
      assertEnabled();
      assertPrincipal(principal);
      allowed(checked.p,action,principal,externalRoute(checked.route));
      if(one("SELECT count(*) n FROM operations WHERE phase IN ('approval','ready','scheduled','sending')").n>=config.capacity)reject('CAPACITY');
      // Different grants use distinct public Manager references. The native
      // outbox wake ID still fences a single unresolved delivery device-wide.
      if(action==='wake'&&one("SELECT 1 FROM operations WHERE route='manager' AND json_extract(binding,'$.wakeId')=? AND phase IN ('sending','observing','unknown')",
        checked.binding.wakeId))reject('RECONCILE_REQUIRED');
    }catch(e){
      // A retry after a transient refusal must not silently become an authorized execution.
      assertEnabled();assertPrincipal(principal);
      const at=new Date().toISOString();
      store.run("INSERT INTO operations(op,request_key,fingerprint,action,project,scope,route,thread,manager,phase,created,updated,code,principal,binding) VALUES(?,?,?,?,?,?,?,?,?,'rejected',?,?,?,?,?)",
        fresh(),key,digest([action,args]),action,context?.p.project_ref??null,context?.p.scope??null,context?.route??null,
        context?.thread??null,context?.manager??null,at,at,errorCode(e),principal,e.relatedOperation?JSON.stringify({relatedOperation:e.relatedOperation}):null);
      throw e;
    }
    const {p,...target}=checked;
    const approval=target.route==='desktop_queue'?desktopApproval(desktopEntry(target.thread,principal),principal):p.approval;
    const row=store.insert({action,args,project:p.project_ref,scope:p.scope,approval,principal,...target,
      task:target.task??(args.dry_run?null:fresh())});
    if(row.phase==='ready')await execute(row);
    const current=get(row.op);
    authorize(current,principal);
    return receipt(current);
  }
  function call(name,args,principal=null){
    assertEnabled();
    assertPrincipal(principal);
    refresh?.();
    if(name==='orchestra_overview')return overview(args,principal);
    if(name==='orchestra_task_brief')return brief(args,principal);
    if(turns.directed(name))return serial(()=>turns.control(name,args,principal));
    if(!Object.hasOwn(actions,name))return turns.inspect(name,args,principal);
    return serial(()=>submit(actions[name],args,principal));
  }

  // Reconcile by observation only. A lost response or an expired grant never authorizes a resend.
  async function tickOnce(){
    assertEnabled();
    for(const row of rows("SELECT * FROM operations WHERE phase IN ('approval','ready') ORDER BY rowid")){
      try{authorize(row)}catch(e){change(row.op,'failed','done',errorCode(e));continue}
      if(row.phase==='approval'&&row.decision==='deny'){change(row.op,'failed','done','APPROVAL_DENIED');continue}
      if(Date.now()-Date.parse(row.created)>900000){change(row.op,'failed','done','APPROVAL_EXPIRED');continue}
      if(row.phase==='approval'&&!row.decision)continue;
      try{
        authorize(row);
        const target=await preflight(row.action,JSON.parse(row.body),row.principal,()=>{},row);
        if(target.p.scope!==row.scope||target.route!==row.route||digest(target.binding)!==digest(JSON.parse(row.binding)))reject('STALE_TARGET');
        await execute(row);
      }catch(e){change(row.op,'failed','done',errorCode(e))}
    }
    // An interrupted preflight never called the writer. Preserve the failure
    // and idempotency key. Neither startup nor reconciliation sends a message.
    for(const row of rows("SELECT op FROM operations WHERE route='desktop_queue' AND phase='checking'"))
      change(row.op,'failed','done','SOURCE_UNAVAILABLE');
    const horizon=new Date(Date.now()-900000).toISOString();
    await reconcile(rows("SELECT * FROM operations WHERE route='manager' AND (phase='sending' OR (phase IN ('observing','unknown') AND created>=?))",horizon));
    // Long Desktop turns outlive the 15-minute Manager retry window. Poll
    // them fairly, with bounded work per tick and backoff on missing proof.
    const due=rows("SELECT o.* FROM operations o LEFT JOIN desktop_checks d ON o.op=d.op "+
      "WHERE o.route='desktop_queue' AND o.phase IN ('sending','observing','unknown') AND coalesce(d.next_at,0)<=? "+
      "ORDER BY coalesce(d.next_at,0),o.rowid LIMIT 4",Date.now());
    await reconcile(due);
    if(config.notify&&notify){
      for(const row of rows("SELECT * FROM operations WHERE dry=0 AND notified=0 AND phase IN ('done','unknown')")){
        if(!visible(row))continue;
        await notify({operation_ref:row.op,action:row.action,state:row.state});
        store.run('UPDATE operations SET notified=1 WHERE op=?',row.op);
      }
    }
  }
  async function reconcile(pending){
    let list;
    for(const row of pending){
      if(!row||row.phase==='done')continue;
      if(row.route==='desktop_queue'){
        const delay=row.phase==='unknown'?Math.min(900000,Math.max(15000,(Date.now()-Date.parse(row.updated))/8)):15000;
        store.run('INSERT OR REPLACE INTO desktop_checks(op,next_at,checked_at) VALUES(?,?,?)',row.op,Date.now()+Math.round(delay),new Date().toISOString());
      }
      if(!visible(row))continue;
      try{
        const b=JSON.parse(row.binding);
        if(row.route==='manager'){
          list??=await wakes.list();
          if(!visible(row))continue;
          if(observeWake(row,list.find(c=>c.wakeId===b.wakeId)))continue;
        }else{
          const project=projects.get(row.project);
          const capture=Boolean(matches)&&desktopEntry(row.thread,row.principal)?.threadId===b.native;
          const hit=await queue.observe({threadId:b.native,cwd:project.cwd,operationId:row.op,textHash:b.textHash,readResult:capture});
          if(!visible(row))continue;
          if(['queued','delivered','started','completed','failed'].includes(hit.state)){
            const terminal=['completed','failed'].includes(hit.state);
            if(row.phase!=='observing'||row.state!==hit.state)
              change(row.op,hit.state,terminal?'done':'observing',hit.state==='failed'?'DOWNSTREAM_REJECTED':null,
                capture&&hit.state==='completed'?{result:hit.resultText}:{});
            continue;
          }
        }
      }catch{/* Retain uncertainty. Never replace a missing receipt with a second call. */}
      if(row.phase!=='unknown')change(row.op,'unknown','unknown','RECONCILE_REQUIRED');
    }
  }
  const tick=()=>serial(tickOnce);
  async function close(){
    await tail;
    await scheduler.drain();
    await host.close();
    await queue?.close?.();
    store.db.close();
    await lease.close();
  }
  return {call,denied,tick,close,store,scheduler};
}
