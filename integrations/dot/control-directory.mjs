// Local enrollment is deliberately separate from MCP inputs and legacy grants.
// A new pairing or a new Site grant cannot silently inherit this extension.
import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {join,relative,basename} from 'node:path';
import {homedir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {reference} from './control-store.mjs';
import {sanitizedTestResult} from './control-codex.mjs';

const ref=z.string().regex(/^[a-f0-9]{32}$/);
const label=z.string().regex(/^[\p{Letter}\p{Number} ._-]{1,100}$/u);
const policy=z.strictObject({
  grant_id:ref,projects:z.array(z.string().min(1)),allow:z.array(z.enum(['result','interrupt','cancel','steer'])),
  desktop_projects:z.strictObject({
    owner_hmac:z.string().regex(/^[a-f0-9]{64}$/),expires_at:z.iso.datetime({offset:true}),
    open_queued:z.boolean().default(false),
    roots:z.array(z.strictObject({project:label,scope:ref})).min(1).max(32),
  }).optional(),
  desktop:z.array(z.strictObject({thread_id:z.uuid(),cwd:z.string(),project:label,title:label,
    queue:z.strictObject({scope:ref,expires_at:z.iso.datetime({offset:true})}).optional()})).max(32),
});
export function localCapabilities(root){
  try{
    const file=join(root,'control-capabilities.json');
    const info=lstatSync(file);
    if(!info.isFile()||info.nlink!==1||info.size>65536||relative(realpathSync.native(file),file))return null;
    return policy.parse(JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,'')));
  }catch{/* Missing, invalid or inapplicable policy never authorizes any additional capability. */}
  return null;
}
export function extension(root,principal){
  if(!principal)return null;
  const local=localCapabilities(root);
  return local?.grant_id===principal?local:null;
}

// Only allowlisted metadata is read. Never enumerate unrelated threads, expose
// raw IDs, read rollouts or infer a live turn from a recent timestamp.
export function originalThreads(device,local,home=join(homedir(),'.codex')){
  const result=[];
  if(!local?.desktop.length)return result;
  let db;
  try{
    db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true});
    const lookup=db.prepare("SELECT cwd,updated_at FROM threads WHERE id=? AND archived=0 AND thread_source='user' AND attached_thread_parent_id IS NULL AND originator IN ('Codex Desktop','codex_work_desktop','codex_desktop')");
    for(const item of local.desktop){
      try{
        const row=lookup.get(item.thread_id);
        if(!row||relative(realpathSync.native(row.cwd),item.cwd)||relative(realpathSync.native(item.cwd),item.cwd))continue;
        if(!/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(item.project))continue;
        const workspace_ref=reference(device,'desktop',item.cwd,item.project);
        result.push({device_ref:device,workspace_ref,project_ref:item.project,project:item.project,workspace_type:'desktop',
          working_directory:basename(item.cwd),capabilities:['read_metadata'],title:item.title,
          thread_ref:reference(local.grant_id,workspace_ref,item.thread_id),state:'unknown',last_active:new Date(row.updated_at*1000).toISOString(),
          expected_revision:null,active_operation_ref:null,queued_operations:[]});
      }catch{/* Stale enrollment is not a different project. */}
    }
  }catch{/* Surface missing evidence via diagnose. */}finally{db?.close()}
  return result;
}

