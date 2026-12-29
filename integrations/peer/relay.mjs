// Trusted store-and-forward relay. Device enrollment belongs only to its local operator.
import { randomInt } from 'node:crypto';
import {
  credential,
  database,
  day,
  digest,
  fail,
  id,
  limitsSchema,
  parse,
  privateRoot,
  readPrivate,
  token,
  writePrivate,
  checkText,
} from './common.mjs';
import { boundary, decode, response, sameLink } from './wire.mjs';
import { prepareChannel, guardChannel } from './collab-relay.mjs';

const schema = `CREATE TABLE devices(device TEXT PRIMARY KEY,enabled INTEGER NOT NULL);
CREATE TABLE links(generation INTEGER PRIMARY KEY AUTOINCREMENT, invite_ref TEXT UNIQUE, ticket TEXT UNIQUE,
  relation_id TEXT UNIQUE, conversation_id TEXT UNIQUE, issuer TEXT NOT NULL, applicant TEXT, pair TEXT, state TEXT NOT NULL,
  code TEXT, left_ok INTEGER DEFAULT 0, right_ok INTEGER DEFAULT 0, expires INTEGER NOT NULL);
CREATE UNIQUE INDEX one_pair ON links(pair) WHERE state IN ('pending','active');
CREATE TABLE fences(pair TEXT PRIMARY KEY,cutoff INTEGER NOT NULL);
CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,link TEXT NOT NULL, sender TEXT NOT NULL,
  message_id TEXT NOT NULL,body TEXT,seal TEXT NOT NULL,reply_to TEXT,sent INTEGER,expires INTEGER,
  created INTEGER,handed INTEGER,received INTEGER,UNIQUE(link,sender,message_id));
CREATE INDEX pending ON messages(link,sender,seq) WHERE body IS NOT NULL;
CREATE INDEX rates ON messages(link,sender,created);
CREATE INDEX expiry ON messages(expires)`;
export function initializeRelay(root, settings = {}) {
  const limits = parse(limitsSchema, settings);
  privateRoot(root);
  writePrivate(root, 'policy.json', limits);
  database(root, 'relay.sqlite', limits, schema, true).close();
}

