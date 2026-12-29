// Apply the same state machine at both ends. "local" is a property of the trusted caller, never a wire field.
import { fail, id, parse, PeerError } from './common.mjs';
import { fingerprint } from './collab-store.mjs';
import { frame, outputs } from './collab-schema.mjs';
import {
  authority,
  checkData,
  checkProofs,
  dependencies,
  discard,
  endAccess,
  invalidateChildren,
  requireState,
  reviewedInputs,
  targetOf,
  taskOf,
  teamEvent,
  validUntil,
} from './collab-team.mjs';

const confined = (t) => ({ ...targetOf(t), scope_id: t.scope_id, ...(t.team_id ? { team_id: t.team_id } : {}) });
function scopeEvent(d, e, local, secret) {
  const scope = d.get('scope', e.scope_id, false);
  if (e.type === 'scope_request') {
    requireState(!scope, 'REQUEST_CONFLICT');
    return d.put('scope', e.scope_id, { ...e, requester: local, state: 'requested' });
  }
  requireState(scope && scope.requester !== local, 'FORBIDDEN');
  if (e.type === 'revoke_scope') {
    requireState(scope.state === 'granted');
    scope.state = 'revoked';
    d.s.run("DELETE FROM collab_records WHERE channel=? AND type='policy' AND key=?", d.channel, e.scope_id);
    endAccess(d, 'scope_id', e.scope_id, 'scope_ended');
  } else if (e.type === 'deny_scope') {
    requireState(scope.state === 'requested');
    scope.state = 'denied';
  } else {
    requireState(scope.state === 'requested');
    validUntil(d, e.until);
    requireState(
      e.actions.every((a) => scope.actions.includes(a) && outputs[a].every((f) => e.fields.includes(f))) &&
        e.fields.every((f) => scope.fields.includes(f)) &&
        e.per_task <= e.total,
      'SCOPE_DENIED'
    );
    Object.assign(scope, e, { state: 'granted', spent: 0 });
    if (local) {
      const { snapshot, auto_status } = secret;
      if (auto_status) requireState(e.actions.includes('public_status') && !!snapshot.status, 'SCOPE_DENIED');
      for (const a of ['public_status', 'publish_contract'])
        if (e.actions.includes(a))
          requireState(
            outputs[a].every((k) => snapshot[k] !== undefined),
            'SCOPE_DENIED'
          );
      d.put('policy', e.scope_id, { snapshot, auto_status, count: 0, last: 0, until: e.until });
    }
  }
  return d.put('scope', e.scope_id, scope);
}

// Units count authorized, bounded local operations, not model tokens. A lost result cannot refund or rerun a job.
function reserve(d, t) {
  const scope = authority(d, t);
  reviewedInputs(d, t);
  requireState(scope.spent + t.units <= scope.total, 'BUDGET_EXCEEDED');
  scope.spent += t.units;
  d.put('scope', t.scope_id, scope);
  t.reserved = t.units;
  t.state = 'assigned';
}
function proposal(d, e, local) {
  const old = d.get('task', e.task_id, false);
  if (old) {
    requireState(
      old.requester === local &&
        old.version + 1 === e.version &&
        old.team_id === e.team_id &&
        ['changes', 'clarify', 'rejected', 'invalidated', 'abandoned', 'cancelled', 'accepted'].includes(old.state),
      'STALE_VERSION'
    );
    d.put('revision', e.task_id + '.' + old.version, old);
    discard(d, old);
    invalidateChildren(d, old);
  } else requireState(e.version === 1, 'STALE_VERSION');
  const task = { ...e, requester: local, state: e.depends_on?.length ? 'blocked' : 'proposed', sequence: 0 };
  const scope = authority(d, task);
  requireState(scope.spent + e.units <= scope.total, 'BUDGET_EXCEEDED');
  dependencies(d, task);
  return d.put('task', e.task_id, task);
}
function deliver(d, t, e, local) {
  const scope = authority(d, t);
  reviewedInputs(d, t);
  requireState(t.state === 'assigned' && t.reserved === t.units, 'NOT_ACTIVE');
  validUntil(
    d,
    e.until,
    Math.min(scope.until, t.deadline, ...(t.depends_on?.length ? reviewedInputs(d, t).map((x) => x.until) : []))
  );
  checkData(t.action, e.data);
  requireState(fingerprint(e.data) === e.sha256 && !d.get('artifact', e.artifact_ref, false), 'CHECK_FAILED');
  requireState(
    !e.share_with.length || (t.team_id && ['publish_contract', 'implement_client'].includes(t.action)),
    'SCOPE_DENIED'
  );
  const item = {
    artifact_ref: e.artifact_ref,
    sha256: e.sha256,
    until: e.until,
    data: e.data,
    share_with: e.share_with,
  };
  d.put('artifact', item.artifact_ref, item);
  Object.assign(t, {
    state: 'delivered',
    artifact_ref: item.artifact_ref,
    sha256: item.sha256,
    artifact_until: item.until,
    automated: !!e.auto_source,
  });
  if (local) d.s.run("DELETE FROM collab_records WHERE channel=? AND type='work' AND key=?", d.channel, t.task_id);
}

