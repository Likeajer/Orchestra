// Project discovery is scoped to one enrolled local owner and canonical project.
// The Site identity is still authenticated and checked separately for every job.
import {homedir} from 'node:os';
import {join,relative,toNamespacedPath} from 'node:path';
import {realpathSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {desktopOwner} from './control-identity.mjs';
import {localCapabilities,extension,originalThreads,safeResult} from './control-directory.mjs';
import {createDesktopQueue} from './control-desktop.mjs';
import {reference} from './control-store.mjs';
import {directory,registry} from './control-service.mjs';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const present=expiry=>Date.parse(expiry)>Date.now();

// Read only titles and routing metadata. Never use a preview, prompt, path
// prefix, similarly named checkout, or subagent as a substitute for a root.
function discover(root,home,project,owner,threadId){
  const rows=[];
  let db;
  try{
    db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true,timeout:500});
    const sql="SELECT id,cwd,name,creator_user_id,creator_account_id FROM threads WHERE archived=0 AND thread_source='user' "+
      "AND source IN ('vscode','mcp','appServer') AND attached_thread_parent_id IS NULL AND originator IN ('Codex Desktop','codex_work_desktop','codex_desktop') "+
      "AND cwd COLLATE NOCASE IN (?,?) "+(threadId?'AND id=? ':'')+'ORDER BY updated_at DESC,id';
    const params=[project.cwd,toNamespacedPath(project.cwd)];
    if(threadId)params.push(threadId);
    for(const r of db.prepare(sql).iterate(...params)){
      if(!uuid.test(r.id)||desktopOwner(root,r.creator_user_id,r.creator_account_id)!==owner)continue;
      if(relative(realpathSync.native(r.cwd),project.cwd))continue;
      const title=safeResult(r.name||'').replace(/\s+/g,' ').trim().slice(0,100);
      rows.push({id:r.id,title:title||project.project_ref+' · '+r.id.slice(0,8)});
    }
  }catch{return []}finally{db?.close()}
  return rows;
}

