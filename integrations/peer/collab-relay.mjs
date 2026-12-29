// The trusted relay only enforces bounded data shapes, active membership and withdrawal of queued disclosures.
// It cannot grant project access, select local projects, resolve tasks, approve work or invoke an executor.
import { fail, parse } from './common.mjs';
import { frame } from './collab-schema.mjs';

export function prepareChannel(run) {
  run(
    'CREATE TABLE IF NOT EXISTS collab_fences(channel TEXT,dimension TEXT,target TEXT,PRIMARY KEY(channel,dimension,target))'
  );
}
function conditions(e) {
  const keys = [];
  if (e.scope_id) keys.push(['scope_id', e.scope_id]);
  if (e.team_id) keys.push(['team_id', e.team_id]);
  if (e.task_id) keys.push(['revision', e.task_id + '.' + e.version]);
  return keys;
}

// The caller holds the relay write lock. Retire bodies before another connection can pull them.
// A fence also covers a late retry from the sender that was already in flight during withdrawal.
export function guardChannel({ one, run }, channel, raw, now) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    fail('INVALID_ARGUMENT');
  }
  if (value?.v !== 1) fail('INVALID_VERSION');
  const { event: e } = parse(frame, value);
  if (['delivery', 'dependencies', 'propose'].includes(e.type)) {
    for (const [dimension, target] of conditions(e)) {
      if (one('SELECT 1 FROM collab_fences WHERE channel=? AND dimension=? AND target=?', channel, dimension, target))
        fail('SCOPE_DENIED');
    }
    if (e.type === 'delivery' && e.until <= now) fail('EXPIRED');
    if (e.type === 'dependencies' && e.proofs.some((p) => p.until <= now)) fail('EXPIRED');
    if (e.type === 'propose' && e.deadline <= now) fail('EXPIRED');
  }
  const close =
    e.type === 'revoke_scope'
      ? ['scope_id', e.scope_id]
      : e.type === 'team_leave'
        ? ['team_id', e.team_id]
        : e.type === 'invalidate' || e.type === 'abandon' || (e.type === 'cancel_response' && e.agree)
          ? ['revision', e.task_id + '.' + e.version]
          : null;
  if (!close) return;
  const [dimension, target] = close;
  run('INSERT OR IGNORE INTO collab_fences VALUES(?,?,?)', channel, dimension, target);
  const selector =
    dimension === 'revision'
      ? "json_extract(body,'$.event.task_id')||'.'||json_extract(body,'$.event.version')"
      : dimension === 'scope_id'
        ? "json_extract(body,'$.event.scope_id')"
        : "json_extract(body,'$.event.team_id')";
  run(
    "UPDATE messages SET body=NULL,expires=min(expires,?) WHERE channel=? AND body IS NOT NULL AND json_extract(body,'$.event.type') IN ('delivery','dependencies') AND " +
      selector +
      '=?',
    now,
    channel,
    target
  );
}