// A single optional rule can answer an explicit status proposal. Only the preapproved enum is returned.
// No free text, follow-up, incoming reply, acknowledgment or automatic event can start another chain.
function autoStatus(d, t, source) {
  if (t.action !== 'public_status' || t.team_id || t.state !== 'proposed') return;
  const policy = d.get('policy', t.scope_id),
    rule = policy.auto_status;
  if (!rule || policy.count >= rule.max_replies || d.now - policy.last < rule.min_interval_ms) return;
  // A full outbox must not prevent the Bridge from receiving the next withdrawal.
  if (
    d.s.one("SELECT count(*) n FROM collab_events WHERE channel=? AND dir='out' AND state='accepted_local'", d.channel)
      .n >= d.s.limits.max_pending
  )
    return;
  const until = Math.min(t.deadline, d.now + rule.timeout_ms);
  const data = { status: policy.snapshot.status };
  const result = {
    type: 'delivery',
    ...confined(t),
    auto_source: source,
    artifact_ref: id(),
    sha256: fingerprint(data),
    data,
    until,
    share_with: [],
  };
  reserve(d, t);
  deliver(d, t, result, true);
  policy.count++;
  policy.last = d.now;
  d.put('policy', t.scope_id, policy);
  d.put('task', t.task_id, t);
  d.send(result, until);
}

