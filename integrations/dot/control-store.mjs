import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {digest} from './control-values.mjs';
import {reject} from './control-contract.mjs';

export const fresh=()=>randomBytes(16).toString('hex');
export const reference=(...parts)=>digest(parts).slice(0,32);
export const requestKey=(principal,requestId)=>digest(principal===null?requestId:[principal,requestId]);
const now=()=>new Date().toISOString();

// Only the private work queue retains pending text. The append-only audit never sees it.
export function openControlStore(file){
  const db=new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON');
  const version=db.prepare('PRAGMA user_version').get().user_version;
  if(version>2){db.close();throw Error('Newer control ledger')}
  try{
    db.exec('BEGIN IMMEDIATE;'+
    'CREATE TABLE IF NOT EXISTS operations('+
      'op TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,fingerprint TEXT NOT NULL,action TEXT,project TEXT,scope TEXT,'+
      'route TEXT,approval TEXT,dry INTEGER,task TEXT,thread TEXT,manager TEXT,revision TEXT,'+
      'state TEXT,code TEXT,created TEXT,updated TEXT,phase TEXT,body TEXT,binding TEXT,decision TEXT,turn TEXT,'+
      'local_result TEXT,excerpt TEXT,notified INTEGER DEFAULT 0);'+
    'CREATE INDEX IF NOT EXISTS by_task ON operations(task);'+
    'CREATE INDEX IF NOT EXISTS by_phase ON operations(phase);'+
    'CREATE TABLE IF NOT EXISTS desktop_checks(op TEXT PRIMARY KEY,next_at INTEGER NOT NULL,checked_at TEXT NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS turn_controls(ref TEXT PRIMARY KEY, request_key TEXT UNIQUE, fingerprint TEXT, op TEXT, command TEXT, state TEXT, code TEXT, updated TEXT);'+
    'CREATE INDEX IF NOT EXISTS controls_target ON turn_controls(op);'+
    'CREATE TABLE IF NOT EXISTS tool_events(seq INTEGER PRIMARY KEY,op TEXT,at TEXT,tool TEXT,status TEXT);'+
    'CREATE INDEX IF NOT EXISTS tools_target ON tool_events(op,seq);'+
    'CREATE TABLE IF NOT EXISTS sessions(ref TEXT PRIMARY KEY,native TEXT UNIQUE,project TEXT,scope TEXT,revision TEXT,last_turn TEXT,blocked INTEGER DEFAULT 0);'+
    'CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY,at TEXT,op TEXT,action TEXT,state TEXT,code TEXT);'+
    'CREATE INDEX IF NOT EXISTS by_op ON audit(op);');
  // Existing operations have no independently authorized principal. Keep the
  // evidence, but do not migrate an old approval into a new authorization.
    if(version<2)db.exec('ALTER TABLE operations ADD COLUMN principal TEXT; ALTER TABLE sessions ADD COLUMN principal TEXT;');
    db.exec('PRAGMA user_version=2; COMMIT');
  }catch(e){db.close();throw e}
  const one=(sql,...args)=>db.prepare(sql).get(...args);
  const rows=(sql,...args)=>db.prepare(sql).all(...args);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  function atomic(fn){
    db.exec('BEGIN IMMEDIATE');
    try{const result=fn();db.exec('COMMIT');return result}
    catch(e){db.exec('ROLLBACK');throw e}
  }
  const get=op=>one('SELECT * FROM operations WHERE op=?',op);
  const audit=(action,code,op=null,state=null,at=now())=>run(
    'INSERT INTO audit(at,op,action,state,code) VALUES(?,?,?,?,?)',at,op,action,state,code);
  // Local decision and service claims use different columns. Only the service advances phases.
  function insert({action,args,project,route,approval,scope,binding,task,thread,manager,principal=null}){
    const op=fresh(),at=now();
    const state=args.dry_run?'preflight_passed':approval==='local'?'awaiting_approval':'queued';
    const phase=args.dry_run?'done':approval==='local'?'approval':'ready';
    atomic(()=>{
      run('INSERT INTO operations(op,request_key,fingerprint,action,project,scope,route,approval,dry,task,thread,manager,revision,state,created,updated,phase,body,binding,principal) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        op,requestKey(principal,args.request_id),digest([action,args]),action,project,scope,route,approval,+args.dry_run,
        task??null,thread??null,manager??null,args.expected_revision??null,state,at,at,phase,
        args.dry_run?null:JSON.stringify(args),JSON.stringify(binding),principal);
      audit(action,null,op,state,at);
    });
    return get(op);
  }
  // Transition and audit share a commit. 'sending' survives an uncertain network boundary.
  function update(op,state,phase,code=null,extra={}){
    const row=get(op),at=now();
    const drop=['done','unknown','observing'].includes(phase)||['delivered','started'].includes(state);
    run('UPDATE operations SET notified=CASE WHEN state=? THEN notified ELSE 0 END,state=?,phase=?,code=?,updated=?,body=?,thread=?,turn=?,local_result=? WHERE op=?',
      state,
      state,phase,code,at,drop?null:row.body,extra.thread??row.thread,extra.turn??row.turn,extra.result??row.local_result,op);
    if(state!==row.state||code!==row.code)audit(row.action,code,op,state,at);
    if(phase==='done'&&row.route==='desktop_queue')run('DELETE FROM desktop_checks WHERE op=?',op);
    return get(op);
  }
  const change=(...args)=>atomic(()=>update(...args));
  const session=ref=>one('SELECT * FROM sessions WHERE ref=?',ref);
  function receipt(row,device_ref){
    const bound=row.route==='codex'&&row.thread?session(row.thread):null;
    if(row.route==='codex'&&row.thread&&(!bound||bound.principal!==row.principal||bound.scope!==row.scope))reject('TARGET_NOT_FOUND');
    const revision=row.route==='codex'?bound?.revision:row.revision;
    const report=row.route==='codex'&&row.binding?JSON.parse(row.binding).report:null;
    return {operation_ref:row.op,device_ref,project_ref:row.project,action:row.action,state:row.state,
      ...(report?{development:report,artifact_ready:report.archive_sha256!==null}:{}),
      dry_run:Boolean(row.dry),task_ref:row.task,thread_ref:row.thread,manager_ref:row.manager,
      expected_revision:revision??null,route:row.route,approval:row.approval,code:row.code,updated_at:row.updated,
      result_excerpt:row.excerpt,history:rows('SELECT state,at FROM audit WHERE op=? AND state IS NOT NULL ORDER BY seq',row.op)};
  }
  const lastStatus=s=>one("SELECT state FROM operations WHERE thread=? AND turn=? AND state='interrupted'",s.ref,s.last_turn)?.state??'completed';
  return {db,one,rows,run,atomic,insert,get,session,change,update,receipt,audit,lastStatus};
}