export function safeResult(text){
  // Sanitize the complete text before slicing. A secret may straddle a page.
  return sanitizedTestResult({output:text??''}).output
    .replace(/(?:authorization|cookie|set-cookie|proxy-authorization)\s*:[^\r\n]*/gi,'[redacted header]')
    .replace(/https?:\/\/[^\s<>"']*\?[^\s<>"']*/gi,'[redacted URL]')
    .replace(/(?:\/(?:Users|home|root|var|mnt|tmp|private)\/)[^\r\n"'<>|)]*/g,'[redacted path]')
    .replace(/((?:refresh[_-]?token|client[_-]?secret|token|cookie|authorization)\s*["']?\s*[:=]\s*["']?)[^\s"'\r\n,;]+/gi,'$1[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,'[redacted JWT]');
}

export function resultFor(row,canRead){
  if(row.state!=='completed')return {status:row.phase==='done'?'unavailable':'not_finished'};
  const full=canRead&&row.local_result?.trim();
  const published=row.excerpt?.trim();
  if(!full&&!published)return {status:row.local_result?.trim()?'withheld':'empty'};
  return {status:'available',source:full?'sanitized_result':'published_excerpt',text:safeResult(full?row.local_result:row.excerpt)};
}

export function directory({device,desktopHome,local,view,store,principal,projects,visible,can}){
  const workspaces=new Map(),threads=[];
  const originals=originalThreads(device,local,desktopHome);
  function add(t){
    const {device_ref,workspace_ref,workspace_type,project_ref,project,working_directory,capabilities}=t;
    const prior=workspaces.get(workspace_ref);
    if(prior)prior.capabilities=[...new Set([...prior.capabilities,...capabilities])];
    else workspaces.set(workspace_ref,{device_ref,workspace_ref,workspace_type,project_ref,project,working_directory,capabilities});
    if(t.thread_ref)threads.push(t);
  }
  for(const p of view.projects){
    const cfg=projects.get(p.project_ref);
    if(!cfg.development&&!cfg.desktopOnly)add({device_ref:device,workspace_ref:reference('readonly',cfg.scope),workspace_type:'readonly',
      project_ref:p.project_ref,project:p.project_ref,working_directory:basename(cfg.cwd),capabilities:p.allow});
  }
  for(const s of view.threads){
    const p=projects.get(s.project_ref);
    if(!p)continue;
    const desktop=s.route==='desktop_queue';
    const records=store.rows("SELECT * FROM operations WHERE principal IS ? AND thread=? AND dry=0 AND phase!='rejected' ORDER BY rowid DESC",principal,s.thread_ref).filter(row=>visible(row,principal));
    if(desktop&&p.mobileDesktop){
      // Promote the existing metadata row, keeping both public references.
      // A scope change or missing Desktop record must never select a ZIP copy.
      let t=originals.find(x=>x.thread_ref===s.thread_ref);
      if(!t&&!p.desktopOnly&&s.workspace_ref){
        t={device_ref:device,workspace_ref:s.workspace_ref,workspace_type:'desktop',project_ref:s.project_ref,project:s.project_ref,
          working_directory:basename(p.cwd),capabilities:['read_metadata'],title:s.title,thread_ref:s.thread_ref,
          state:'unknown',last_active:null,expected_revision:null,active_operation_ref:null,queued_operations:[]};
        originals.push(t);
      }
      if(!t)continue;
      if(s.state==='blocked'){t.state='blocked';continue}
      t.capabilities.push('queue');
      if(local.allow.includes('result')&&local.projects.includes(p.project_ref))t.capabilities.push('read_result');
      t.expected_revision=s.expected_revision;
      t.queued_operations=records.filter(x=>x.state==='queued').reverse().map(x=>x.op);
      t.active_operation_ref=records.find(x=>x.state==='started')?.op??null;
      if(s.activity)Object.assign(t,s.activity,{last_active:s.activity.last_active??t.last_active});
      continue;
    }
    const original=records.find(x=>x.action==='dispatch'),last=records[0];
    if(!desktop&&!original)continue;
    const b=p.development?JSON.parse(original.binding):{};
    const project=p.development?safeResult(b.folder||'ZIP') : p.project_ref;
    const active=records.find(x=>x.phase==='sending');
    const waiting=records.filter(x=>['approval','ready','scheduled'].includes(x.phase)).reverse();
    const type=desktop?'desktop':p.development?'zip_copy':'readonly';
    const ws=p.development?reference(type,p.scope,b.key):reference(type,p.scope);
    const caps=desktop?['read_metadata','queue']:['read_metadata',...(s.state==='blocked'?[]:['queue'])];
    if(!desktop){
      if(can(original,'result'))caps.push('read_result');
      if(waiting.some(x=>can(x,'cancel')))caps.push('cancel');
      for(const c of ['interrupt','steer'])if(active?.state==='started'&&can(active,c))caps.push(c);
    }
    add({device_ref:device,workspace_ref:ws,workspace_type:type,project_ref:s.project_ref,project,
      working_directory:p.development?'workshop/'+ws.slice(0,8)+'/'+project:basename(p.cwd),
      capabilities:caps,title:s.label??(project+' · '+type+' · '+s.thread_ref.slice(0,8)),
      thread_ref:s.thread_ref,state:desktop?'queue_only':s.state==='blocked'?'blocked':active?'running':waiting.length?'queued':'idle',
      expected_revision:s.expected_revision,active_operation_ref:active?.op??null,queued_operations:waiting.map(x=>x.op),last_active:last?.updated??null});
  }
  for(const t of originals)add(t);
  return {threads,workspaces:[...workspaces.values()],originals};
}