function transition(d, e, local, secret = undefined, source = undefined) {
  if (['scope_request', 'grant', 'deny_scope', 'revoke_scope'].includes(e.type)) return scopeEvent(d, e, local, secret);
  if (['team_invite', 'team_response', 'team_leave'].includes(e.type)) return teamEvent(d, e, local);
  if (e.type === 'propose') {
    const t = proposal(d, e, local);
    if (!local) autoStatus(d, t, source);
    return;
  }
  const t = taskOf(d, e);
  if (e.type === 'dependencies' || e.type === 'delivery')
    requireState(e.scope_id === t.scope_id && e.team_id === t.team_id, 'SCOPE_DENIED');
  const requester = t.requester === local;
  requireState(requester === ['dependencies', 'cancel', 'review', 'invalidate'].includes(e.type), 'FORBIDDEN');
  // A cancellation request may cross an already committed acceptance or delivery. Preserve both pieces of evidence.
  const crossed =
    t.state === 'cancel_requested' && t.requester && !local && ['decision', 'progress', 'delivery'].includes(e.type);
  if (crossed) t.state = t.previous;
  if (e.type === 'invalidate') {
    requireState(!!t.team_id && !!t.depends_on?.length, 'FORBIDDEN');
    discard(d, t);
    t.state = 'invalidated';
    t.reason = e.reason;
  } else if (e.type === 'cancel') {
    if (!local && ['delivered', 'clarify', 'rejected'].includes(t.state)) {
      d.send({ type: 'cancel_response', ...targetOf(t), agree: false });
      return;
    }
    requireState(['blocked', 'proposed', 'assigned'].includes(t.state));
    t.previous = t.state;
    t.state = 'cancel_requested';
    t.reason = e.reason;
  } else if (e.type === 'cancel_response') {
    requireState(t.state === 'cancel_requested');
    t.state = e.agree ? 'cancelled' : t.previous;
    t.cancel_outcome = e.agree ? 'cancelled' : 'declined';
    if (e.agree) discard(d, t);
    delete t.previous;
  } else if (e.type === 'abandon') {
    requireState(['assigned', 'cancel_requested'].includes(t.state));
    t.state = 'abandoned';
    t.reason = e.reason;
    discard(d, t);
  } else {
    authority(d, t, e.type !== 'review');
    if (e.type === 'dependencies') {
      requireState(t.state === 'blocked', 'DEPENDENCY_BLOCKED');
      checkProofs(d, t, e.proofs);
      d.put('evidence', t.task_id, { proofs: e.proofs, deadline: t.deadline });
      t.state = 'proposed';
    } else if (e.type === 'decision') {
      requireState(t.state === 'proposed' || (t.state === 'blocked' && e.decision !== 'accept'), 'DEPENDENCY_BLOCKED');
      if (e.decision === 'accept') reserve(d, t);
      else t.state = e.decision === 'reject' ? 'rejected' : 'clarify';
      t.note = e.note;
    } else if (e.type === 'progress') {
      requireState(t.state === 'assigned' && e.sequence === t.sequence + 1, 'STALE_VERSION');
      reviewedInputs(d, t);
      t.sequence = e.sequence;
      t.stage = e.stage;
      t.note = e.note;
    } else if (e.type === 'delivery') {
      if (e.auto_source) {
        requireState(
          !local &&
            t.state === 'proposed' &&
            t.action === 'public_status' &&
            !t.team_id &&
            d.get('source', t.task_id).event_id === e.auto_source,
          'FORBIDDEN'
        );
        reserve(d, t);
      }
      deliver(d, t, e, local);
    } else if (e.type === 'review') {
      requireState(
        t.state === 'delivered' && t.artifact_ref === e.artifact_ref && t.sha256 === e.sha256,
        'STALE_VERSION'
      );
      validUntil(d, t.artifact_until);
      reviewedInputs(d, t);
      t.state = e.verdict;
      t.note = e.note;
      if (e.verdict === 'changes') {
        discard(d, t);
        invalidateChildren(d, t);
      }
    } else fail('INVALID_TYPE');
  }
  if (crossed) {
    t.previous = t.state;
    t.state = 'cancel_requested';
  }
  d.put('task', t.task_id, t);
}
export function applyIncoming(d, event, source) {
  transition(d, event, false, undefined, source);
}

