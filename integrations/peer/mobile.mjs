// A Mobile device grant does not imply access to peer mail. The local owner must
// separately bind that exact grant generation. No credential is copied between the two stores.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fail, failure, parse, readPrivate, ref, writePrivate } from './common.mjs';
import { callPeer, isPeerTool } from './contract.mjs';
import { callLiveCollab, collabTools } from './collab-contract.mjs';
import { openLocal } from './local.mjs';

const file = 'peer-access.json';
export function bindMobile(store, root, grant, collab = false) {
  const db = new DatabaseSync(join(root, 'identity.sqlite'), { readOnly: true });
  try {
    const row = db
      .prepare(
        'SELECT device_ref,expires_at,last_used_at,idle_ms FROM grants WHERE grant_id=? ' +
          "AND principal_type='sites_user' AND revoked_at IS NULL"
      )
      .get(parse(ref, grant));
    const policy = JSON.parse(readFileSync(join(root, 'policy.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (
      !row ||
      row.device_ref !== policy.device_ref ||
      Number(row.expires_at) <= Date.now() ||
      Number(row.last_used_at) + Number(row.idle_ms) <= Date.now()
    )
      fail('FORBIDDEN');
    if (existsSync(join(root, file))) fail('ALREADY_LINKED');
    writePrivate(root, file, {
      grant,
      device: row.device_ref,
      home: store.root,
      identity: store.profile.device_ref,
      collab,
    });
    return { linked: true, device_ref: row.device_ref };
  } finally {
    db.close();
  }
}
export function unbindMobile(store, root) {
  if (readPrivate(root, file).identity !== store.profile.device_ref) fail('FORBIDDEN');
  unlinkSync(join(root, file));
  return { linked: false };
}

// Called only after mobileService has checked the authenticated Site job, owner and replay generation.
export async function mobileCall({ root, principal, device, gate }, name, args) {
  try {
    const collaboration = collabTools.some((t) => t.name === name);
    if ((!isPeerTool(name) && !collaboration) || !existsSync(join(root, file))) fail('DISABLED');
    const link = readPrivate(root, file);
    if (collaboration && link.collab !== true) fail('DISABLED');
    const { device_ref, ...input } = args;
    if (link.grant !== principal || !gate.allowed(principal) || link.device !== device || device_ref !== device)
      fail('FORBIDDEN');
    const local = openLocal(link.home);
    try {
      if (local.profile.device_ref !== link.identity) fail('FORBIDDEN');
      // A Site reply has a 512 kB cap. Even an escaped maximum-size message plus quote fits this page.
      if (name === 'orchestra_peer_inbox') {
        if (input.limit === undefined) input.limit = 3;
        if (input.limit > 3) fail('INVALID_ARGUMENT');
      }
      if (name === 'orchestra_collab_list') {
        if (input.limit === undefined) input.limit = 10;
        if (input.limit > 10) fail('INVALID_ARGUMENT');
      }
      return collaboration ? await callLiveCollab(local, name, input) : callPeer(local, name, input);
    } finally {
      local.close();
    }
  } catch (e) {
    return failure(e);
  }
}
