// Outbound-only worker. Nothing in an envelope can select a local session, callback or executor.
import { setTimeout as delay } from 'node:timers/promises';
import { checkText, deviceKey, fail, failure, parse, pendingRevocation, ref } from './common.mjs';
import { boundary, response, sameLink, transport } from './wire.mjs';
import { syncCollab } from './collab-sync.mjs';

const retryable = new Set(['UNAVAILABLE', 'INTERNAL', 'RATE_LIMIT', 'QUEUE_FULL', 'STORAGE_FULL']);
const uncertain = new Set(['UNAVAILABLE', 'INTERNAL', 'INVALID_RESPONSE', 'NOT_FOUND']);
const pending = ['accepted_local', 'relay_accepted'];
const retryAt = (store, count, e) =>
  store.clock() +
  Math.max(
    e.retry_after_ms ?? 0,
    Math.round(
      Math.min(store.limits.retry_max_ms, store.limits.poll_ms * 2 ** Math.min(count, 12)) * (0.5 + Math.random() * 0.5)
    )
  );

export function connection(store) {
  return transport(store.profile, deviceKey(store.root, store.profile));
}

// CLI is the only caller of pairing commands. The check code stays out of ordinary MCP results.
export function pairing(store, request = (action, args) => connection(store)(action, args)) {
  async function review(invite_ref) {
    store.enabled();
    store.find('invite_ref', parse(ref, invite_ref));
    const info = await request('inspect', { invite_ref });
    if (info.invite_ref !== invite_ref) fail('INVALID_RESPONSE');
    const c = store.remember(info);
    return {
      invite_ref,
      state: c.state,
      peer_ref: c.peer_ref,
      device_fingerprint: c.other_device?.slice(0, 16) ?? null,
      check_code: info.check_code,
      expires_at: info.expires_at,
      my_confirmation: info.my_confirmation,
      scope: 'peer_text_only',
    };
  }
  async function confirm(invite_ref, name, check_code) {
    const reviewInfo = await review(invite_ref);
    if (!check_code || reviewInfo.check_code !== check_code) fail('CHECK_FAILED');
    const c = store.find('invite_ref', invite_ref);
    const saved = store.remember({ ...c, my_confirmation: !!c.confirmed, expires_at: c.expires }, { name });
    store.enabled();
    const final = await request('confirm', { invite_ref, check_code });
    if (!sameLink(saved, final) || final.invite_ref !== invite_ref || !final.my_confirmation) fail('INVALID_RESPONSE');
    const row = store.remember(final);
    return { peer_ref: row.peer_ref, conversation_id: row.conversation_id, state: row.state, alias: row.alias };
  }
  return {
    review,
    confirm,
    async invite() {
      store.enabled();
      const { ticket, link } = await request('invite');
      store.remember(link, { create: true });
      return { invite_ref: link.invite_ref, ticket, expires_at: link.expires_at };
    },
    async redeem(ticket) {
      store.enabled();
      const link = await request('redeem', { ticket });
      store.remember(link, { create: true });
      return review(link.invite_ref);
    },
    async cancel(invite_ref) {
      store.enabled();
      store.find('invite_ref', parse(ref, invite_ref));
      const result = await request('cancel', { invite_ref });
      if (result.invite_ref !== invite_ref) fail('INVALID_RESPONSE');
      return { state: store.remember(result).state };
    },
    async revoke(peer_ref) {
      const c = store.revoke(peer_ref);
      if (c.state === 'revoked') return { state: c.state };
      try {
        const result = await request('revoke', boundary(c));
        if (!sameLink(c, result) || !['revoked', 'cancelled', 'expired'].includes(result.state))
          fail('INVALID_RESPONSE');
        return { state: store.remember(result).state };
      } catch (e) {
        return {
          state: 'revocation_pending',
          local_disabled: true,
          notice: pendingRevocation,
          error: failure(e).error,
        };
      }
    },
  };
}

