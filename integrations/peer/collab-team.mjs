// Team membership is bilateral with the coordinator. Only that coordinator can join evidence across its own contacts.
import { day, fail, parse } from './common.mjs';
import { fingerprint, ledger } from './collab-store.mjs';
import { costs, outputs, product } from './collab-schema.mjs';

export const targetOf = (t) => ({ task_id: t.task_id, version: t.version });
export function requireState(ok, code = 'NOT_ACTIVE') {
  if (!ok) fail(code);
}
export function validUntil(d, until, max = d.now + 30 * day) {
  requireState(until > d.now, 'EXPIRED');
  requireState(until <= max, 'SCOPE_DENIED');
}
export function taskOf(d, t) {
  const task = d.get('task', t.task_id);
  requireState(task.version === t.version, 'STALE_VERSION');
  return task;
}
const roles = {
  backend: 'publish_contract',
  client: 'implement_client',
  reviewer: 'verify_contract',
  contributor: 'agent_summary',
};
export function membership(d, team_id, coordinator) {
  const team = d.get('team', team_id);
  requireState(team.state === 'joined' && team.coordinator === coordinator, 'SCOPE_DENIED');
  validUntil(d, team.until);
  return team;
}

// Verify a task's authority again at admission, local execution, result handoff and retrieval.
export function authority(d, t, checkDeadline = true) {
  const scope = d.get('scope', t.scope_id);
  requireState(scope.requester === t.requester && scope.state === 'granted', 'SCOPE_DENIED');
  validUntil(d, scope.until);
  if (checkDeadline) validUntil(d, t.deadline, scope.until);
  requireState(
    scope.actions.includes(t.action) && outputs[t.action].every((k) => scope.fields.includes(k)),
    'SCOPE_DENIED'
  );
  requireState(t.units === costs[t.action] && t.units <= scope.per_task, 'BUDGET_EXCEEDED');
  if (t.team_id) {
    const team = membership(d, t.team_id, t.requester);
    requireState(
      team.project === scope.project &&
        (roles[team.role] === t.action || t.action === 'public_status') &&
        t.deadline <= team.until,
      'SCOPE_DENIED'
    );
  } else
    requireState(
      !t.depends_on?.length && !['implement_client', 'verify_contract'].includes(t.action),
      'DEPENDENCY_BLOCKED'
    );
  return scope;
}
export function teamEvent(d, e, local) {
  let team = d.get('team', e.team_id, false);
  if (e.type === 'team_invite') {
    requireState(!team, 'REQUEST_CONFLICT');
    validUntil(d, e.until);
    team = { ...e, state: 'invited', coordinator: local };
  } else {
    requireState(team && team.state !== 'left', 'NOT_ACTIVE');
    if (e.type === 'team_response') {
      requireState(team.coordinator !== local && team.state === 'invited', 'FORBIDDEN');
      validUntil(d, team.until);
      team.state = e.join ? 'joined' : 'left';
    } else {
      team.state = 'left';
      endAccess(d, 'team_id', e.team_id, 'membership_ended');
    }
  }
  d.put('team', team.team_id, team);
}

// This lookup is never available on its own at the network boundary. A proposed edge points to an existing task.
// This disallows cycles, reassignment by alias and references to discarded or superseded revisions.
function sourceTask(d, task, ref) {
  requireState(!!task.team_id && task.task_id !== ref.task_id, 'DEPENDENCY_BLOCKED');
  const rows = d.s.rows(
    "SELECT l.peer_ref,r.value FROM collab_records r JOIN collab_links l USING(channel) JOIN contacts c USING(peer_ref) WHERE r.type='task' AND r.key=? AND l.state='active' AND c.state='active' AND json_extract(r.value,'$.requester')=1",
    ref.task_id
  );
  requireState(rows.length === 1, 'DEPENDENCY_BLOCKED');
  const source = ledger(d.s, rows[0].peer_ref),
    t = JSON.parse(rows[0].value);
  requireState(
    t.team_id === task.team_id &&
      t.version === ref.version &&
      !['cancelled', 'rejected', 'invalidated', 'abandoned', 'changes', 'clarify', 'cancel_requested'].includes(
        t.state
      ),
    'DEPENDENCY_BLOCKED'
  );
  requireState(source.peer !== d.peer, 'DEPENDENCY_BLOCKED');
  authority(source, t, false);
  return { source, t };
}
export function dependencies(d, t, ready = false) {
  const deps = t.depends_on ?? [];
  requireState(new Set(deps.map((x) => x.task_id)).size === deps.length, 'DEPENDENCY_BLOCKED');
  if (t.action === 'implement_client') requireState(deps.length === 1, 'DEPENDENCY_BLOCKED');
  if (t.action === 'verify_contract') requireState(deps.length === 2, 'DEPENDENCY_BLOCKED');
  if (!t.requester) return [];
  const sources = deps.map((x) => sourceTask(d, t, x));
  const kinds = sources.map((x) => x.t.action);
  if (t.action === 'implement_client' || t.action === 'verify_contract')
    requireState(kinds.includes('publish_contract'), 'DEPENDENCY_BLOCKED');
  if (t.action === 'verify_contract') requireState(kinds.includes('implement_client'), 'DEPENDENCY_BLOCKED');
  if (!ready) return [];
  const audience = membership(d, t.team_id, true).role;
  return sources.map(({ source, t: parent }) => {
    requireState(parent.state === 'accepted' && parent.artifact_ref, 'DEPENDENCY_BLOCKED');
    const item = artifact(source, { ...targetOf(parent), artifact_ref: parent.artifact_ref });
    requireState(item.share_with.includes(audience), 'SCOPE_DENIED');
    return { ...targetOf(parent), ...item };
  });
}