export function mobileDesktop(root,registered,gate,{home=join(homedir(),'.codex'),bridgeRoot,rpcFactory,openThread=openDesktop}={}){
  const local=localCapabilities(root),cfg=registered.config,device=cfg.device_ref;
  const fallback={registry:registered,permit:gate.permit};
  if(!local||!gate.allowed(local.grant_id))return fallback;
  const principal=local.grant_id;
  const auto=local.desktop_projects;
  const pins=local.desktop.filter(d=>d.queue);
  const augmented=registry({...cfg,desktopHome:home});
  const {desktop,projects}=augmented;
  for(const p of projects.values())if(!p.development&&auto?.roots.some(x=>x.project===p.project_ref&&x.scope===p.scope))p.mobileDesktop=true;
  // Keep exact single-thread grants independent of the project allowlist.
  // They do not grant any authority to sibling threads in the same directory.
  for(const d of pins){
    if(projects.has(d.project)||!present(d.queue.expires_at))continue;
    try{
      const p=registry({...cfg,projects:[{project_ref:d.project,cwd:d.cwd,approval:'preauthorized',allow:['message']}]}).projects.get(d.project);
      if(p.scope!==d.queue.scope||[...projects.values()].some(x=>x.location===p.location))continue;
      p.desktopOnly=true;p.mobileDesktop=true;
      projects.set(d.project,p);
    }catch{/* An offline pinned directory cannot disable another project. */}
  }
  function current(){
    return gate.allowed(principal)?extension(root,principal):null;
  }
  function projectAllowed(p,c){
    const current=c?.desktop_projects;
    return Boolean(current&&auto&&current.owner_hmac===auto.owner_hmac&&current.expires_at===auto.expires_at&&present(auto.expires_at)&&
      c.projects.includes(p.project_ref)&&!p.development&&!p.desktopOnly&&
      p.mobileDesktop&&current.roots.some(x=>x.project===p.project_ref&&x.scope===p.scope)&&
      gate.permit(principal,p.project_ref,'message',true));
  }
  function pinAllowed(p,c){
    return Boolean(c&&p.desktopOnly&&pins.some(d=>d.project===p.project_ref&&d.queue.scope===p.scope&&
      present(d.queue.expires_at)&&c.desktop.some(x=>same(x,d))));
  }
  const permit=(g,project,action,external=false)=>{
    const p=projects.get(project);
    if(!p)return false;
    if(action!=='message'||!external)return !p.desktopOnly&&gate.permit(g,project,action,external);
    if(g!==principal)return false;
    const c=current();
    return projectAllowed(p,c)||pinAllowed(p,c);
  };
  function refresh(){
    desktop.clear();
    const c=current();
    if(!c)return;
    function add(p,id,title,expiresAt){
      const workspaceRef=reference(device,'desktop',p.cwd,p.project_ref);
      const ref=reference(principal,workspaceRef,id);
      desktop.set(ref,{ref,threadId:id,project:p,cwd:p.cwd,approval:p.approval,label:p.project_ref,
        catalogRef:ref,workspaceRef,title,expiresAt});
    }
    for(const p of projects.values()){
      if(projectAllowed(p,c)){
        for(const r of discover(root,home,p,auto.owner_hmac))add(p,r.id,r.title,auto.expires_at);
      }else if(pinAllowed(p,c)){
        const originals=originalThreads(device,c,home);
        for(const d of pins.filter(x=>x.project===p.project_ref&&x.queue.scope===p.scope&&present(x.queue.expires_at)&&c.desktop.some(y=>same(x,y)))){
          const ws=reference(device,'desktop',p.cwd,p.project_ref);
          if(originals.some(t=>t.thread_ref===reference(principal,ws,d.thread_id)))add(p,d.thread_id,d.title,d.queue.expires_at);
        }
      }
    }
  }
  // Final selection rechecks the indexed owner and physical scope independently
  // of the directory page. A stale listing can never authorize an append.
  function matches(entry){
    const p=entry.project,id=entry.threadId;
    try{if(directory(p.cwd)!==p.location)return false}catch{return false}
    if(!permit(principal,p.project_ref,'message',true))return false;
    if(p.desktopOnly){
      const c=current();
      return c?.desktop.some(x=>x.thread_id===id&&x.queue?.expires_at===entry.expiresAt&&x.queue.scope===p.scope)&&
        originalThreads(device,c,home).some(t=>t.thread_ref===entry.catalogRef);
    }
    return discover(root,home,p,auto.owner_hmac,id).length===1;
  }
  refresh();
  const queue=createDesktopQueue({command:cfg.command,home,bridgeRoot,rpcFactory,
    allowlist:threadId=>[...desktop.values()].filter(e=>e.threadId===threadId&&matches(e))});
  // Only background supervision may request navigation. Reading a receipt,
  // listing threads, or replaying an uncertain operation has no UI effect.
  async function activatePending(store){
    if(!auto?.open_queued||!current()?.desktop_projects?.open_queued)return;
    const now=Date.now();
    const rows=store.rows("SELECT * FROM operations WHERE principal=? AND route='desktop_queue' AND state='queued' "+
      "AND phase='observing' AND dry=0 AND created BETWEEN ? AND ? AND json_extract(binding,'$.navigation') IS NULL ORDER BY rowid LIMIT 4",
      principal,new Date(now-900000).toISOString(),new Date(now-20000).toISOString());
    for(const row of rows){
      const entry=desktop.get(row.thread);
      if(!entry||entry.project.desktopOnly||!matches(entry))continue;
      const b=JSON.parse(row.binding);
      if(b.native!==entry.threadId||row.scope!==entry.project.scope)continue;
      let claimed=false;
      const accepted=await openThread(b.native,async()=>{
        if(!await queue.confirmPending({threadId:b.native,cwd:entry.cwd,operationId:row.op,textHash:b.textHash,anchor:b.anchor}))return false;
        if(!current()?.desktop_projects?.open_queued||!matches(entry))return false;
        claimed=store.run("UPDATE operations SET binding=json_set(binding,'$.navigation','requested') WHERE op=? AND phase='observing' "+
          "AND state='queued' AND json_extract(binding,'$.navigation') IS NULL",row.op).changes===1;
        return claimed;
      });
      if(claimed)store.audit('desktop_open',accepted?'REQUESTED':'UNCONFIRMED',row.op);
    }
  }
  return {registry:augmented,permit,queue,refresh,matches,activatePending};
}

// The helper first checks the installed package and interactive idle time.
// Claim navigation durably only after the very last queue and grant checks.
export async function openDesktop(id,claim){
  if(process.platform!=='win32'||!uuid.test(id))return false;
  const ps=join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child=spawn(ps,['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'mobile-open-desktop.ps1'),'-ThreadId',id],
    {windowsHide:true,stdio:['pipe','pipe','ignore']});
  child.stdin.on('error',()=>{});
  const done=new Promise(resolve=>{
    child.once('error',()=>resolve(false));
    child.once('close',code=>resolve(code===0));
  });
  const timer=setTimeout(()=>child.kill(),12000);
  let ready=false,text='';
  try{
    for await(const chunk of child.stdout){
      text+=chunk.toString();
      if(!ready&&text.includes('READY')){
        ready=true;
        child.stdin.end(await claim()?'OPEN\n':'SKIP\n');
      }
    }
    return await done&&text.includes('REQUESTED');
  }catch{child.kill();return false}
  finally{clearTimeout(timer)}
}