// A committed cursor always names a durable message with a durable ACK obligation.
// Retransmission can rearm an ACK but cannot insert another visible copy or advance read state.
export function receive(store, c, packet) {
  const data = response('pull', packet);
  if (data.channel_id || !sameLink(c, data)) fail('INVALID_RESPONSE');
  store.atomic(() => {
    store.enabled();
    const current = store.find('peer_ref', c.peer_ref);
    if (current.state !== 'active' || !current.confirmed || !sameLink(c, current)) fail('REVOKED');
    let cursor = current.pulled;
    for (const m of data.items.sort((a, b) => a.relay_cursor - b.relay_cursor)) {
      if (m.channel_id || !sameLink(c, m) || m.expires_at <= store.clock() || m.sent_at > store.clock() + 30000)
        fail('INVALID_RESPONSE');
      checkText(m.text, store.limits);
      const prior = store.one(
        "SELECT * FROM messages WHERE peer_ref=? AND message_id=? AND direction='incoming'",
        c.peer_ref,
        m.message_id
      );
      if (prior) {
        if (
          prior.relay_cursor !== m.relay_cursor ||
          prior.body !== m.text ||
          prior.reply_to !== m.reply_to ||
          prior.sent_at !== m.sent_at ||
          prior.expires !== m.expires_at
        )
          fail('ENVELOPE_CONFLICT');
        store.run('UPDATE messages SET ack_pending=1 WHERE cursor=?', prior.cursor);
        continue;
      }
      if (m.relay_cursor <= cursor) fail('ENVELOPE_CONFLICT');
      if (
        store.one('SELECT count(*) n FROM messages WHERE peer_ref=? AND ack_pending=1', c.peer_ref).n >=
        store.limits.max_pending
      )
        fail('QUEUE_FULL');
      store.space(Buffer.byteLength(m.text));
      store.run(
        'INSERT INTO messages(peer_ref,message_id,direction,reply_to,body,sent_at,relay_cursor,ack_pending,expires) ' +
          "VALUES(?,?,'incoming',?,?,?,?,1,?)",
        c.peer_ref,
        m.message_id,
        m.reply_to,
        m.text,
        m.sent_at,
        m.relay_cursor,
        m.expires_at
      );
      cursor = m.relay_cursor;
    }
    if (cursor !== current.pulled) store.run('UPDATE contacts SET pulled=? WHERE peer_ref=?', cursor, c.peer_ref);
  });
}

// Bind a receipt to its original direction and generation. Terminal evidence cannot be downgraded.
export function settle(store, c, op, raw) {
  const proof = response('status', raw);
  if (proof.channel_id || !sameLink(c, proof) || proof.message_id !== op.message_id) fail('INVALID_RESPONSE');
  store.atomic(() => {
    store.enabled();
    const live = store.find('peer_ref', c.peer_ref);
    const current = store.one(
      'SELECT * FROM operations WHERE operation_ref=? AND peer_ref=? AND message_id=?',
      op.operation_ref,
      c.peer_ref,
      proof.message_id
    );
    if (!current || !sameLink(c, live) || live.state !== 'active' || !pending.includes(current.state)) return;
    store.run(
      'UPDATE operations SET state=?,received_at=?,error=?,next_at=? WHERE operation_ref=?',
      proof.state,
      proof.received_at,
      proof.state === 'expired' ? 'EXPIRED' : proof.state === 'needs_review' ? 'NEEDS_REVIEW' : null,
      store.clock() + store.limits.poll_ms,
      op.operation_ref
    );
  });
}

