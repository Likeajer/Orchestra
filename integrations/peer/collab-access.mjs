// Owner-only consent and retirement, independent of ordinary text pairing.
import { fail, id, parse, ref } from './common.mjs';
import { installed, ledger, slot } from './collab-store.mjs';
import { invalidateChildren } from './collab-team.mjs';

const schema = [
  'CREATE TABLE IF NOT EXISTS collab_links(peer_ref TEXT PRIMARY KEY REFERENCES contacts(peer_ref),nonce TEXT UNIQUE,channel TEXT UNIQUE,state TEXT,pulled INTEGER DEFAULT 0,checked INTEGER DEFAULT 0,failures INTEGER DEFAULT 0,retry_at INTEGER DEFAULT 0,error TEXT)',
  'CREATE TABLE IF NOT EXISTS collab_records(n INTEGER PRIMARY KEY,channel TEXT,type TEXT,key TEXT,value TEXT,updated INTEGER,UNIQUE(channel,type,key))',
  'CREATE TABLE IF NOT EXISTS collab_drafts(request_id TEXT PRIMARY KEY,operation_ref TEXT UNIQUE,peer_ref TEXT,channel TEXT,command TEXT,signature TEXT,approval TEXT,state TEXT,event_id TEXT,created INTEGER)',
  'CREATE TABLE IF NOT EXISTS collab_events(n INTEGER PRIMARY KEY AUTOINCREMENT,channel TEXT,dir TEXT,event_id TEXT,kind TEXT,body TEXT,state TEXT,sent INTEGER,expires INTEGER,relay_cursor INTEGER,received INTEGER,attempts INTEGER DEFAULT 0,error TEXT,subject TEXT,UNIQUE(channel,dir,event_id),UNIQUE(channel,dir,relay_cursor))',
  'CREATE INDEX IF NOT EXISTS collab_queue ON collab_events(channel,dir,state,n)',
  'CREATE INDEX IF NOT EXISTS collab_review ON collab_drafts(channel,state)',
];

// Closing a channel clears all undisclosed payloads, including work snapshots and drafts.
// Keep identifiers and accepted receipts for reconciliation. A new enrollment always gets a new channel.
export function retire(s, peer, pending = false) {
  const old = slot(s, peer);
  if (!old) return;
  // A departed provider may have reviewed evidence consumed on other active links.
  if (old.state === 'active' && s.find('peer_ref', peer).state === 'active') {
    const d = ledger(s, peer);
    for (const row of s.rows(
      "SELECT value FROM collab_records WHERE channel=? AND type='task' AND json_extract(value,'$.requester')=1",
      old.channel
    ))
      invalidateChildren(d, JSON.parse(row.value));
  }
  s.run('UPDATE collab_links SET state=?,retry_at=0,error=NULL WHERE peer_ref=?', pending ? 'leaving' : 'closed', peer);
  if (!old.channel) return;
  s.run(
    "UPDATE collab_drafts SET command=NULL,state='revoked' WHERE channel=? AND state='pending_approval'",
    old.channel
  );
  s.run(
    "UPDATE collab_events SET body=NULL,state=CASE WHEN state='received' THEN state WHEN dir='out' AND attempts>0 THEN 'needs_review' ELSE 'revoked' END WHERE channel=?",
    old.channel
  );
  s.run('DELETE FROM collab_records WHERE channel=?', old.channel);
}
export function subscribe(s, peer, join) {
  return s.atomic(() => {
    s.enabled();
    const c = s.find('peer_ref', parse(ref, peer));
    if (!c.confirmed || c.state !== 'active') fail('NOT_ACTIVE');
    const old = slot(s, peer);
    if (join) {
      if (old?.state === 'leaving') fail('NEEDS_REVIEW');
      if (!old || old.state === 'closed') {
        s.space();
        if (!installed(s)) {
          for (const ddl of schema) s.run(ddl);
          s.run('PRAGMA user_version=2');
        }
        s.run("INSERT OR REPLACE INTO collab_links(peer_ref,nonce,state) VALUES(?,?,'joining')", peer, id());
      } else s.run('UPDATE collab_links SET retry_at=0,failures=0,error=NULL WHERE peer_ref=?', peer);
    } else {
      if (!old) fail('NOT_FOUND');
      if (old.state !== 'closed') retire(s, peer, true);
    }
    return { peer_ref: peer, state: slot(s, peer).state };
  });
}
