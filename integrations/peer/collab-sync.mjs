// Collaboration has an independent durable cursor and receipt lane on the existing authenticated relay.
import { checkText, deviceKey, fail, failure, parse, PeerError } from './common.mjs';
import { boundary, sameLink, transport } from './wire.mjs';
import { retire } from './collab-access.mjs';
import { eventSubject, ledger, slot } from './collab-store.mjs';
import { frame } from './collab-schema.mjs';
import { applyIncoming, dispatchable } from './collab-rules.mjs';

const temporary = new Set(['RATE_LIMIT', 'QUEUE_FULL', 'STORAGE_FULL', 'UNAVAILABLE', 'INTERNAL']);

// A syntactically bad or unauthorized proposal is a rejected record, never a poison pill for later cancellations.
// A transient capacity failure rolls back the cursor too. The sender only learns about durable transport receipt.
function receive(s, peer, channel, packet) {
  s.atomic(() => {
    const d = ledger(s, peer, channel);
    let cursor = d.l.pulled;
    for (const m of packet.items) {
      if (m.channel_id !== channel || !sameLink(d.c, m) || m.kind !== 'collab' || m.sent_at > d.now + 30000)
        fail('INVALID_RESPONSE');
      if (m.relay_cursor <= cursor) {
        const old = s.one(
          "SELECT event_id FROM collab_events WHERE channel=? AND dir='in' AND relay_cursor=?",
          channel,
          m.relay_cursor
        );
        if (old?.event_id !== m.message_id) fail('ENVELOPE_CONFLICT');
        continue;
      }
      let kind = 'unknown',
        error = null,
        subject = null;
      s.space(Buffer.byteLength(m.text));
      s.run('SAVEPOINT inbound');
      try {
        if (m.expires_at <= d.now) fail('EXPIRED');
        checkText(m.text, s.limits);
        let payload;
        try {
          payload = JSON.parse(m.text);
        } catch {
          fail('INVALID_ARGUMENT');
        }
        const { event } = parse(frame, payload);
        kind = event.type;
        applyIncoming(d, event, m.message_id);
        subject = eventSubject(event);
      } catch (e) {
        if (!(e instanceof PeerError) || temporary.has(e.code)) throw e;
        s.run('ROLLBACK TO inbound');
        error = failure(e).error;
      }
      s.run('RELEASE inbound');
      s.run(
        "INSERT INTO collab_events(channel,dir,event_id,kind,state,sent,expires,relay_cursor,received,error,subject) VALUES(?,'in',?,?,'ack_pending',?,?,?,?,?,?)",
        channel,
        m.message_id,
        kind,
        m.sent_at,
        m.expires_at,
        m.relay_cursor,
        d.now,
        error,
        subject
      );
      cursor = m.relay_cursor;
    }
    s.run('UPDATE collab_links SET pulled=? WHERE channel=?', cursor, channel);
  });
}
function proofOf(p, c, channel, op) {
  if (
    !sameLink(c, p) ||
    p.channel_id !== channel ||
    p.message_id !== op.event_id ||
    (op.relay_cursor && op.relay_cursor !== p.relay_cursor)
  )
    fail('INVALID_RESPONSE');
}