// Convert owner actions into the smallest public event. Never spread a private grant or work snapshot into a frame.
function resolveEvent(d, c, seed) {
  if (c.type === 'scope_request') return { ...c, scope_id: seed };
  if (c.type === 'grant') {
    const { scope_id, until, actions, fields, total, per_task } = c;
    return { type: 'grant', scope_id, until, actions, fields, total, per_task };
  }
  if (c.type === 'team_invite') {
    if (c.team_id) {
      const linked = d.s.one(
        "SELECT r.value FROM collab_records r JOIN collab_links l USING(channel) JOIN contacts c USING(peer_ref) WHERE r.type='team' AND r.key=? AND l.state='active' AND c.state='active' AND json_extract(r.value,'$.coordinator')=1 AND json_extract(r.value,'$.state')<>'left' AND json_extract(r.value,'$.until')>?",
        c.team_id,
        d.now
      );
      requireState(linked && JSON.parse(linked.value).project === c.project, 'SCOPE_DENIED');
    }
    return { ...c, team_id: c.team_id ?? seed };
  }
  if (c.type === 'propose') {
    requireState(!!c.task_id === !!c.base_version, 'STALE_VERSION');
    const { base_version, ...proposal } = c;
    return { ...proposal, task_id: c.task_id ?? seed, version: (base_version ?? 0) + 1 };
  }
  if (c.type === 'dependencies') {
    const t = taskOf(d, c);
    return { ...c, ...confined(t), proofs: dependencies(d, t, true) };
  }
  if (c.type === 'progress') return { ...c, sequence: taskOf(d, c).sequence + 1 };
  if (c.type === 'deliver') {
    const t = taskOf(d, c);
    requireState(!t.requester && t.state === 'assigned');
    const work = d.get('work', c.task_id);
    requireState(work.state === 'review_pending' && work.version === t.version, 'REVIEW_REQUIRED');
    return {
      type: 'delivery',
      ...confined(t),
      data: work.data,
      sha256: fingerprint(work.data),
      artifact_ref: seed,
      until: c.until,
      share_with: c.share_with ?? [],
    };
  }
  if (c.type === 'review') {
    const t = taskOf(d, c);
    requireState(t.state === 'delivered', 'NOT_ACTIVE');
    return { ...c, artifact_ref: t.artifact_ref, sha256: t.sha256 };
  }
  return c;
}

// Run inside a rollback-only preview or a committed owner approval. A result draft never sends its content.
export function executePlan(d, c, seed) {
  let event;
  if (c.type === 'agent_result') {
    const t = taskOf(d, c);
    requireState(!t.requester && t.action === 'agent_summary' && t.state === 'assigned', 'FORBIDDEN');
    requireState(!d.get('work', t.task_id, false), 'NEEDS_REVIEW');
    authority(d, t);
    reviewedInputs(d, t);
    d.put('work', t.task_id, {
      ...targetOf(t),
      state: 'review_pending',
      data: { summary: c.summary },
      deadline: t.deadline,
    });
    event = { type: 'progress', ...targetOf(t), stage: 'review_pending', sequence: t.sequence + 1 };
  } else event = resolveEvent(d, c, seed);
  const checked = parse(frame, { v: 1, event }).event;
  transition(d, checked, true, c);
  const deadline =
    checked.type === 'propose'
      ? checked.deadline
      : ['delivery', 'grant', 'team_invite'].includes(checked.type)
        ? checked.until
        : undefined;
  const event_id = d.send(checked, deadline);
  if (checked.type === 'propose') d.put('source', checked.task_id, { event_id, deadline: checked.deadline });
  return { event: checked, event_id };
}

// Re-check in the transaction that starts an attempt. A revoke or newer version beats any unsent disclosure.
export function dispatchable(d, e) {
  if (
    ['deny_scope', 'revoke_scope', 'team_leave', 'cancel', 'cancel_response', 'abandon', 'invalidate'].includes(e.type)
  )
    return true;
  try {
    if (e.type === 'grant') return d.get('scope', e.scope_id).state === 'granted' && e.until > d.now;
    if (e.type === 'scope_request') return d.get('scope', e.scope_id).state === 'requested';
    if (e.type === 'team_invite' || e.type === 'team_response')
      return (!e.join && e.type === 'team_response') || d.get('team', e.team_id).state !== 'left';
    const task = taskOf(d, e);
    authority(d, task, e.type !== 'review');
    if (task.state === 'invalidated') return false;
    if (e.type === 'delivery')
      return task.state === 'delivered' && task.artifact_ref === e.artifact_ref && e.until > d.now;
    if (e.type === 'dependencies') reviewedInputs(d, task);
    return true;
  } catch (err) {
    if (err instanceof PeerError) return false;
    throw err;
  }
}
