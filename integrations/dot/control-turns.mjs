import {fresh,reference,requestKey} from './control-store.mjs';
import {digest} from './control-values.mjs';
import {commands,reject,errorCode} from './control-contract.mjs';
import {extension,directory,resultFor} from './control-directory.mjs';

const now=()=>new Date().toISOString();
const directed=name=>Object.hasOwn(commands,name);
const busy=x=>['ready','scheduled','approval'].includes(x.phase);
const terminal=x=>['done','unknown'].includes(x.phase);
const page=(items,{offset=0,limit=30},key)=>({[key]:items.slice(offset,offset+limit),next_offset:offset+limit<items.length?offset+limit:null});

// All reads re-use the ordinary resource and policy checks. The command log
// stores no instructions or native IDs. Uncertain submissions are never replayed.
export function turnControls({root,device,desktopHome,projects,host,store,authorize,own,visible,overview,permitted,assertPrincipal,assertEnabled,brief}){
  const {one,run,get}=store;
  const revision=row=>reference('control-v1',row.op,row.phase,row.state,row.thread,row.turn);
  const policy=row=>extension(root,row.principal);
  function can(row,action){
    const local=policy(row);
    if(!local?.projects.includes(row.project)||!local.allow.includes(action))return false;
    if(row.route==='desktop_queue')return action==='result'&&Boolean(projects.get(row.project)?.mobileDesktop);
    if(row.route!=='codex')return false;
    if(action==='result')return true;
    if(action==='cancel')return row.action==='dispatch'||row.action==='message';
    return row.approval==='preauthorized'&&permitted(projects.get(row.project),'message',row.principal)&&Boolean(host.direct);
  }
  function delivery(row){
    if(row.route!=='desktop_queue')return {};
    const unsent=row.dry||['approval','ready','checking'].includes(row.phase)||row.state==='cancelled'||
      row.state==='failed'&&['STALE_TARGET','THREAD_BLOCKED','FORBIDDEN','SOURCE_UNAVAILABLE','APPROVAL_EXPIRED','APPROVAL_DENIED'].includes(row.code);
    const submission=unsent?'not_sent':row.phase==='sending'||row.state==='unknown'?'unconfirmed':row.state;
    const next_action=submission==='unconfirmed'?'check_receipt':row.state==='failed'?'review_target':
      row.phase==='done'?'none':'wait';
    const check=one('SELECT checked_at,next_at FROM desktop_checks WHERE op=?',row.op);
    return {desktop_delivery:{submission,next_action,checked_at:check?.checked_at??row.updated,
      next_check_at:check?new Date(check.next_at).toISOString():null,code:row.code}};
  }
  function receipt(row,device_ref){
    const response=store.receipt(row,device_ref);
    const result=resultFor(row,can(row,'result'));
    if(!response.result_excerpt&&result.text)response.result_excerpt=result.text.slice(0,1500);
    return {...response,...delivery(row),result_status:result.status,control_revision:revision(row)};
  }
  function target(op,principal){
    const row=get(op);own(row,principal);
    if(row.phase==='rejected')reject('TARGET_NOT_FOUND');
    authorize(row,principal);
    return row;
  }
  function set(ref,state,code=null){
    run('UPDATE turn_controls SET state=?,code=?,updated=? WHERE ref=?',state,code,now(),ref);
  }
  function resolve(c,row){
    if(!c)return null;
    if(c.command==='interrupt'&&['submitted','unknown'].includes(c.state)){
      if(row.state==='interrupted')set(c.ref,'interrupted');
      else if(terminal(row)&&row.state!=='unknown')set(c.ref,'failed','NOT_RUNNING');
    }
    return one('SELECT ref AS control_ref,op AS operation_ref,command,state,code,updated AS updated_at FROM turn_controls WHERE ref=?',c.ref);
  }
  // A crash between writing the intent and receiving its acknowledgement must
  // never trigger a second native control request on service startup.
  run("UPDATE turn_controls SET state='unknown',code='RECONCILE_REQUIRED',updated=? WHERE state='submitted'",now());

  async function control(name,args,principal){
    const command=commands[name],key=requestKey(principal,args.request_id),fingerprint=digest([command,args]);
    const row=target(args.operation_ref,principal);
    if(row.route==='desktop_queue')reject('UNSUPPORTED_TARGET');
    if(!can(row,command))reject('FORBIDDEN');
    const previous=one('SELECT * FROM turn_controls WHERE request_key=?',key);
    if(previous){
      if(previous.fingerprint!==fingerprint)reject('REQUEST_CONFLICT');
      return resolve(previous,row);
    }
    if(one('SELECT 1 FROM operations WHERE request_key=?',key))reject('REQUEST_CONFLICT');
    const id=fresh();
    function check(){
      const current=target(row.op,principal);
      if(!can(current,command))reject('FORBIDDEN');
      if(args.device_ref!==device)reject('DEVICE_OFFLINE');
      if(revision(current)!==args.expected_revision)reject('STALE_TARGET');
      if(command==='cancel'){
        if(!busy(current)||current.turn||current.dry)reject('NOT_QUEUED');
      }else{
        if(current.phase!=='sending'||current.state!=='started'||!current.turn||!current.thread)reject('NOT_RUNNING');
        if(one("SELECT 1 FROM turn_controls WHERE op=? AND command='interrupt' AND ref<>? AND state IN ('submitted','unknown')",row.op,id))reject('RECONCILE_REQUIRED');
      }
    }
    let submitted=false;
    store.atomic(()=>{
      run("INSERT INTO turn_controls VALUES(?,?,?,?,?,'submitted',NULL,?)",id,key,fingerprint,row.op,command,now());
      try{check()}catch(e){set(id,'failed',errorCode(e));return}
      if(args.dry_run){set(id,'preflight_passed');return}
      if(command==='cancel'){
        // The single writer cannot enter Host.run between this check and
        // commit. The queued TaskService worker consumes this fence on start.
        store.update(row.op,'cancelled','done');
        set(id,'cancelled');return;
      }
      submitted=true;
    });
    if(submitted){
      const session=store.session(row.thread);
      try{
        own(session,principal);
        await host.direct({operationId:row.op,turnId:row.turn,threadId:session.native,command,message:args.message,beforeSubmit:check});
        if(command==='steer')set(id,'delivered');
      }catch(e){
        if(e.controlCode||['native_rpc_rejected','stale_turn'].includes(e.dotReason))set(id,'failed',e.controlCode??(e.dotReason==='stale_turn'?'STALE_TARGET':'DOWNSTREAM_REJECTED'));
        else set(id,'unknown','RECONCILE_REQUIRED');
      }
    }
    const current=target(row.op,principal);
    if(!can(current,command))reject('FORBIDDEN');
    return resolve(one('SELECT * FROM turn_controls WHERE ref=?',id),current);
  }

  async function evidence(name,args,principal){
    const key=args.request_id&&requestKey(principal,args.request_id);
    const c=key&&one('SELECT * FROM turn_controls WHERE request_key=?',key);
    const op=args.operation_ref??c?.op??one('SELECT op FROM operations WHERE request_key=?',key)?.op;
    if(!op)reject('TARGET_NOT_FOUND');
    let row=target(op,principal);
    if(row.route==='desktop_queue'&&['observing','unknown'].includes(row.phase)){
      await brief({operation_ref:op},principal);
      row=target(op,principal);
    }
    if(name==='orchestra_read_result'){
      const answer=resultFor(row,can(row,'result'));
      if(!answer.text)reject(answer.status==='withheld'?'FORBIDDEN':'RESULT_UNAVAILABLE');
      const {offset=0,limit=4000}=args,total=answer.text.length;
      if(offset>total)reject('INVALID_ARGUMENT');
      return {operation_ref:op,source:answer.source,text:answer.text.slice(offset,offset+limit),offset,total,
        next_offset:offset+limit<total?offset+limit:null};
    }
    const command=c||one('SELECT * FROM turn_controls WHERE op=? ORDER BY rowid DESC LIMIT 1',op);
    return {operation_ref:op,state:row.state,stage:row.phase,updated_at:row.updated,control_revision:revision(row),...delivery(row),
      recent_tools:store.rows('SELECT at,tool,status FROM tool_events WHERE op=? ORDER BY seq DESC LIMIT 12',op).reverse(),control:resolve(command,row)};
  }
  async function inspect(name,args,principal){
    if(name==='orchestra_read_progress'||name==='orchestra_read_result')return evidence(name,args,principal);
    const view=await overview({},principal,name==='orchestra_thread_info'?args.thread_ref:undefined);
    assertEnabled();assertPrincipal(principal);
    const local=extension(root,principal);
    const {threads,workspaces,originals}=directory({device,desktopHome,local,view,projects,store,principal,visible,can});
    if(name==='orchestra_diagnose'){
      return {device_ref:device,daemon:'online',codex:host.status?.()??'unknown',registered_desktop:originals.length,
        desktop_directory:!local?.desktop.length&&!local?.desktop_projects?'not_registered':originals.length>=local.desktop.length?'available':'incomplete',
        desktop_queue:view.desktop_available?'available':'unavailable',
        bridge_wake:view.wake_available?'available':view.projects.some(p=>p.allow.includes('wake'))?'unavailable':'not_granted',
        active:threads.filter(t=>t.active_operation_ref).length,queued:store.rows("SELECT * FROM operations WHERE principal IS ? AND phase IN ('approval','scheduled','ready')",principal).filter(r=>visible(r,principal)).length};
    }
    if(name==='orchestra_thread_info'){
      const found=threads.find(t=>t.thread_ref===args.thread_ref);
      if(!found)reject('TARGET_NOT_FOUND');
      return found;
    }
    const matches=t=>!args.project_ref||[t.project_ref,t.project].includes(args.project_ref);
    if(name==='orchestra_list_workspaces')return page(workspaces.filter(matches),args,'workspaces');
    if(name!=='orchestra_search_threads')reject('INVALID_ARGUMENT');
    const contains=(text,key)=>!key||text.toLowerCase().includes(key.toLowerCase().replaceAll('\\','/'));
    function directoryMatches(t){
      if(contains(t.working_directory,args.working_directory))return true;
      const actual=t.workspace_type==='readonly'?projects.get(t.project_ref)?.cwd:
        t.workspace_type==='desktop'?projects.get(t.project_ref)?.cwd??local?.desktop.find(d=>d.project===t.project_ref&&d.title===t.title)?.cwd:null;
      return Boolean(actual)&&contains(actual.replaceAll('\\','/'),args.working_directory);
    }
    return page(threads.filter(t=>matches(t)&&(!args.workspace_type||args.workspace_type===t.workspace_type)&&
      directoryMatches(t)&&contains([t.project,t.project_ref,t.title,t.working_directory].join(' '),args.query)),args,'threads');
  }
  return {directed,control,receipt,inspect};
}
