// Local peer Bridge. Only this owner's drafts, messages and acknowledgments share a database.
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import {
  alias,
  checkText,
  database,
  day,
  digest,
  fail,
  id,
  parse,
  pendingRevocation,
  profileAt,
  ref,
  verifiedDevice,
} from './common.mjs';
import { sameLink } from './wire.mjs';
import { cleanCollab } from './collab-store.mjs';
import { retire } from './collab-access.mjs';

const schema = `CREATE TABLE owner(device TEXT PRIMARY KEY,enabled INTEGER,failures INTEGER DEFAULT 0,retry_at INTEGER DEFAULT 0,error TEXT);
CREATE TABLE contacts(n INTEGER PRIMARY KEY AUTOINCREMENT,peer_ref TEXT UNIQUE,invite_ref TEXT UNIQUE,
 relation_id TEXT UNIQUE,generation INTEGER,conversation_id TEXT UNIQUE,role TEXT,state TEXT,expires INTEGER,
 other_device TEXT,confirmed INTEGER DEFAULT 0,alias TEXT,read_at INTEGER DEFAULT 0,pulled INTEGER DEFAULT 0,
 failures INTEGER DEFAULT 0,retry_at INTEGER DEFAULT 0,sync_error TEXT);
CREATE TABLE operations(request_id TEXT PRIMARY KEY,operation_ref TEXT UNIQUE,message_id TEXT UNIQUE,
 peer_ref TEXT REFERENCES contacts(peer_ref),action TEXT,signature TEXT,reply_to TEXT,body TEXT,state TEXT,
 created INTEGER,sent_at INTEGER,deadline INTEGER,received_at INTEGER,through_cursor INTEGER,
 attempts INTEGER DEFAULT 0,next_at INTEGER DEFAULT 0,error TEXT);
CREATE INDEX pending ON operations(state,next_at);
CREATE INDEX rate ON operations(peer_ref,sent_at);
CREATE TABLE previews(request_hash TEXT PRIMARY KEY,expires INTEGER);
CREATE INDEX preview_expiry ON previews(expires);
CREATE TABLE messages(cursor INTEGER PRIMARY KEY AUTOINCREMENT,peer_ref TEXT REFERENCES contacts(peer_ref),
 message_id TEXT,direction TEXT,reply_to TEXT,body TEXT NOT NULL,sent_at INTEGER,relay_cursor INTEGER,
 ack_pending INTEGER DEFAULT 0,ack_error TEXT,expires INTEGER,UNIQUE(peer_ref,direction,message_id),UNIQUE(peer_ref,relay_cursor));
CREATE INDEX by_contact ON messages(peer_ref,cursor);
CREATE INDEX by_quote ON messages(peer_ref,reply_to);`;
const terminal = new Set(['revoked', 'cancelled', 'expired']);
const target = (c) => ({
  peer_ref: c.peer_ref,
  conversation_id: c.conversation_id,
  alias: c.alias,
  identity_label: verifiedDevice,
  verified_device: c.other_device.slice(0, 16),
});
const source = (d) => (d === 'incoming' ? 'external_untrusted' : 'local');
const hash = (values) => digest(JSON.stringify(values));
const actions = ['list', 'inbox', 'send', 'reply', 'status', 'mark_read'];
const next = {
  pending_approval: 'review_in_owner_cli',
  accepted_local: 'wait_for_relay',
  relay_accepted: 'wait_for_receipt',
  received: 'confirmed_on_device',
  read_local: 'local_only',
  rejected: 'stopped',
  expired: 'stopped',
  needs_review: 'check_original_receipt',
};