// This CLI-only path never runs an operation. Approval is consumed by the next policy check.
export function localDecision(file,op,decision,excerpt){
  const db=new DatabaseSync(file);
  try{
    db.exec('PRAGMA busy_timeout=3000');
    if(decision==='show'){
      const item=db.prepare('SELECT o.action,o.project,o.route,o.state,o.code,o.task,o.body,o.binding,s.native,o.turn,o.local_result FROM operations o LEFT JOIN sessions s ON s.ref=o.thread WHERE o.op=?').get(op);
      if(!item)reject('TARGET_NOT_FOUND');
      return item;
    }
    db.exec('BEGIN IMMEDIATE');
    if(decision==='publish'){
      if(!excerpt?.trim()||excerpt.length>1600||/[\u0000-\u0008\u001b]/u.test(excerpt))reject('INVALID_ARGUMENT');
      if(!db.prepare("UPDATE operations SET excerpt=?,updated=? WHERE op=? AND state='completed' AND route='codex'").run(excerpt,now(),op).changes)
        reject('TARGET_NOT_FOUND');
    }else if(!['approve','deny'].includes(decision)||!db.prepare(
      "UPDATE operations SET decision=? WHERE op=? AND phase='approval' AND decision IS NULL").run(decision,op).changes)
      reject('STALE_TARGET');
    db.prepare('INSERT INTO audit(at,op,action) VALUES(?,?,?)').run(now(),op,'local_'+decision);
    db.exec('COMMIT');
    return {operation_ref:op,decision};
  }finally{db.close()}
}
