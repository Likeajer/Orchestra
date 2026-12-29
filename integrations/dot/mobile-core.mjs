// Owner-bound Mobile execution. The deployment supplies policy and transport, never tool arguments.
import { join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';
import { createWorkshop } from './mobile-workshop.mjs';
import { controlRpc, developmentInput, reject, errorCode } from './control-contract.mjs';
import { identityGate } from './control-identity.mjs';
import { openControl } from './control-service.mjs';
import { mobileDesktop } from './mobile-desktop.mjs';

const read = (f) =>
  readFileSync(f, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
const ref = z.string().regex(/^[0-9a-f]{32}$/);
const job = z.strictObject({
  id: ref,
  owner: ref,
  name: z.string().max(64),
  args: z.record(z.string(), z.unknown()),
  created: z.int(),
});

export async function openCompanion(root, request, host, wakes, desktopOptions, deployment) {
  const { config, registered, scope, policy } = deployment;
  const enabled = () => {
    try {
      return (
        (deployment.current?.() ?? true) &&
        read(join(root, 'policy.json')) === policy &&
        !existsSync(join(root, 'STOP'))
      );
    } catch {
      return false;
    }
  };
  const gate = identityGate(root, { config, scope, device: registered.config.device_ref, enabled });
  const owners = new Map();
  const workshop = registered.projects.get('workshop')?.development
    ? createWorkshop(root, request, (id) => owners.get(id))
    : undefined;
  const desktop = mobileDesktop(root, registered, gate, desktopOptions);
  const service = await openControl({
    root,
    ...desktop,
    host,
    wakes,
    enabled,
    workshop,
    accessGate: gate.allowed,
    owns: gate.owns,
  }).catch((e) => {
    gate.close();
    throw e;
  });
  const received = service.store;
  // Retries of a transport envelope must retain the original authorization
  // generation. A later owner cannot turn a lost receipt into a second task.
  received.db.exec('CREATE TABLE IF NOT EXISTS mobile_inbox(id TEXT PRIMARY KEY,grant_id TEXT,created INTEGER);');
  async function handle(raw) {
    const parsed = job.safeParse(raw);
    if (!parsed.success) reject('INVALID_ARGUMENT');
    const { id, owner, name, args, created } = parsed.data;
    if (Date.now() - created > 180000 || created > Date.now() + 30000) reject('STALE_TARGET');
    const identity = { issuer: config.issuer, subject: owner, expires: Math.floor((created + 180000) / 1000) };
    let principal;
    try {
      principal = gate.identify(null, name === 'orchestra_overview', identity);
    } catch (e) {
      return { ok: false, error: errorCode(e), data: null, ...(e.pairingRef ? { pairing_ref: e.pairingRef } : {}) };
    }
    owners.set(principal, owner);
    received.run('INSERT OR IGNORE INTO mobile_inbox(id,grant_id,created) VALUES(?,?,?)', id, principal, created);
    if (received.one('SELECT grant_id FROM mobile_inbox WHERE id=?', id).grant_id !== principal) reject('FORBIDDEN');
    let result;
    if (name.startsWith('orchestra_peer_') || name.startsWith('orchestra_collab_')) {
      if (name.startsWith('orchestra_collab_') && !(deployment.channel?.peer && deployment.channel?.collab))
        reject('FORBIDDEN');
      if (deployment.channel && !deployment.channel.peer) reject('FORBIDDEN');
      // Peer drafts and inbox are granted separately. Never fall through to Desktop or workshop execution.
      const { mobileCall } = await import('../peer/mobile.mjs');
      result = await mobileCall({ root, principal, gate, device: registered.config.device_ref }, name, args);
    } else if (name === 'orchestra_develop') {
      if (!workshop) reject('FORBIDDEN');
      const checked = developmentInput.safeParse(args);
      if (!checked.success) reject('INVALID_ARGUMENT');
      const data = await service.call(
        'orchestra_dispatch_task',
        { ...checked.data, project_ref: 'workshop', permission_profile: 'isolated-development' },
        principal
      );
      result = { ok: !data.code, data, error: data.code };
    } else {
      // Never resolve the account a second time into a newer grant mid-envelope.
      // The service still checks revocation on every call and dispatch boundary.
      const invoke = controlRpc(service, { identify: () => principal });
      const reply = await invoke('tools/call', { name, arguments: args });
      result = reply.structuredContent;
    }
    if (!gate.allowed(principal)) reject('FORBIDDEN');
    if (workshop && name === 'orchestra_task_brief' && result.ok && result.data?.artifact_ready) {
      const check = () => {
        if (!gate.permit(principal, result.data.project_ref, result.data.action)) reject('FORBIDDEN');
      };
      await workshop.deliver(owner, result.data, check);
      check();
    }
    return result;
  }
  async function poll() {
    const res = await request('/agent/next');
    if (!res.ok) throw Error('SITE_UNAVAILABLE');
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length > 4) throw Error('INVALID_BATCH');
    for (const item of batch) {
      if (!ref.safeParse(item?.id).success) continue;
      let output;
      try {
        output = await handle(item);
      } catch (e) {
        output = { ok: false, error: errorCode(e), data: null };
      }
      const ack = await request('/agent/reply/' + item.id, {
        method: 'POST',
        body: JSON.stringify(output),
        contentType: 'application/json',
      });
      if (!ack.ok && ack.status !== 409) throw Error('RECEIPT_PENDING');
    }
    return batch.length;
  }
  async function close() {
    await service.close();
    gate.close();
  }
  async function tick() {
    await service.tick();
    if (enabled()) await desktop.activatePending?.(received);
  }
  return { handle, poll, close, enabled, tick };
}