// Artifacts are bounded data objects. No bearer link can be replayed from another peer, role, channel or version.
export function checkData(action, data) {
  parse(product, data);
  const fields = outputs[action];
  requireState(
    Object.keys(data).length === fields.length && fields.every((k) => Object.hasOwn(data, k)),
    'SCOPE_DENIED'
  );
}
export function artifact(d, key) {
  const t = taskOf(d, key);
  authority(d, t, false);
  requireState(t.artifact_ref === key.artifact_ref && ['delivered', 'accepted'].includes(t.state), 'REVOKED');
  const item = d.get('artifact', key.artifact_ref);
  validUntil(d, item.until);
  requireState(t.sha256 === item.sha256 && fingerprint(item.data) === item.sha256, 'CHECK_FAILED');
  return item;
}
export function checkProofs(d, t, proofs) {
  const role = membership(d, t.team_id, t.requester).role;
  const refs = t.depends_on ?? [];
  requireState(proofs.length === refs.length && proofs.length > 0, 'DEPENDENCY_BLOCKED');
  for (const [i, p] of proofs.entries()) {
    requireState(
      p.task_id === refs[i].task_id && p.version === refs[i].version && p.share_with.includes(role),
      'DEPENDENCY_BLOCKED'
    );
    requireState(fingerprint(p.data) === p.sha256, 'CHECK_FAILED');
    validUntil(d, p.until);
    // Sharing an agent's free-form report with other members requires an independent reviewed task.
    const kind = 'user_field' in p.data ? 'publish_contract' : 'client_field' in p.data ? 'implement_client' : null;
    requireState(kind, 'SCOPE_DENIED');
    checkData(kind, p.data);
  }
  if (t.action === 'implement_client' || t.action === 'verify_contract') {
    const backend = proofs.find((p) => p.data.user_field);
    const client = proofs.find((p) => p.data.client_field);
    requireState(
      backend && (t.action !== 'verify_contract' || client?.data.api_version === backend.data.api_version),
      'DEPENDENCY_BLOCKED'
    );
  }
}
export function reviewedInputs(d, t) {
  if (!t.depends_on?.length) return [];
  const proofs = d.get('evidence', t.task_id).proofs;
  checkProofs(d, t, proofs);
  if (t.requester) requireState(fingerprint(dependencies(d, t, true)) === fingerprint(proofs), 'DEPENDENCY_BLOCKED');
  return proofs;
}

// Revoke usable references. Immutable audit metadata and hashes remain readable for prior work.
export function discard(d, t) {
  if (t.artifact_ref)
    d.s.run("DELETE FROM collab_records WHERE channel=? AND type='artifact' AND key=?", d.channel, t.artifact_ref);
  d.s.run("DELETE FROM collab_records WHERE channel=? AND type IN ('evidence','work') AND key=?", d.channel, t.task_id);
}
export function invalidateChildren(d, t) {
  if (!t.requester || !t.team_id) return;
  const queue = [targetOf(t)];
  while (queue.length) {
    const parent = queue.shift();
    const children = d.s.rows(
      "SELECT l.peer_ref,r.value FROM collab_records r JOIN collab_links l USING(channel) JOIN contacts c USING(peer_ref) WHERE r.type='task' AND l.state='active' AND c.state='active' AND json_extract(r.value,'$.requester')=1 AND json_extract(r.value,'$.team_id')=? AND json_extract(r.value,'$.state') NOT IN ('invalidated','cancelled','abandoned','rejected') AND EXISTS (SELECT 1 FROM json_each(r.value,'$.depends_on') a WHERE json_extract(a.value,'$.task_id')=? AND json_extract(a.value,'$.version')=?)",
      t.team_id,
      parent.task_id,
      parent.version
    );
    for (const child of children) {
      const dep = ledger(d.s, child.peer_ref),
        task = JSON.parse(child.value);
      task.state = 'invalidated';
      task.reason = 'dependency_changed';
      discard(dep, task);
      dep.put('task', task.task_id, task);
      dep.send({ type: 'invalidate', ...targetOf(task), reason: task.reason });
      queue.push(targetOf(task));
    }
  }
}
export function endAccess(d, key, value, reason) {
  const rows = d.s.rows(
    "SELECT value FROM collab_records WHERE channel=? AND type='task' AND json_extract(value,?)=?",
    d.channel,
    '$.' + key,
    value
  );
  for (const r of rows) {
    const t = JSON.parse(r.value);
    discard(d, t);
    if (!['rejected', 'cancelled', 'invalidated', 'abandoned'].includes(t.state)) {
      t.state = 'invalidated';
      t.reason = reason;
      d.put('task', t.task_id, t);
      invalidateChildren(d, t);
    }
  }
}