// No lease or membership decision is taken from user text. Only the two owner-generated nonces create a channel.
async function exchange(s, c, request, l) {
  const peer = c.peer_ref;
  const response = await request('subscription', {
    ...boundary(c),
    nonce: l.nonce,
    intent: l.state === 'leaving' ? 'leave' : l.state === 'joining' ? 'join' : 'check',
  });
  if (!sameLink(c, response) || response.nonce !== l.nonce) fail('INVALID_RESPONSE');
  const channel = response.channel_id;
  const active = s.atomic(() => {
    s.enabled();
    const current = slot(s, peer);
    if (current.nonce !== l.nonce || current.state !== l.state || s.find('peer_ref', peer).state !== 'active')
      return false;
    if (response.state === 'closed') {
      retire(s, peer);
      return false;
    }
    if (!channel || (current.channel && current.channel !== channel) || current.state === 'leaving')
      fail('INVALID_RESPONSE');
    s.run('UPDATE collab_links SET state=?,channel=? WHERE peer_ref=?', response.state, channel, peer);
    return response.state === 'active';
  });
  if (!active) return;
  const live = () => ledger(s, peer, channel);
  const route = { ...boundary(c), channel_id: channel };
  const packet = await request('pull', { ...route, after: live().l.pulled, limit: 16 });
  if (!sameLink(c, packet) || packet.channel_id !== channel) fail('INVALID_RESPONSE');
  if (packet.items.length) receive(s, peer, channel, packet);
  for (const m of s.rows(
    "SELECT * FROM collab_events WHERE channel=? AND dir='in' AND state='ack_pending' ORDER BY n LIMIT 32",
    channel
  )) {
    live();
    try {
      const p = await request('ack', { ...route, message_id: m.event_id, relay_cursor: m.relay_cursor });
      proofOf(p, c, channel, m);
      if (p.state !== 'received') fail('INVALID_RESPONSE');
      s.run("UPDATE collab_events SET state='received' WHERE n=? AND state='ack_pending'", m.n);
    } catch (e) {
      if (failure(e).error !== 'EXPIRED') throw e;
      s.run("UPDATE collab_events SET state='needs_review' WHERE n=? AND state='ack_pending'", m.n);
    }
  }
  // Drain control events before polling old receipts. Never send an unreviewed result, expired grant or stale version.
  const todo = s.rows(
    "SELECT * FROM collab_events WHERE channel=? AND dir='out' AND state IN ('accepted_local','relay_accepted') ORDER BY state='accepted_local' DESC,CASE WHEN state='relay_accepted' THEN attempts ELSE 0 END,n LIMIT 32",
    channel
  );
  for (const m of todo) {
    const submit = s.atomic(() => {
      const d = live();
      // A second synchronizer may be committing an earlier send. A receipt poll can pass it, a new send cannot.
      if (
        m.state === 'accepted_local' &&
        s.one(
          "SELECT 1 FROM collab_events WHERE channel=? AND dir='out' AND state='accepted_local' AND n<? LIMIT 1",
          channel,
          m.n
        )
      )
        return null;
      const valid = m.state === 'accepted_local' && m.expires > d.now && dispatchable(d, JSON.parse(m.body).event);
      if (!valid && !m.attempts) {
        s.run(
          'UPDATE collab_events SET state=?,body=NULL WHERE n=? AND attempts=0',
          m.expires <= d.now ? 'expired' : 'revoked',
          m.n
        );
        return null;
      }
      if (
        !s.run(
          'UPDATE collab_events SET attempts=attempts+1 WHERE n=? AND state=? AND attempts=?',
          m.n,
          m.state,
          m.attempts
        ).changes
      )
        return null;
      return valid;
    });
    if (submit === null) continue;
    const requestId = { ...route, message_id: m.event_id };
    try {
      const p = submit
        ? await request('submit', {
            ...requestId,
            kind: 'collab',
            reply_to: null,
            text: m.body,
            sent_at: m.sent,
            expires_at: m.expires,
          })
        : await request('status', requestId);
      proofOf(p, c, channel, m);
      s.run(
        "UPDATE collab_events SET state=?,relay_cursor=?,received=?,body=NULL WHERE n=? AND state IN ('accepted_local','relay_accepted')",
        p.state,
        p.relay_cursor,
        p.received_at,
        m.n
      );
    } catch (e) {
      const code = failure(e).error;
      if (temporary.has(code) || ['CREDENTIAL_INVALID', 'REVOKED', 'DISABLED'].includes(code)) throw e;
      s.run(
        'UPDATE collab_events SET state=?,error=?,body=NULL WHERE n=? AND attempts=? AND state=?',
        code === 'EXPIRED' ? 'expired' : !submit || code === 'INVALID_RESPONSE' ? 'needs_review' : 'rejected',
        code,
        m.n,
        m.attempts + 1,
        m.state
      );
    }
  }
  // A full page can hide a later revocation. Record freshness only after seeing the end of the queue.
  s.run(
    "UPDATE collab_links SET checked=? WHERE channel=? AND state='active'",
    packet.items.length < 16 ? s.clock() : 0,
    channel
  );
}

// A fresh read-only check blocks local execution and artifact download while offline or behind a revocation.
export async function verifyCurrent(s, peer, request = transport(s.profile, deviceKey(s.root, s.profile))) {
  const d = ledger(s, peer);
  const reply = await request('subscription', { ...boundary(d.c), intent: 'check', nonce: d.l.nonce });
  if (!sameLink(reply, d.c) || reply.nonce !== d.l.nonce || reply.state !== 'active' || reply.channel_id !== d.channel)
    fail('REVOKED');
  const current = ledger(s, peer, d.channel);
  if (current.l.pulled < reply.pending_through) fail('NEEDS_REVIEW');
}

export async function syncCollab(s, c, request, retryAt) {
  const l = slot(s, c.peer_ref);
  if (!l || l.state === 'closed' || l.retry_at > s.clock()) return;
  try {
    await exchange(s, c, request, l);
    if (l.error) s.run('UPDATE collab_links SET retry_at=0,error=NULL,failures=0 WHERE nonce=?', l.nonce);
  } catch (e) {
    const err = failure(e);
    if (err.error === 'CREDENTIAL_INVALID' || err.error === 'DISABLED') throw e;
    s.run(
      'UPDATE collab_links SET checked=0,failures=failures+1,error=?,retry_at=? WHERE nonce=? AND state=?',
      err.error,
      retryAt(s, l.failures + 1, err),
      l.nonce,
      l.state
    );
  }
}