// No implicit home, project, native thread, worker or Manager. A stopped Bridge still accepts local drafts.
export function openLocal(root, { initialize = false, clock = Date.now } = {}) {
  const profile = profileAt(root),
    limits = profile.limits;
  const sql = database(root, 'peer.sqlite', limits, schema, initialize, 2);
  const { one, run, rows, atomic, space } = sql;
  if (initialize) run('INSERT INTO owner(device,enabled) VALUES(?,0)', profile.device_ref);
  // A copied profile cannot silently select a different local ledger.
  function owner() {
    const row = one('SELECT * FROM owner');
    if (!row || row.device !== profile.device_ref) fail('FORBIDDEN');
    return row;
  }
  function enabled() {
    if (!owner().enabled || existsSync(join(root, 'STOP'))) fail('DISABLED');
  }
  // Re-enabling retries blocked transports without changing a contact's grant or generation.
  function setEnabled(flag) {
    return atomic(() => {
      owner();
      run('UPDATE owner SET enabled=?,error=NULL,retry_at=0,failures=0', +flag);
      if (flag) run('UPDATE contacts SET sync_error=NULL,failures=0,retry_at=0 WHERE sync_error IS NOT NULL');
      return { enabled: !!flag };
    });
  }
  function find(column, key) {
    const r = one('SELECT * FROM contacts WHERE ' + column + '=?', key);
    if (!r) fail('NOT_FOUND');
    return r;
  }
  function active(row) {
    if (!row.confirmed || !row.alias || !row.other_device || row.state !== 'active')
      fail(['revoked', 'revocation_pending'].includes(row.state) ? 'REVOKED' : 'NOT_ACTIVE');
    return row;
  }
  // A known invalid device must be explicitly re-enabled by its owner. Local history remains readable.
  function writable(c) {
    active(c);
    if (owner().error === 'CREDENTIAL_INVALID') fail('CREDENTIAL_INVALID');
    if (c.retry_at === null) fail(c.sync_error ?? 'NEEDS_REVIEW');
  }
  // Revocation wins over a late pull. A submitted but unconfirmed item cannot be claimed undelivered.
  function invalidate(c, state) {
    retire({ ...sql, clock, limits, enabled, find }, c.peer_ref);
    run('UPDATE contacts SET state=?,sync_error=NULL,retry_at=0,failures=0 WHERE peer_ref=?', state, c.peer_ref);
    run(
      "UPDATE operations SET state=CASE WHEN attempts=0 AND state<>'relay_accepted' THEN 'rejected' ELSE 'needs_review' END," +
        "error='REVOKED',next_at=0,body=NULL WHERE peer_ref=? AND state IN ('pending_approval','accepted_local','relay_accepted')",
      c.peer_ref
    );
    run("UPDATE messages SET ack_pending=0 WHERE peer_ref=? AND direction='incoming'", c.peer_ref);
  }
  // Only the trusted pairing CLI may add a new relationship or assign a local alias.
  function remember(view, { create = false, name = undefined } = {}) {
    return atomic(() => {
      enabled();
      let old = one('SELECT * FROM contacts WHERE invite_ref=?', view.invite_ref);
      if (!old) {
        if (!create || view.my_confirmation || !['invited', 'pending'].includes(view.state)) fail('FORBIDDEN');
        space();
        run(
          'INSERT INTO contacts(peer_ref,invite_ref,relation_id,generation,conversation_id,role,state,expires,other_device) VALUES(?,?,?,?,?,?,?,?,?)',
          id(),
          view.invite_ref,
          view.relation_id,
          view.generation,
          view.conversation_id,
          view.role,
          view.state,
          view.expires_at,
          view.other_device
        );
        old = find('invite_ref', view.invite_ref);
      }
      if (
        !sameLink(view, old) ||
        view.role !== old.role ||
        (old.other_device && old.other_device !== view.other_device)
      )
        fail('INVALID_RESPONSE');
      if (terminal.has(String(old.state)) || (old.state === 'revocation_pending' && !terminal.has(view.state)))
        return old;
      if (terminal.has(view.state)) invalidate(old, view.state);
      else {
        // An older in-flight pending snapshot cannot downgrade an activated or confirmed contact.
        if (
          (old.state === 'active' && view.state !== 'active') ||
          (old.confirmed && !view.my_confirmation) ||
          (old.state === 'pending' && view.state === 'invited')
        )
          return old;
        if (name !== undefined && (old.confirmed || old.state !== 'pending')) fail('NOT_ACTIVE');
        const localName = name === undefined ? old.alias : parse(alias, name);
        if (view.state === 'active' && (!view.my_confirmation || !localName || !view.other_device))
          fail('INVALID_RESPONSE');
        if (
          old.state === view.state &&
          old.confirmed === +view.my_confirmation &&
          old.alias === localName &&
          old.other_device === view.other_device
        )
          return old;
        run(
          'UPDATE contacts SET state=?,confirmed=?,alias=?,other_device=? WHERE peer_ref=?',
          view.state,
          +view.my_confirmation,
          localName,
          view.other_device,
          old.peer_ref
        );
      }
      return find('peer_ref', old.peer_ref);
    });
  }
  function revoke(peer) {
    return atomic(() => {
      enabled();
      const c = find('peer_ref', parse(ref, peer));
      if (c.state === 'active' || (c.state === 'pending' && c.confirmed)) invalidate(c, 'revocation_pending');
      else if (c.state !== 'revocation_pending' && c.state !== 'revoked') fail('NOT_ACTIVE');
      return find('peer_ref', peer);
    });
  }
  // Never resolve a non-unique alias to the first matching device.
  function contacts(p) {
    const limit = p.limit ?? 30;
    const deviceError = owner().error;
    const list = rows(
      "SELECT c.*,(SELECT count(*) FROM messages m WHERE m.peer_ref=c.peer_ref AND direction='incoming' AND m.cursor>c.read_at) unread " +
        'FROM contacts c WHERE c.confirmed=1 AND c.alias IS NOT NULL AND c.n>? AND (? IS NULL OR alias=?) ORDER BY c.n LIMIT ?',
      p.cursor ?? 0,
      p.alias ?? null,
      p.alias ?? null,
      limit + 1
    );
    return {
      next_cursor: list.length > limit ? list[limit - 1].n : null,
      items: list.slice(0, limit).map((c) => ({
        ...target(c),
        state: c.state,
        ...(c.state === 'revocation_pending' ? { notice: pendingRevocation } : {}),
        unread: c.unread,
        sync_error: c.sync_error ?? deviceError,
        actions:
          c.state === 'active'
            ? c.retry_at === null || deviceError === 'CREDENTIAL_INVALID'
              ? ['read', 'revoke']
              : ['read', 'draft', 'revoke']
            : c.state === 'pending'
              ? ['revoke']
              : ['read'],
        notification: 'disabled',
      })),
    };
  }
  // Resolve on read, so late arrival can fill a quote without rewriting the reply.
  function original(c, reply, direction) {
    if (!reply) return null;
    const m = one(
      'SELECT * FROM messages WHERE peer_ref=? AND message_id=? AND direction=?',
      c.peer_ref,
      reply,
      direction
    );
    return m ? { message_id: m.message_id, text: m.body, source: source(m.direction) } : null;
  }
  // The local arrival cursor is monotone across all contacts. Relay sequence numbers never double as read positions.
  function inbox(p) {
    const limit = p.limit ?? 30;
    if (p.peer_ref && p.conversation_id && find('peer_ref', p.peer_ref).conversation_id !== p.conversation_id)
      fail('INVALID_REFERENCE');
    const filters = ['m.cursor>?', 'c.confirmed=1'],
      bind = [p.cursor ?? 0];
    if (p.peer_ref) {
      filters.push('c.peer_ref=?');
      bind.push(p.peer_ref);
    }
    if (p.conversation_id) {
      filters.push('c.conversation_id=?');
      bind.push(p.conversation_id);
    }
    if (!p.conversation_id || p.unread_only) filters.push("m.direction='incoming'");
    if (p.unread_only) filters.push('m.cursor>c.read_at');
    const list = rows(
      'SELECT m.*,c.conversation_id,c.alias,c.other_device,c.read_at FROM messages m JOIN contacts c USING(peer_ref) WHERE ' +
        filters.join(' AND ') +
        ' ORDER BY m.cursor LIMIT ?',
      ...bind,
      limit + 1
    );
    const items = list.slice(0, limit).map((m) => {
      const quote = original(m, m.reply_to, m.direction === 'incoming' ? 'outgoing' : 'incoming');
      return {
        ...target(m),
        cursor: m.cursor,
        message_id: m.message_id,
        direction: m.direction,
        source: source(m.direction),
        sent_at: m.sent_at,
        text: m.body,
        reply_to: m.reply_to,
        quote,
        reference_pending: !!m.reply_to && !quote,
        unread: m.direction === 'incoming' && m.cursor > m.read_at,
      };
    });
    return { items, next_cursor: list.length > limit ? list[limit - 1].cursor : null, notification: 'disabled' };
  }
  function operation(p) {
    const op = p.operation_ref
      ? one('SELECT * FROM operations WHERE operation_ref=?', p.operation_ref)
      : one('SELECT * FROM operations WHERE request_id=?', p.request_id);
    if (!op) fail('NOT_FOUND');
    return op;
  }
  function receipt(op) {
    const c = find('peer_ref', op.peer_ref);
    // Keep a single status reply below the Mobile envelope budget. The full thread is paginated in inbox.
    const reply_ids = op.message_id
      ? rows(
          "SELECT message_id FROM messages WHERE peer_ref=? AND direction='incoming' AND reply_to=? ORDER BY cursor LIMIT 65",
          op.peer_ref,
          op.message_id
        ).map((x) => x.message_id)
      : [];
    const unsentExpiry = op.state === 'accepted_local' && !op.attempts && op.deadline <= clock();
    const state = unsentExpiry ? 'expired' : op.state;
    const pending = ['accepted_local', 'relay_accepted'].includes(state);
    const local = owner();
    const error = unsentExpiry ? 'EXPIRED' : pending ? (local.error ?? c.sync_error ?? op.error) : op.error;
    const retryable = pending && error !== 'CREDENTIAL_INVALID' && c.retry_at !== null;
    return {
      ...target(c),
      state,
      operation_ref: op.operation_ref,
      message_id: op.message_id,
      received_at: op.received_at,
      reply_to: op.reply_to,
      reply_ids: reply_ids.slice(0, 64),
      more_replies: reply_ids.length > 64,
      error,
      through_cursor: op.through_cursor,
      retryable,
      next: pending && !retryable ? 'owner_review_required' : next[state],
      next_attempt_at: retryable ? Math.max(Number(c.retry_at), Number(local.retry_at), op.next_at) || null : null,
    };
  }
  // Converting a draft into an accepted operation consumes the same backlog slot.
  function checkRate(c, now, credit = 0) {
    const count = one(
      "SELECT count(*) n FROM operations WHERE peer_ref=? AND state IN ('accepted_local','pending_approval')",
      c.peer_ref
    ).n;
    if (Number(count) - credit >= limits.max_pending) fail('QUEUE_FULL');
    const rate = one(
      'SELECT count(*) n,min(sent_at) first FROM operations WHERE peer_ref=? AND sent_at>?',
      c.peer_ref,
      now - 60000
    );
    if (rate.n >= limits.per_minute) fail('RATE_LIMIT', Number(rate.first) + 60000 - now);
  }
  function preview(c, text, reply) {
    return { ...target(c), text, reply_to: reply, quote: original(c, reply, 'incoming') };
  }
  // Bind the key to the immutable peer or conversation reference and exact text before approval.
  function compose(action, p) {
    checkText(p.text, limits);
    const reply = p.reply_to ?? null;
    const signature = hash([action, p.peer_ref ?? p.conversation_id, reply, p.text]);
    const old = one('SELECT * FROM operations WHERE request_id=?', p.request_id);
    if (old && (old.signature !== signature || p.dry_run)) fail('REQUEST_CONFLICT');
    const c = find(action === 'send' ? 'peer_ref' : 'conversation_id', p.peer_ref ?? p.conversation_id);
    const details = preview(c, p.text, reply);
    if (old) return { ...receipt(old), preview: details };
    writable(c);
    if (reply && !details.quote) fail('INVALID_REFERENCE');
    const now = clock();
    checkRate(c, now);
    space(Buffer.byteLength(p.text));
    if (p.dry_run) {
      // Retain only the ID hash for the retry window. No draft, text, operation or relay request.
      run('INSERT OR REPLACE INTO previews VALUES(?,?)', digest(p.request_id), now + 4 * day);
      return { state: 'preflight_passed', next: 'use_new_request_id_for_draft', preview: details };
    }
    run(
      "INSERT INTO operations(request_id,operation_ref,message_id,peer_ref,action,signature,reply_to,body,state,created) VALUES(?,?,?,?,?,?,?,?,'pending_approval',?)",
      p.request_id,
      id(),
      id(),
      c.peer_ref,
      action,
      signature,
      reply,
      p.text,
      now
    );
    return { ...receipt(operation(p)), preview: details };
  }
  // Require a real incoming row from this conversation. No remote read receipt.
  function markRead(p) {
    const signature = hash(['mark_read', p.conversation_id, p.through_cursor]);
    const old = one('SELECT * FROM operations WHERE request_id=?', p.request_id);
    if (old) {
      if (old.signature !== signature) fail('REQUEST_CONFLICT');
      return receipt(old);
    }
    const c = find('conversation_id', p.conversation_id);
    if (
      !c.confirmed ||
      !one(
        "SELECT 1 FROM messages WHERE peer_ref=? AND direction='incoming' AND cursor=?",
        c.peer_ref,
        p.through_cursor
      )
    )
      fail('INVALID_REFERENCE');
    space();
    run('UPDATE contacts SET read_at=MAX(read_at,?) WHERE peer_ref=?', p.through_cursor, c.peer_ref);
    run(
      "INSERT INTO operations(request_id,operation_ref,peer_ref,action,signature,state,through_cursor,created) VALUES(?,?,?,'mark_read',?,'read_local',?,?)",
      p.request_id,
      id(),
      c.peer_ref,
      signature,
      p.through_cursor,
      clock()
    );
    return receipt(operation(p));
  }
  function call(action, p) {
    if (!actions.includes(action)) fail('FORBIDDEN');
    enabled();
    if (action === 'list') return contacts(p);
    if (action === 'inbox') return inbox(p);
    if (action === 'status') return receipt(operation(p));
    return atomic(() => {
      enabled();
      if (!p.dry_run && one('SELECT 1 FROM previews WHERE request_hash=? AND expires>?', digest(p.request_id), clock()))
        fail('REQUEST_CONFLICT');
      return action === 'mark_read' ? markRead(p) : compose(action, p);
    });
  }
  // Owner review is outside the MCP contract. Approval covers even a changed quote or device binding.
  function show(operation_ref) {
    enabled();
    const op = operation({ operation_ref: parse(ref, operation_ref) });
    if (op.state !== 'pending_approval') fail('NOT_ACTIVE');
    const c = active(find('peer_ref', op.peer_ref));
    const detail = preview(c, op.body, op.reply_to);
    if (op.reply_to && !detail.quote) fail('INVALID_REFERENCE');
    return {
      ...detail,
      operation_ref,
      approval_ref: hash([operation_ref, op.message_id, c.relation_id, c.generation, detail]).slice(0, 24),
    };
  }
  // Verify the displayed content again inside the transaction that publishes to the local outbox.
  function decide(operation_ref, approval_ref, accept) {
    return atomic(() => {
      const selected = show(operation_ref);
      if (approval_ref !== selected.approval_ref) fail('CHECK_FAILED');
      const op = operation({ operation_ref }),
        now = clock();
      if (accept) {
        const c = find('peer_ref', op.peer_ref);
        writable(c);
        checkText(op.body, limits);
        checkRate(c, now, 1);
        space(Buffer.byteLength(String(op.body)));
        run(
          "INSERT INTO messages(peer_ref,message_id,direction,reply_to,body,sent_at) VALUES(?,?,'outgoing',?,?,?)",
          op.peer_ref,
          op.message_id,
          op.reply_to,
          op.body,
          now
        );
        run(
          "UPDATE operations SET state='accepted_local',body=NULL,sent_at=?,deadline=?,next_at=? WHERE operation_ref=?",
          now,
          now + limits.retention_ms,
          now,
          operation_ref
        );
      } else run("UPDATE operations SET state='rejected',body=NULL WHERE operation_ref=?", operation_ref);
      return receipt(operation({ operation_ref }));
    });
  }
  // Expire only settled history. A pending send, confirmation or quoted draft pins its source.
  function clean() {
    return atomic(() => {
      const cutoff = clock() - limits.history_days * day;
      cleanCollab({ ...sql, limits, clock });
      run('DELETE FROM previews WHERE expires<=?', clock());
      const dropped = run(
        'DELETE FROM messages WHERE sent_at<? AND ack_pending=0 AND NOT EXISTS ' +
          '(SELECT 1 FROM operations o WHERE o.peer_ref=messages.peer_ref AND ' +
          "((o.message_id=messages.message_id AND o.state IN ('accepted_local','relay_accepted','needs_review')) OR " +
          "(o.reply_to=messages.message_id AND o.state='pending_approval')))",
        cutoff
      ).changes;
      run(
        "UPDATE operations SET state='expired',body=NULL,error='EXPIRED' WHERE state='pending_approval' AND created<?",
        cutoff
      );
      const receipts = run(
        "DELETE FROM operations WHERE state IN ('read_local','rejected','expired','received') AND " +
          'COALESCE(received_at,sent_at,created)<?',
        Math.min(cutoff, clock() - 4 * day)
      ).changes;
      run("DELETE FROM contacts WHERE confirmed=0 AND expires<? AND state<>'active'", cutoff);
      return { dropped, receipts };
    });
  }
  owner();
  return {
    root,
    profile,
    limits,
    clock,
    ...sql,
    find,
    enabled,
    owner,
    setEnabled,
    remember,
    revoke,
    call,
    show,
    decide,
    clean,
  };
}
