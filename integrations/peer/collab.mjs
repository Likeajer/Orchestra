// Operator service. MCP can stage typed requests and inspect evidence. Only the password-protected CLI calls approve/run.
import { day, fail, parse, ref, id, digest } from './common.mjs';
import { artifactInput, eventInput, listInput, planInput } from './collab-schema.mjs';
import { subscribe } from './collab-access.mjs';
import { installed, fingerprint, ledger } from './collab-store.mjs';
import { artifact, requireState } from './collab-team.mjs';
import { executePlan } from './collab-rules.mjs';

function view(d, command) {
  const selected = command.task_id ? d.get('task', command.task_id, false) : null;
  const scope = command.scope_id ?? selected?.scope_id;
  const team = command.team_id ?? selected?.team_id;
  return {
    peer_ref: d.peer,
    alias: d.c.alias,
    device: d.c.other_device.slice(0, 16),
    generation: d.c.generation,
    scope: scope ? d.get('scope', scope, false) : null,
    team: team ? d.get('team', team, false) : null,
    task: selected,
    command,
  };
}
// Validate against the real transaction logic in a savepoint, then discard every generated event and reservation.
function preview(d, command, operation_ref) {
  const binding = view(d, command);
  d.s.run('SAVEPOINT preview');
  try {
    const { event } = executePlan(d, command, digest('event:' + operation_ref).slice(0, 32));
    const approval_ref = fingerprint([d.channel, operation_ref, binding, event]).slice(0, 24);
    return { ...binding, operation_ref, approval_ref, event };
  } finally {
    d.s.run('ROLLBACK TO preview');
    d.s.run('RELEASE preview');
  }
}
function page(rows, limit, fn) {
  return { items: rows.slice(0, limit).map(fn), next_cursor: rows.length > limit ? rows[limit - 1].n : null };
}
export function collaboration(s) {
  function channels() {
    s.enabled();
    if (!installed(s)) return [];
    return s.rows(
      "SELECT l.peer_ref,c.alias,l.state,l.error,l.checked FROM collab_links l JOIN contacts c USING(peer_ref) WHERE c.state='active' ORDER BY c.n"
    );
  }
  function available() {
    return channels().some((l) => l.state !== 'closed' && l.state !== 'leaving');
  }
  function enabled() {
    if (!available()) fail('DISABLED');
  }
  function list(args = {}) {
    enabled();
    const { type, peer_ref, cursor = 0, limit = 20 } = parse(listInput, args);
    const rows = s.rows(
      "SELECT r.n,r.type,r.value,l.peer_ref,l.checked,l.error,c.alias FROM collab_records r JOIN collab_links l USING(channel) JOIN contacts c USING(peer_ref) WHERE r.n>? AND c.state='active' AND l.state='active' AND r.type IN ('scope','team','task','revision') AND (? IS NULL OR r.type=?) AND (? IS NULL OR l.peer_ref=?) ORDER BY r.n LIMIT ?",
      cursor,
      type ?? null,
      type ?? null,
      peer_ref ?? null,
      peer_ref ?? null,
      limit + 1
    );
    return page(rows, limit, (r) => {
      const value = JSON.parse(r.value);
      const work =
        r.type === 'task' && !value.requester ? ledger(s, r.peer_ref).get('work', value.task_id, false) : null;
      return {
        ...value,
        type: r.type,
        peer_ref: r.peer_ref,
        alias: r.alias,
        cursor: r.n,
        source: 'untrusted_peer_data',
        last_sync_at: r.checked || null,
        sync_error: r.error,
        work_state: work?.state ?? null,
        expired: (value.until ?? value.deadline ?? Infinity) <= s.clock(),
      };
    });
  }
  // This representation contains no bodies, project aliases, local task IDs, full credentials or agent prompts.
  function events(args = {}) {
    enabled();
    const { peer_ref, cursor = 0, limit = 30 } = parse(eventInput, args);
    const results = s.rows(
      "SELECT e.n,l.peer_ref,dir,event_id,kind,e.state,sent,received,e.error,e.subject FROM collab_events e JOIN collab_links l USING(channel) JOIN contacts c USING(peer_ref) WHERE c.state='active' AND l.state='active' AND e.n>? AND (? IS NULL OR l.peer_ref=?) ORDER BY e.n LIMIT ?",
      cursor,
      peer_ref ?? null,
      peer_ref ?? null,
      limit + 1
    );
    return page(results, limit, ({ n, subject, ...r }) => ({
      cursor: n,
      ...r,
      subject: subject ? JSON.parse(subject) : null,
    }));
  }
  function draft(where, key) {
    const row = s.one('SELECT * FROM collab_drafts WHERE ' + where + '=?', key);
    if (!row) fail('NOT_FOUND');
    return row;
  }
  function lookup(p) {
    enabled();
    const row = p.operation_ref ? draft('operation_ref', p.operation_ref) : draft('request_id', p.request_id);
    const tx = row.event_id
      ? s.one(
          "SELECT state,error,received FROM collab_events WHERE channel=? AND dir='out' AND event_id=?",
          row.channel,
          row.event_id
        )
      : null;
    return {
      operation_ref: row.operation_ref,
      peer_ref: row.peer_ref,
      event_id: row.event_id,
      state: tx?.state ?? row.state,
      received_at: tx?.received ?? null,
      error: tx?.error ?? null,
    };
  }
  function plan(input) {
    const p = parse(planInput, input);
    enabled();
    return s.atomic(() => {
      const d = ledger(s, p.peer_ref);
      const signature = fingerprint([d.channel, p.command]);
      const old = s.one('SELECT * FROM collab_drafts WHERE request_id=?', p.request_id);
      if (old) {
        if (old.signature !== signature || old.state === 'preview' || p.dry_run) fail('REQUEST_CONFLICT');
        if (old.state !== 'pending_approval') return lookup(old);
        return showInternal(old);
      }
      if (
        s.one("SELECT count(*) n FROM collab_drafts WHERE channel=? AND state='pending_approval'", d.channel).n >=
        s.limits.max_pending
      )
        fail('QUEUE_FULL');
      const operation_ref = id(),
        detail = preview(d, p.command, operation_ref);
      const state = p.dry_run ? 'preview' : 'pending_approval';
      const payload = p.dry_run ? null : JSON.stringify(p.command);
      s.space(payload ? Buffer.byteLength(payload) : 0);
      s.run(
        'INSERT INTO collab_drafts(request_id,operation_ref,peer_ref,channel,command,signature,approval,state,created) VALUES(?,?,?,?,?,?,?,?,?)',
        p.request_id,
        operation_ref,
        d.peer,
        d.channel,
        payload,
        signature,
        p.dry_run ? null : detail.approval_ref,
        state,
        d.now
      );
      return { ...detail, state };
    });
  }
  function showInternal(row) {
    requireState(row.state === 'pending_approval');
    const d = ledger(s, row.peer_ref, row.channel);
    validDraft(d, row);
    const detail = preview(d, JSON.parse(row.command), row.operation_ref);
    requireState(detail.approval_ref === row.approval, 'STALE_VERSION');
    return { ...detail, state: row.state };
  }
  function validDraft(d, row) {
    requireState(row.created + day > d.now, 'EXPIRED');
    requireState(row.signature === fingerprint([d.channel, JSON.parse(row.command)]), 'CHECK_FAILED');
  }
  function show(key) {
    enabled();
    return s.atomic(() => showInternal(draft('operation_ref', parse(ref, key))));
  }
  function approve(key, approval, accept) {
    enabled();
    return s.atomic(() => {
      const row = draft('operation_ref', parse(ref, key));
      requireState(row.state === 'pending_approval' && approval === row.approval, 'CHECK_FAILED');
      if (!accept) {
        s.run("UPDATE collab_drafts SET state='rejected',command=NULL WHERE operation_ref=?", key);
        return lookup(row);
      }
      const detail = showInternal(row);
      const d = ledger(s, row.peer_ref, row.channel);
      const { event, event_id } = executePlan(d, detail.command, digest('event:' + key).slice(0, 32));
      s.run(
        "UPDATE collab_drafts SET state='accepted_local',event_id=?,command=NULL WHERE operation_ref=?",
        event_id,
        key
      );
      return { ...lookup(row), event };
    });
  }
  function readArtifact(p) {
    const key = parse(artifactInput, p);
    return s.atomic(() => artifact(ledger(s, key.peer_ref), key));
  }
  return {
    available,
    enabled,
    channels,
    join: (peer) => subscribe(s, peer, true),
    leave: (peer) => subscribe(s, peer, false),
    list,
    events,
    plan,
    show,
    approve,
    lookup,
    readArtifact,
  };
}