export function synchronizer(store, request = connection(store)) {
  let busy = false;
  const { rows, run, clock, limits } = store;
  function current(c) {
    store.enabled();
    const now = store.find('peer_ref', c.peer_ref);
    if (now.state !== 'active' || !sameLink(c, now)) fail('REVOKED');
    return now;
  }
  async function send(c, op) {
    current(c);
    const expired = op.deadline <= clock();
    if (expired && !op.attempts) {
      run(
        "UPDATE operations SET state='expired',error='EXPIRED' WHERE operation_ref=? AND state='accepted_local' AND attempts=0",
        op.operation_ref
      );
      return;
    }
    const submit = !expired && op.state === 'accepted_local';
    // Persist the attempt before leaving the process. A crash can replay only the immutable message ID.
    if (
      !run(
        'UPDATE operations SET attempts=attempts+1 WHERE operation_ref=? AND state=? AND attempts=? AND ' +
          "EXISTS(SELECT 1 FROM contacts WHERE peer_ref=? AND state='active')",
        op.operation_ref,
        op.state,
        op.attempts,
        c.peer_ref
      ).changes
    )
      return;
    const stamp = { ...boundary(c), message_id: op.message_id };
    try {
      const proof = submit
        ? await request('submit', {
            ...stamp,
            kind: op.reply_to ? 'reply' : 'text',
            reply_to: op.reply_to,
            text: op.text,
            sent_at: op.sent_at,
            expires_at: op.deadline,
          })
        : await request('status', stamp);
      settle(store, c, op, proof);
    } catch (err) {
      const e = failure(err);
      if (e.error === 'CREDENTIAL_INVALID' || e.error === 'REVOKED' || e.error === 'DISABLED') throw err;
      const retry = retryable.has(e.error) && !expired;
      const stage = retry
        ? op.state
        : e.error === 'EXPIRED'
          ? 'expired'
          : uncertain.has(e.error) || op.state === 'relay_accepted'
            ? 'needs_review'
            : 'rejected';
      run(
        'UPDATE operations SET state=?,error=?,next_at=? WHERE operation_ref=? AND attempts=? AND state=?',
        stage,
        e.error,
        retry ? retryAt(store, op.attempts + 1, e) : 0,
        op.operation_ref,
        op.attempts + 1,
        op.state
      );
      if (e.error === 'UNAVAILABLE' || e.error === 'INTERNAL') throw err;
    }
  }
  // Drain committed ACKs first, including receipts that were lost after a crash.
  async function acknowledge(c) {
    for (const m of rows(
      'SELECT * FROM messages WHERE peer_ref=? AND ack_pending=1 ORDER BY cursor LIMIT 16',
      c.peer_ref
    )) {
      current(c);
      try {
        const receipt = await request('ack', {
          ...boundary(c),
          message_id: m.message_id,
          relay_cursor: m.relay_cursor,
        });
        if (
          receipt.channel_id ||
          !sameLink(c, receipt) ||
          receipt.state !== 'received' ||
          receipt.message_id !== m.message_id ||
          receipt.relay_cursor !== m.relay_cursor
        )
          fail('INVALID_RESPONSE');
        run('UPDATE messages SET ack_pending=0,ack_error=NULL WHERE cursor=?', m.cursor);
      } catch (err) {
        const e = failure(err);
        if (retryable.has(e.error) || ['REVOKED', 'DISABLED', 'CREDENTIAL_INVALID'].includes(e.error)) throw err;
        run('UPDATE messages SET ack_pending=0,ack_error=? WHERE cursor=?', e.error, m.cursor);
      }
    }
  }
  // Refresh authority before sending or fetching any content. Only the owner can add a new contact.
  async function contact(c) {
    store.enabled();
    const info = await request(
      c.state === 'revocation_pending' ? 'revoke' : 'inspect',
      c.state === 'revocation_pending' ? boundary(c) : { invite_ref: c.invite_ref }
    );
    if (!sameLink(c, info) || info.invite_ref !== c.invite_ref) fail('INVALID_RESPONSE');
    const row = store.remember(info);
    if (row.state !== 'active') return;
    await acknowledge(c);
    const live = current(c);
    const packet = await request('pull', {
      ...boundary(live),
      after: live.pulled,
      limit: Math.min(16, limits.max_pending),
    });
    if (packet.items.length) {
      receive(store, live, packet);
      await acknowledge(c);
    }
    for (const op of rows(
      'SELECT o.*,m.body text FROM operations o JOIN messages m ON m.message_id=o.message_id AND m.peer_ref=o.peer_ref ' +
        "AND m.direction='outgoing' WHERE o.peer_ref=? AND o.state IN ('accepted_local','relay_accepted') AND o.next_at<=? " +
        'ORDER BY o.next_at,o.rowid LIMIT 32',
      c.peer_ref,
      clock()
    ))
      await send(c, op);
    // An optional subscription has independent cursors and retries. It cannot disable text delivery.
    await syncCollab(store, live, request, retryAt);
  }
  async function tick() {
    if (busy) return;
    const owner = store.owner();
    if (!owner.enabled || owner.retry_at > clock() || owner.error === 'CREDENTIAL_INVALID') return;
    busy = true;
    try {
      const work = rows(
        "SELECT * FROM contacts WHERE retry_at<=? AND (state IN ('revocation_pending','active') OR (state='pending' AND alias IS NOT NULL)) " +
          "ORDER BY state='revocation_pending' DESC,n",
        clock()
      );
      for (const c of work) {
        try {
          await contact(c);
          if (c.sync_error)
            run('UPDATE contacts SET failures=0,sync_error=NULL,retry_at=0 WHERE peer_ref=?', c.peer_ref);
        } catch (err) {
          const e = failure(err);
          if (['UNAVAILABLE', 'CREDENTIAL_INVALID', 'DISABLED'].includes(e.error)) throw err;
          if (e.error === 'REVOKED') {
            // A concurrent local withdrawal must stay pending until the relay confirms it.
            run("UPDATE contacts SET retry_at=0 WHERE peer_ref=? AND state='active'", c.peer_ref);
            continue;
          }
          // A damaged or over-quota conversation must not starve all other contacts.
          const next = retryable.has(e.error) ? retryAt(store, c.failures + 1, e) : null;
          run(
            'UPDATE contacts SET failures=failures+1,sync_error=?,retry_at=? WHERE peer_ref=? AND state=?',
            e.error,
            next,
            c.peer_ref,
            c.state
          );
        }
      }
      if (owner.error) run("UPDATE owner SET failures=0,error=NULL,retry_at=0 WHERE error<>'CREDENTIAL_INVALID'");
    } catch (err) {
      const e = failure(err);
      if (e.error !== 'DISABLED')
        run(
          'UPDATE owner SET failures=failures+1,error=?,retry_at=?',
          e.error,
          e.error === 'CREDENTIAL_INVALID' ? 0 : retryAt(store, owner.failures + 1, e)
        );
    } finally {
      busy = false;
    }
  }
  async function serve(signal) {
    let nextClean = 0;
    while (!signal.aborted) {
      if (clock() >= nextClean && store.owner().enabled) {
        store.clean();
        nextClean = clock() + 3600000;
      }
      await tick();
      await delay(limits.poll_ms, undefined, { signal }).catch((e) => {
        if (e.name !== 'AbortError') throw e;
      });
    }
  }
  return { tick, serve };
}