// The serial of each invitation is also its immutable relationship generation.
// A revocation fence invalidates invitations issued before that cut, even if redeemed later.
export function openRelay(root, clock = Date.now) {
  const limits = parse(limitsSchema, readPrivate(root, 'policy.json'));
  const { one, rows, run, atomic, space, close } = database(root, 'relay.sqlite', limits, undefined, false, 2);
  // Upgrade pre-collaboration relays under the same write lock as a concurrent startup.
  atomic(() => {
    if (!one("SELECT 1 FROM pragma_table_info('messages') WHERE name='channel'"))
      run('ALTER TABLE messages ADD COLUMN channel TEXT');
    run(
      'CREATE TABLE IF NOT EXISTS subscriptions(channel TEXT PRIMARY KEY,link TEXT,issuer_nonce TEXT,applicant_nonce TEXT,closed INTEGER DEFAULT 0)'
    );
    run('CREATE UNIQUE INDEX IF NOT EXISTS open_channel ON subscriptions(link) WHERE closed=0');
    run('CREATE INDEX IF NOT EXISTS channel_issuer ON subscriptions(link,issuer_nonce)');
    run('CREATE INDEX IF NOT EXISTS channel_applicant ON subscriptions(link,applicant_nonce)');
    run(
      'CREATE INDEX IF NOT EXISTS collab_pending ON messages(channel,seq) WHERE channel IS NOT NULL AND body IS NOT NULL'
    );
    prepareChannel(run);
    // A version-1 relay lacks the channel filter and must never open a mixed mailbox.
    if (one('PRAGMA user_version').user_version === 1) run('PRAGMA user_version=2');
  });
  const deviceAllowed = (key) => one('SELECT 1 FROM devices WHERE device=? AND enabled=1', key);
  // Keep a tombstone for the offline endpoint, even after the delivery records expire.
  function withdraw(r) {
    run("UPDATE links SET state='revoked',ticket=NULL,code=NULL WHERE relation_id=?", r.relation_id);
    run('UPDATE subscriptions SET closed=1 WHERE link=?', r.relation_id);
    run('DELETE FROM collab_fences WHERE channel IN (SELECT channel FROM subscriptions WHERE link=?)', r.relation_id);
    run('INSERT OR REPLACE INTO fences SELECT ?,MAX(generation) FROM links', r.pair);
    run('UPDATE messages SET body=NULL WHERE link=? AND body IS NOT NULL', r.relation_id);
  }
  // Operator-only entry. Withdrawal invalidates in-flight authorizations before reenrollment.
  function enroll(device, enabled) {
    parse(credential, device);
    return atomic(() => {
      if (!enabled) {
        if (!one('SELECT 1 FROM devices WHERE device=?', device)) fail('NOT_FOUND');
        for (const r of rows("SELECT * FROM links WHERE state='active' AND (issuer=? OR applicant=?)", device, device))
          withdraw(r);
        run(
          "UPDATE links SET state='cancelled',ticket=NULL,code=NULL WHERE state IN ('invited','pending') AND (issuer=? OR applicant=?)",
          device,
          device
        );
      }
      run(
        'INSERT INTO devices VALUES(?,?) ON CONFLICT(device) DO UPDATE SET enabled=excluded.enabled',
        device,
        +enabled
      );
      return { enabled };
    });
  }
  function clean(now = clock()) {
    return atomic(() => {
      run(
        "UPDATE links SET state='expired',ticket=NULL,code=NULL WHERE state IN ('invited','pending') AND expires<=?",
        now
      );
      const erased = run('UPDATE messages SET body=NULL WHERE expires<=? AND body IS NOT NULL', now).changes;
      // Delivered IDs validate late quotes for the configured history window.
      run(
        'DELETE FROM messages WHERE expires<=? AND (handed IS NULL OR created<=?)',
        now - day,
        now - limits.history_days * day
      );
      run("DELETE FROM links WHERE state IN ('expired','cancelled') AND expires<=?", now - day);
      return { erased };
    });
  }
  // Return only the authenticated party's own confirmation and the other device's public identity.
  function present(r, me) {
    const issuer = me === r.issuer;
    return {
      ...boundary(r),
      invite_ref: r.invite_ref,
      state: r.state,
      role: issuer ? 'issuer' : 'applicant',
      my_confirmation: Boolean(issuer ? r.left_ok : r.right_ok),
      other_device: issuer ? r.applicant : r.issuer,
      check_code: r.state === 'pending' ? r.code : null,
      expires_at: r.expires,
    };
  }
  function member(where, value, me, now) {
    const row = one('SELECT * FROM links WHERE ' + where + '=? AND (issuer=? OR applicant=?)', value, me, me);
    if (!row) fail('FORBIDDEN');
    if ((row.state === 'invited' || row.state === 'pending') && row.expires <= now) row.state = 'expired';
    return row;
  }
  // Consume the invitation under the write lock. Both devices must then confirm independently.
  function handshake(me, p, now) {
    if (p.action === 'invite') {
      space();
      if (
        Number(
          one("SELECT count(*) n FROM links WHERE issuer=? AND state IN ('invited','pending') AND expires>?", me, now).n
        ) >= 32
      )
        fail('QUEUE_FULL');
      const ticket = token(),
        invite = id();
      run(
        "INSERT INTO links(invite_ref,ticket,relation_id,conversation_id,issuer,state,expires) VALUES(?,?,?,?,?,'invited',?)",
        invite,
        digest(ticket),
        id(),
        id(),
        me,
        now + limits.invite_ms
      );
      return { ticket, link: present(member('invite_ref', invite, me, now), me) };
    }
    if (p.action === 'redeem') {
      const r = one("SELECT * FROM links WHERE ticket=? AND state='invited' AND expires>?", digest(p.ticket), now);
      if (!r || r.issuer === me || !deviceAllowed(r.issuer)) fail('INVITE_UNAVAILABLE');
      const pair = [r.issuer, me].sort().join(':');
      if (one('SELECT 1 FROM fences WHERE pair=? AND cutoff>=?', pair, r.generation)) fail('INVITE_UNAVAILABLE');
      run("UPDATE links SET state='expired',code=NULL WHERE pair=? AND state='pending' AND expires<=?", pair, now);
      if (one("SELECT 1 FROM links WHERE pair=? AND state IN ('pending','active')", pair)) fail('ALREADY_LINKED');
      const code = randomInt(100000000).toString().padStart(8, '0');
      run(
        "UPDATE links SET ticket=NULL,state='pending',applicant=?,pair=?,code=? WHERE generation=?",
        me,
        pair,
        code,
        r.generation
      );
      return present(member('invite_ref', r.invite_ref, me, now), me);
    }
    const r = member('invite_ref', p.invite_ref, me, now);
    if (p.action === 'inspect') return present(r, me);
    if (p.action === 'cancel') {
      if (r.state === 'active') fail('ALREADY_LINKED');
      if (r.state === 'invited' || r.state === 'pending')
        run("UPDATE links SET state='cancelled',ticket=NULL,code=NULL WHERE generation=?", r.generation);
    } else {
      if (r.state === 'expired') fail('EXPIRED');
      if (r.state === 'active') return present(r, me);
      if (r.state !== 'pending' || !deviceAllowed(r.issuer) || !deviceAllowed(r.applicant)) fail('NOT_ACTIVE');
      if (p.check_code !== r.code) fail('CHECK_FAILED');
      if (r.issuer === me) r.left_ok = 1;
      else r.right_ok = 1;
      const active = r.left_ok && r.right_ok;
      run(
        'UPDATE links SET left_ok=?,right_ok=?,state=?,code=? WHERE generation=?',
        r.left_ok,
        r.right_ok,
        active ? 'active' : 'pending',
        active ? null : r.code,
        r.generation
      );
    }
    return present(member('invite_ref', p.invite_ref, me, now), me);
  }
  // Each side can retire its own consent, including a join whose response was lost.
  // Retired nonces cannot be replayed to restore an old grant or clear the next channel.
  function subscription(r, me, p) {
    const side = r.issuer === me ? 'issuer_nonce' : 'applicant_nonce';
    const link = r.relation_id;
    let slot = one('SELECT * FROM subscriptions WHERE link=? AND ' + side + '=?', link, p.nonce);
    const closed = { ...boundary(r), nonce: p.nonce, channel_id: null, state: 'closed', pending_through: 0 };
    if (slot?.closed) return closed;
    if (p.intent === 'leave') {
      if (slot) {
        run('UPDATE subscriptions SET closed=1 WHERE channel=?', slot.channel);
        run('UPDATE messages SET body=NULL WHERE channel=?', slot.channel);
        run('DELETE FROM collab_fences WHERE channel=?', slot.channel);
      } else {
        space();
        run('INSERT INTO subscriptions(channel,link,' + side + ',closed) VALUES(?,?,?,1)', id(), link, p.nonce);
      }
      return closed;
    }
    if (!slot) {
      if (p.intent === 'check') return closed;
      slot = one('SELECT * FROM subscriptions WHERE link=? AND closed=0', link);
      if (slot?.[side]) fail('ALREADY_LINKED');
      if (!slot) {
        space();
        run('INSERT INTO subscriptions(channel,link) VALUES(?,?)', id(), link);
      }
      run('UPDATE subscriptions SET ' + side + '=? WHERE link=? AND closed=0', p.nonce, link);
      slot = one('SELECT * FROM subscriptions WHERE link=? AND closed=0', link);
    }
    const pending = one(
      'SELECT max(seq) n FROM messages WHERE channel=? AND sender<>? AND body IS NOT NULL AND expires>?',
      slot.channel,
      me,
      clock()
    );
    return {
      ...boundary(r),
      nonce: p.nonce,
      channel_id: slot.channel,
      pending_through: pending.n ?? 0,
      state: slot.issuer_nonce && slot.applicant_nonce ? 'active' : 'joining',
    };
  }
  // Registration, enqueue, delivery selection, ACK and revocation each serialize in one SQLite transaction.
  function exchange(me, p, now) {
    const r = member('relation_id', p.relation_id, me, now);
    if (!sameLink(r, p)) fail('FORBIDDEN');
    const peer = me === r.issuer ? r.applicant : r.issuer;
    const link = r.relation_id;
    if (p.action === 'revoke') {
      if (r.state === 'revoked' || r.state === 'cancelled' || r.state === 'expired') return present(r, me);
      if (r.state !== 'active' && r.state !== 'pending') fail('NOT_ACTIVE');
      withdraw(r);
      return present({ ...r, state: 'revoked' }, me);
    }
    if (r.state === 'revoked') fail('REVOKED');
    if (r.state !== 'active' || !r.left_ok || !r.right_ok || !deviceAllowed(peer)) fail('NOT_ACTIVE');
    if (p.action === 'subscription') return subscription(r, me, p);
    const channel = p.channel_id ?? null;
    if (
      channel &&
      !one(
        'SELECT 1 FROM subscriptions WHERE link=? AND channel=? AND closed=0 AND issuer_nonce IS NOT NULL AND applicant_nonce IS NOT NULL',
        link,
        channel
      )
    )
      fail('REVOKED');
    const routing = channel ? { channel_id: channel } : {};
    if (p.action === 'pull') {
      const selected = rows(
        'SELECT * FROM messages WHERE link=? AND sender=? AND channel IS ? AND seq>? AND body IS NOT NULL AND expires>? ORDER BY seq LIMIT ?',
        link,
        peer,
        channel,
        p.after,
        now,
        p.limit ?? 16
      );
      const items = selected.map((m) => {
        run('UPDATE messages SET handed=COALESCE(handed,?) WHERE seq=?', now, m.seq);
        return {
          version: 1,
          ...boundary(r),
          message_id: m.message_id,
          relay_cursor: m.seq,
          text: m.body,
          ...routing,
          kind: channel ? 'collab' : m.reply_to ? 'reply' : 'text',
          reply_to: m.reply_to,
          sent_at: m.sent,
          expires_at: m.expires,
        };
      });
      return { ...boundary(r), ...routing, items };
    }
    // Direction comes from the authenticated connection. ACK requires a previous delivery selection.
    const lookup = (sender) =>
      one('SELECT * FROM messages WHERE link=? AND sender=? AND message_id=?', link, sender, p.message_id);
    let m = lookup(p.action === 'ack' ? peer : me);
    if (m && m.channel !== channel) fail('INVALID_REFERENCE');
    if (p.action === 'submit') {
      checkText(p.text, limits);
      const seal = digest(JSON.stringify([p.sent_at, p.expires_at, p.reply_to, p.kind, p.text]));
      if (m && m.seal !== seal) fail('ENVELOPE_CONFLICT');
      if (!m) {
        if (lookup(peer)) fail('ENVELOPE_CONFLICT');
        if (p.sent_at > now + 30000 || p.expires_at - p.sent_at > 3 * day) fail('INVALID_ARGUMENT');
        const expires = Math.min(p.expires_at, p.sent_at + limits.retention_ms);
        if (expires <= now) fail('EXPIRED');
        if (
          p.reply_to &&
          !one(
            'SELECT 1 FROM messages WHERE link=? AND sender=? AND message_id=? AND channel IS NULL AND handed IS NOT NULL',
            link,
            peer,
            p.reply_to
          )
        )
          fail('INVALID_REFERENCE');
        const rate = one(
          'SELECT count(*) n, min(created) first FROM messages WHERE link=? AND sender=? AND created>?',
          link,
          me,
          now - 60000
        );
        if (rate.n >= limits.per_minute) fail('RATE_LIMIT', Number(rate.first) + 60000 - now);
        if (
          one(
            'SELECT count(*) n FROM messages WHERE link=? AND sender=? AND body IS NOT NULL AND expires>?',
            link,
            me,
            now
          ).n >= limits.max_pending
        )
          fail('QUEUE_FULL', limits.poll_ms);
        space(Buffer.byteLength(p.text));
        if (channel) guardChannel({ one, run }, channel, p.text, now);
        run(
          'INSERT INTO messages(link,sender,message_id,body,seal,reply_to,sent,expires,created,channel) VALUES(?,?,?,?,?,?,?,?,?,?)',
          link,
          me,
          p.message_id,
          p.text,
          seal,
          p.reply_to,
          p.sent_at,
          expires,
          now,
          channel
        );
        m = lookup(me);
      }
    }
    if (!m) fail('NOT_FOUND');
    if (p.action === 'ack') {
      if (m.seq !== p.relay_cursor || !m.handed) fail('FORBIDDEN');
      if (!m.received) {
        if (m.expires <= now) fail('EXPIRED');
        run('UPDATE messages SET body=NULL,received=? WHERE seq=?', now, m.seq);
        m.received = now;
      }
    }
    return {
      ...boundary(r),
      ...routing,
      message_id: m.message_id,
      relay_cursor: m.seq,
      received_at: m.received,
      state: m.received ? 'received' : m.expires <= now ? (m.handed ? 'needs_review' : 'expired') : 'relay_accepted',
    };
  }
  // The Bearer credential is the only source of the requesting device identity.
  function handle(secret, raw) {
    const me = digest(parse(credential, secret, 'CREDENTIAL_INVALID'));
    const p = decode(raw);
    return atomic(() => {
      if (!deviceAllowed(me)) fail('CREDENTIAL_INVALID');
      const now = clock();
      return response(
        p.action,
        p.invite_ref || ['invite', 'redeem'].includes(p.action) ? handshake(me, p, now) : exchange(me, p, now)
      );
    });
  }
  return { handle, enroll, clean, close };
}
