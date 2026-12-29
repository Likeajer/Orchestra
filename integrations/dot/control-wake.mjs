import {reference} from './control-store.mjs';
import {reject} from './control-contract.mjs';

// The local Bridge owns the native identity, Goal grant and outbox claim.
export function bridgeWakes(token,port=4317){
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('Invalid Bridge wake credential');
  async function request(body){
    const response=await fetch('http://127.0.0.1:'+port+'/private/dot/wakes',{
      method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(body?45000:20000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{}),
    });
    if(response.status===409||response.status===404)reject('STALE_TARGET');
    if(response.status===401||response.status===403)reject('FORBIDDEN');
    if(!response.ok)throw Error('Wake endpoint unavailable');
    return response.json();
  }
  return {list:async()=>(await request()).candidates,wake:(identity,beforeSubmit)=>{
    beforeSubmit?.();
    return request(identity);
  }};
}

// Revision includes the wait generation even if the same thread supervises another attempt.
export function managerTarget(c,project,principal=null){
  const {taskId,managerThreadId,wakeId,attemptId,revision,evidenceRevision,taskRevision,waitId}=c;
  const identity={taskId,managerThreadId,wakeId,attemptId,revision,evidenceRevision,taskRevision,waitId,workspace:c.workspace};
  if(Object.values(identity).some(v=>v===undefined||v===null||v===''))reject('SOURCE_UNAVAILABLE');
  const running=Boolean(c.transportReceipt)&&['sent','acknowledged','accepted'].includes(c.status);
  // The same native wait may be granted independently. Its public references
  // are capabilities only within the issuing authorization.
  const scope=principal===null?project.scope:reference(project.scope,principal);
  return {identity,view:{
    project_ref:project.project_ref,manager_ref:reference(scope,'manager',managerThreadId),
    task_ref:reference(scope,'task',taskId,attemptId),
    expected_revision:reference(scope,identity),eligible:c.eligible===true&&c.status==='pending',
    state:running?'running':c.eligible?'sleeping':c.status==='sending'?'pending':'blocked',
  }};
}
