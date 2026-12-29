// Collaboration is installed on first explicit opt-in. No change to the P0 owner, messages or read cursors.
import { checkText, day, digest, fail, id, parse, ref } from './common.mjs';

export const installed = (s) => !!s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collab_links'");
export const slot = (s, peer) => installed(s) && s.one('SELECT * FROM collab_links WHERE peer_ref=?', peer);
export const fingerprint = (x) => digest(JSON.stringify(x));
// Only validated, opaque coordinates and enum values go into the read-only progress projection.
export function eventSubject(e) {
  if (!e.task_id) return null;
  return JSON.stringify({
    task_id: e.task_id,
    version: e.version,
    sequence: e.sequence ?? null,
    stage: e.stage ?? e.verdict ?? e.decision ?? e.type,
  });
}

// Local lookups bind the verified relationship, the current subscription and the project record together.
export function ledger(s, peer, expected = undefined) {
  s.enabled();
  const c = s.find('peer_ref', parse(ref, peer));
  const l = slot(s, peer);
  if (
    c.state !== 'active' ||
    !c.confirmed ||
    !l ||
    l.state !== 'active' ||
    !l.channel ||
    (expected && expected !== l.channel)
  )
    fail('REVOKED');
  const channel = l.channel,
    now = s.clock();
  function get(type, key, required = true) {
    const row = s.one('SELECT value FROM collab_records WHERE channel=? AND type=? AND key=?', channel, type, key);
    if (!row && required) fail('NOT_FOUND');
    return row ? JSON.parse(row.value) : null;
  }
  function put(type, key, value) {
    const body = JSON.stringify(value);
    s.run(
      'INSERT INTO collab_records(channel,type,key,value,updated) VALUES(?,?,?,?,?) ON CONFLICT(channel,type,key) DO UPDATE SET value=excluded.value,updated=excluded.updated',
      channel,
      type,
      key,
      body,
      now
    );
    return value;
  }
  // Store the exact immutable event before reporting acceptance. No private projection goes on the wire.
  function send(event, expires = now + s.limits.retention_ms) {
    const body = JSON.stringify({ v: 1, event });
    const event_id = id();
    checkText(body, s.limits);
    if (expires <= now) fail('EXPIRED');
    if (
      !['revoke_scope', 'team_leave', 'invalidate'].includes(event.type) &&
      s.one("SELECT count(*) n FROM collab_events WHERE channel=? AND dir='out' AND state='accepted_local'", channel)
        .n >= s.limits.max_pending
    )
      fail('QUEUE_FULL');
    s.space(Buffer.byteLength(body));
    s.run(
      "INSERT INTO collab_events(channel,dir,event_id,kind,body,state,sent,expires,subject) VALUES(?,'out',?,?,?,'accepted_local',?,?,?)",
      channel,
      event_id,
      event.type,
      body,
      now,
      Math.min(expires, now + s.limits.retention_ms),
      eventSubject(event)
    );
    return event_id;
  }
  return { s, peer, c, l, channel, now, get, put, send };
}

// Complete receipts may age out. Unsettled outbound bodies stay pinned until their actual deadline.
export function cleanCollab(s) {
  if (!installed(s)) return;
  const now = s.clock(),
    before = now - s.limits.history_days * day;
  s.run(
    "UPDATE collab_drafts SET state='expired',command=NULL WHERE state='pending_approval' AND created<=?",
    now - day
  );
  s.run("DELETE FROM collab_drafts WHERE state<>'pending_approval' AND created<?", Math.min(before, now - 4 * day));
  s.run("DELETE FROM collab_records WHERE type IN ('artifact','policy') AND json_extract(value,'$.until')<=?", now);
  s.run(
    "DELETE FROM collab_events WHERE expires<? AND state NOT IN ('accepted_local','relay_accepted','ack_pending')",
    before
  );
  s.run(
    "DELETE FROM collab_records WHERE updated<? AND coalesce(json_extract(value,'$.until'),json_extract(value,'$.deadline'),0)<?",
    before,
    now
  );
}
