import {createHmac,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {action,reject} from './control-contract.mjs';

// References name requests, never credentials. A grant ID is an ownership
// generation. Reauthorization cannot silently inherit the old execution queue.
const id=bytes=>randomBytes(bytes).toString('hex');
const requestSchema=z.strictObject({
  permission_profile:z.enum(['read-only','isolated-development']),
  projects:z.array(z.strictObject({project_ref:z.string().min(1),allow:z.array(action).min(1).max(3),
    external:z.boolean().default(false)})).min(1).max(64),
});
const hour=3600000;
const file=root=>join(root,'identity.sqlite');
const keyFile=root=>join(root,'identity-key');
const hash=(key,...fields)=>createHmac('sha256',key).update(JSON.stringify(fields)).digest('hex');

function privateKey(root){
  const name=keyFile(root),info=lstatSync(name);
  if(!info.isFile()||info.nlink!==1||info.size!==32)reject('DISABLED');
  return readFileSync(name);
}

// Desktop ownership is an additional local restriction on an existing Site
// grant. Persist only a keyed fingerprint, never raw account identifiers.
export function desktopOwner(root,user,account){
  if(typeof user!=='string'||!user.trim()||typeof account!=='string'||!account.trim())return null;
  const key=privateKey(root);
  try{return hash(key,'desktop-owner-v1',user,account)}finally{key.fill(0)}
}
function database(root){
  if(!existsSync(file(root)))reject('DISABLED');
  const db=new DatabaseSync(file(root));
  db.exec('PRAGMA busy_timeout=4000; PRAGMA synchronous=FULL');
  if(db.prepare('PRAGMA user_version').get().user_version!==1){db.close();reject('DISABLED')}
  return db;
}
// A separate database keeps the session recovery path unchanged. Initialization
// never imports candidates or principals from pairing.sqlite.
export function initIdentity(root){
  if(!existsSync(keyFile(root))){
    if(existsSync(file(root)))reject('DISABLED');
    writeFileSync(keyFile(root),randomBytes(32),{flag:'wx',mode:0o600});
  }
  privateKey(root);
  if(existsSync(file(root))){database(root).close();return}
  const db=new DatabaseSync(file(root));
  try{
    db.exec('PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;'+
      'CREATE TABLE requests(ref TEXT PRIMARY KEY, principal_id TEXT UNIQUE NOT NULL, context TEXT NOT NULL, expires_at INTEGER NOT NULL);'+
      'CREATE TABLE grants(grant_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, principal_type TEXT NOT NULL, issuer TEXT NOT NULL,'+
      ' device_ref TEXT NOT NULL, permissions TEXT NOT NULL, permission_profile TEXT NOT NULL, context TEXT NOT NULL,'+
      ' created_at INTEGER NOT NULL,last_used_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,idle_ms INTEGER NOT NULL,'+
      ' revoked_at INTEGER,grant_version INTEGER NOT NULL);'+
      'CREATE UNIQUE INDEX current_grant ON grants(principal_id,device_ref) WHERE revoked_at IS NULL;'+
      'CREATE TABLE events(seq INTEGER PRIMARY KEY,at INTEGER NOT NULL,event TEXT NOT NULL,principal_id TEXT,grant_id TEXT,session_hmac TEXT);'+
      'PRAGMA user_version=1; COMMIT');
  }finally{db.close()}
}
function atomic(db,fn){
  db.exec('BEGIN IMMEDIATE');
  try{const result=fn();db.exec('COMMIT');return result}
  catch(e){db.exec('ROLLBACK');throw e}
}

function contextOf(key,config,scope){
  return hash(key,'policy-v1',config,scope);
}
function active(row,context,at){
  return row&&row.context===context&&row.revoked_at===null&&row.expires_at>at&&
    at>=row.created_at&&at>=row.last_used_at&&row.last_used_at+row.idle_ms>at;
}
function audit(db,at,event,principal,grant=null,session=null){
  db.prepare('INSERT INTO events(at,event,principal_id,grant_id,session_hmac) VALUES(?,?,?,?,?)')
    .run(at,event,principal,grant,session);
}

// Only the transport's validated introspection result is an identity. Model
// parameters, session IDs and changing access-token bytes never enter this key.
export function identityGate(root,{config,scope,device,enabled,now=Date.now}){
  const key=privateKey(root),context=contextOf(key,config,scope);
  const kind=config.provider==='sites'?'sites_user':'oauth_subject';
  const db=database(root);
  const current=db.prepare('SELECT * FROM grants WHERE grant_id=? AND device_ref=?');
  const lookup=db.prepare('SELECT * FROM grants WHERE principal_id=? AND device_ref=? AND revoked_at IS NULL');
  const valid=grant=>enabled()&&Boolean(active(current.get(grant,device),context,now()));
  function permit(grant,project,operation,external=false){
    const row=current.get(grant,device);
    return enabled()&&active(row,context,now())&&JSON.parse(row.permissions).some(
      p=>p.project_ref===project&&p.allow.includes(operation)&&(!external||p.external));
  }
  function identify(meta,discover,identity){
    if(!enabled())reject('DISABLED');
    if(!identity||identity.issuer!==config.issuer||!identity.subject)reject('FORBIDDEN');
    const principal=hash(key,kind==='sites_user'?'sites-user':'oauth-subject',identity.issuer,identity.subject);
    const label=meta?.['openai/session'];
    const session=typeof label==='string'&&label.length<=512?hash(key,'audit-session',label):null;
    const result=atomic(db,()=>{
      const at=now();
      if(!(identity.expires*1000>at))reject('FORBIDDEN');
      const row=lookup.get(principal,device);
      if(active(row,context,at)){
        db.prepare('UPDATE grants SET last_used_at=? WHERE grant_id=?').run(at,row.grant_id);
        audit(db,at,'authenticated',principal,row.grant_id,session);
        return {grant:row.grant_id};
      }
      if(!discover){
        audit(db,at,'denied',principal,null,session);
        return {};
      }
      db.prepare('DELETE FROM requests WHERE expires_at<=? OR context<>?').run(at,context);
      let candidate=db.prepare('SELECT ref FROM requests WHERE principal_id=?').get(principal);
      if(!candidate){
        if(db.prepare('SELECT count(*) n FROM requests').get().n>=32)reject('CAPACITY');
        candidate={ref:id(8)};
        db.prepare('INSERT INTO requests VALUES(?,?,?,?)').run(candidate.ref,principal,context,at+600000);
        audit(db,at,'requested',principal,null,session);
      }
      return candidate;
    });
    if(result.grant)return result.grant;
    if(result.ref)throw Object.assign(Error('PAIRING_REQUIRED'),{controlCode:'PAIRING_REQUIRED',pairingRef:result.ref});
    reject('FORBIDDEN');
  }
  return {identify,allowed:valid,permit,owns:grant=>Boolean(current.get(grant,device)),close:()=>{db.close();key.fill(0)}};
}

function validatePermissions(input,projects){
  const request=requestSchema.parse(input);
  const seen=new Set();
  for(const row of request.projects){
    const p=projects.get(row.project_ref);
    if(!p||(p.development&&request.permission_profile!=='isolated-development')||seen.has(row.project_ref)||!row.allow.every(a=>p.allow.includes(a))||
      (row.allow.includes('wake')&&!row.external))reject('FORBIDDEN');
    seen.add(row.project_ref);
  }
  return request;
}
// The local CLI must remain able to revoke grants during an IdP outage or
// after configuration changes. No challenge or bearer can authorize this API.
export function manageIdentity(root,command,{ref,input,config,scope,registered,now=Date.now}={}){
  const db=database(root);
  try{
    return atomic(db,()=>{
      const at=now();
      if(command==='revoke'){
        const row=db.prepare('SELECT * FROM grants WHERE grant_id=?').get(ref);
        if(!row)reject('TARGET_NOT_FOUND');
        if(row.revoked_at===null){
          db.prepare('UPDATE grants SET revoked_at=? WHERE grant_id=?').run(at,ref);
          db.prepare('DELETE FROM requests WHERE principal_id=?').run(row.principal_id);
          audit(db,at,'revoked',row.principal_id,ref);
        }
        return {grant_id:ref,revoked_at:row.revoked_at??at};
      }
      if(command==='list'||command==='show'){
        const found=command==='list'?db.prepare('SELECT * FROM grants ORDER BY created_at DESC').all():
          db.prepare('SELECT * FROM grants WHERE grant_id=?').all(ref);
        if(command==='show'&&!found.length)reject('TARGET_NOT_FOUND');
        return found.map(({context,permissions,...row})=>({...row,permissions:JSON.parse(permissions)}));
      }
      const context=contextOf(privateKey(root),config,scope);
      if(command==='requests')return db.prepare('SELECT ref,principal_id,expires_at FROM requests WHERE expires_at>? AND context=?').all(at,context);
      if(command!=='grant')reject('INVALID_ARGUMENT');
      const request=validatePermissions(input,registered.projects);
      const item=db.prepare('SELECT * FROM requests WHERE ref=? AND context=? AND expires_at>?').get(ref,context,at);
      if(!item)reject('STALE_TARGET');
      const device=registered.config.device_ref,principal=item.principal_id;
      const old=db.prepare('SELECT * FROM grants WHERE principal_id=? AND device_ref=? AND revoked_at IS NULL').get(principal,device);
      if(active(old,context,at))reject('REQUEST_CONFLICT');
      // A local grant starts a new resource namespace even after natural expiry.
      if(old)db.prepare('UPDATE grants SET revoked_at=? WHERE grant_id=?').run(at,old.grant_id);
      const version=db.prepare('SELECT coalesce(max(grant_version),0)+1 n FROM grants WHERE principal_id=? AND device_ref=?').get(principal,device).n;
      const grant=id(16);
      db.prepare('INSERT INTO grants VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)').run(
        grant,principal,config.provider==='sites'?'sites_user':'oauth_subject',config.issuer,device,JSON.stringify(request.projects),request.permission_profile,
        context,at,at,at+config.grant_hours*hour,config.idle_hours*hour,version);
      db.prepare('DELETE FROM requests WHERE ref=?').run(ref);
      audit(db,at,'granted',principal,grant);
      return {grant_id:grant,grant_version:version,device_ref:device,principal_id:principal};
    });
  }finally{db.close()}
}
