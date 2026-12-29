// This module is called only from the local owner CLI after an acceptance reserved the task's budget.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, id, parse } from './common.mjs';
import { runInput } from './collab-schema.mjs';
import { ledger } from './collab-store.mjs';
import { authority, checkData, requireState, reviewedInputs, taskOf, targetOf } from './collab-team.mjs';

function worker(payload) {
  const cwd = mkdtempSync(join(tmpdir(), 'orchestra-job-'));
  try {
    const file = join(import.meta.dirname, 'collab-worker.mjs');
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=' + file, file], {
      cwd,
      windowsHide: true,
      env: {
        ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        HOME: cwd,
        USERPROFILE: cwd,
        TMPDIR: cwd,
        TEMP: cwd,
        TMP: cwd,
      },
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 16384,
    });
    if (result.error || result.status !== 0) fail('WORKER_FAILED');
    return JSON.parse(result.stdout);
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
export function runLocal(s, input, compute = worker) {
  const key = parse(runInput, input);
  const attempt = id();
  // An abrupt exit after this transaction leaves a visible running/uncertain record, never a replayable job.
  const start = s.atomic(() => {
    const d = ledger(s, key.peer_ref),
      t = taskOf(d, key);
    requireState(
      !t.requester && t.state === 'assigned' && t.reserved === t.units && t.action !== 'agent_summary',
      'FORBIDDEN'
    );
    requireState(
      d.l.checked && !d.l.error && d.now - d.l.checked <= Math.max(15000, s.limits.poll_ms * 2),
      'NEEDS_REVIEW'
    );
    authority(d, t);
    requireState(!d.get('work', t.task_id, false), 'NEEDS_REVIEW');
    const policy = d.get('policy', t.scope_id);
    const data = reviewedInputs(d, t).map((x) => x.data);
    const snapshot =
      t.action === 'public_status'
        ? { status: policy.snapshot.status }
        : t.action === 'publish_contract'
          ? { api_version: policy.snapshot.api_version, user_field: policy.snapshot.user_field }
          : {};
    d.put('work', t.task_id, { ...targetOf(t), attempt, state: 'running', deadline: t.deadline });
    return { channel: d.channel, payload: { action: t.action, snapshot, dependencies: data } };
  });
  let data;
  try {
    data = compute(start.payload);
    checkData(start.payload.action, data);
  } catch {
    s.atomic(() => {
      const d = ledger(s, key.peer_ref, start.channel);
      const job = d.get('work', key.task_id, false);
      if (job?.attempt === attempt) d.put('work', key.task_id, { ...job, state: 'needs_review' });
    });
    fail('WORKER_FAILED');
  }
  return s.atomic(() => {
    const d = ledger(s, key.peer_ref, start.channel),
      t = taskOf(d, key);
    const job = d.get('work', t.task_id, false);
    requireState(job?.attempt === attempt && job.state === 'running' && t.state === 'assigned', 'NEEDS_REVIEW');
    authority(d, t);
    reviewedInputs(d, t);
    d.put('work', t.task_id, { ...job, data, state: 'review_pending' });
    return { ...targetOf(t), state: 'review_pending', data };
  });
}
