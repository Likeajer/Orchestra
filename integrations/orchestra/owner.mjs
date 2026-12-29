// Composition root for the authorized owner's device. Phone jobs can never select a
// credential, executable, workspace path, native account or arbitrary destination.
import { readFileSync, existsSync, mkdirSync, realpathSync, renameSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createCodexHost } from '../dot/control-codex.mjs';
import { registry } from '../dot/control-service.mjs';
import { desktopOwner, initIdentity, manageIdentity } from '../dot/control-identity.mjs';
import { reject, errorCode } from '../dot/control-contract.mjs';
import { bridgeWakes } from '../dot/control-wake.mjs';
import { openCompanion } from '../dot/mobile-core.mjs';
import { digest, id, privateRoot, readPrivate, writePrivate, parse, relayOrigin } from '../peer/common.mjs';
import { deviceFile, ownerTools } from './gateway.mjs';

const read = (file) =>
  readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .trim();
function encloses(parent, child) {
  const sub = relative(parent, child);
  return !isAbsolute(sub) && sub !== '..' && !sub.startsWith('..' + sep);
}

// Use one fresh device root per channel. Both setup and a fresh grant are local operations.
export function setupOwner(root, channel, policy) {
  const binding = parse(deviceFile, channel);
  relayOrigin(binding.origin, binding.plaintext);
  if (policy.device_ref !== binding.device_ref || !isAbsolute(policy.command)) reject('INVALID_ARGUMENT');
  privateRoot(root);
  for (const dir of ['codex-home', 'workspaces', 'artifacts', 'receiving'])
    mkdirSync(join(root, dir), { mode: 0o700 });
  if (binding.workshop) {
    if (policy.projects.some((p) => p.project_ref === 'workshop' || p.development)) reject('INVALID_ARGUMENT');
    policy = {
      ...policy,
      projects: [
        ...policy.projects,
        {
          project_ref: 'workshop',
          cwd: join(root, 'workspaces'),
          allow: ['dispatch', 'message'],
          approval: 'local',
          development: 'node-test',
        },
      ],
    };
  }
  writePrivate(root, 'channel.json', binding);
  writePrivate(root, 'policy.json', { ...policy, enabled: false });
  initIdentity(root);
  return { enabled: false, device_ref: binding.device_ref };
}

// Both files and the physical roots are bound to the grant. Any operator edit requires re-enrollment.
export function deployment(root) {
  const file = join(root, 'channel.json');
  const channel = parse(deviceFile, readPrivate(root, 'channel.json'));
  const origin = relayOrigin(channel.origin, channel.plaintext);
  const policy = read(join(root, 'policy.json')),
    registered = registry(JSON.parse(policy));
  if (registered.config.device_ref !== channel.device_ref) reject('FORBIDDEN');
  const profileHash = digest(read(file));
  const protectedRoots = [
    root,
    registered.config.desktopHome,
    process.env.CODEX_HOME,
    join(homedir(), '.codex'),
    process.env.ORCHESTRA_BRIDGE_ROOT,
  ]
    .filter((path) => path && existsSync(path))
    .map((path) => realpathSync.native(path));
  for (const project of registered.projects.values()) {
    if (project.development) {
      if (!channel.workshop || project.project_ref !== 'workshop' || relative(project.cwd, join(root, 'workspaces')))
        reject('FORBIDDEN');
    } else if (protectedRoots.some((dir) => encloses(project.cwd, dir) || encloses(dir, project.cwd)))
      reject('FORBIDDEN');
    if (project.desktop.length || (!channel.wake && project.allow.includes('wake'))) reject('FORBIDDEN');
  }
  const config = {
    provider: 'sites',
    issuer: origin,
    resource: channel.device_ref,
    grant_hours: 720,
    idle_hours: 168,
  };
  const scope = JSON.stringify([policy, profileHash, ...[...registered.projects.values()].map((p) => p.scope)]);
  return { config, registered, channel, scope, policy, current: () => digest(read(file)) === profileHash };
}

// A Desktop grant is bound to one account and one registered physical project.
// The operator names a known root to prove the account locally. Never transmit its native ID.
export function grantOwner(root, pairingRef, { project, actions, external = false, thread, controls = [] }) {
  const context = deployment(root);
  const p = context.registered.projects.get(project);
  if (!p || !actions?.length) reject('INVALID_ARGUMENT');
  const home = context.registered.config.desktopHome;
  let desktop_projects;
  if (thread) {
    if (!home || !external || !actions.includes('message') || !process.env.ORCHESTRA_BRIDGE_ROOT) reject('FORBIDDEN');
    const db = new DatabaseSync(join(home, 'state_5.sqlite'), { readOnly: true });
    try {
      const row = db
        .prepare(
          'SELECT creator_user_id,creator_account_id,cwd FROM threads WHERE id=? AND archived=0 AND ' +
            "thread_source='user' AND attached_thread_parent_id IS NULL AND originator IN ('Codex Desktop','codex_work_desktop','codex_desktop')"
        )
        .get(thread);
      const owner_hmac = row && desktopOwner(root, row.creator_user_id, row.creator_account_id);
      if (!owner_hmac || relative(realpathSync.native(row.cwd), p.cwd)) reject('FORBIDDEN');
      desktop_projects = {
        owner_hmac,
        open_queued: false,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        roots: [{ project, scope: p.scope }],
      };
    } finally {
      db.close();
    }
  }
  if (controls.some((x) => !['result', 'interrupt', 'steer', 'cancel'].includes(x))) reject('INVALID_ARGUMENT');
  const grant = manageIdentity(root, 'grant', {
    ...context,
    ref: pairingRef,
    input: {
      permission_profile: p.development ? 'isolated-development' : 'read-only',
      projects: [{ project_ref: project, allow: actions, external }],
    },
  });
  if (controls.length || thread) {
    const tmp = id() + '.json';
    writePrivate(root, tmp, {
      grant_id: grant.grant_id,
      projects: [project],
      allow: controls,
      desktop: [],
      desktop_projects,
    });
    renameSync(join(root, tmp), join(root, 'control-capabilities.json'));
  }
  return {
    grant_id: grant.grant_id,
    project,
    actions,
    external,
    controls,
    desktopExpiry: desktop_projects?.expires_at,
  };
}

// Transport can only reach the configured origin and fixed agent paths. Forward no private keys on redirects.
export function outbound(channel) {
  const origin = relayOrigin(channel.origin, channel.plaintext);
  return async (path, { method = 'GET', body, contentType } = {}) => {
    if (!/^\/agent\/(?:next|reply\/[a-f0-9]{32}|(?:input|artifact)\/[a-f0-9]{32}\/[a-f0-9]{32})$/.test(path))
      reject('INVALID_ARGUMENT');
    const headers = { 'X-Orchestra-Device': channel.device_key };
    if (channel.sites_access) headers['OAI-Sites-Authorization'] = 'Bearer ' + channel.sites_access;
    if (contentType) headers['content-type'] = contentType;
    return fetch(origin + path, { method, body, headers, redirect: 'error', signal: AbortSignal.timeout(30000) });
  };
}

export async function startOwner(root, { host, request, desktopOptions = {} } = {}) {
  const context = deployment(root),
    { channel, registered } = context;
  if (existsSync(join(root, 'STOP'))) reject('DISABLED');
  const profile = registered.config;
  const backend =
    host ??
    createCodexHost({
      command: profile.command,
      home: join(root, 'codex-home'),
      codeHost: existsSync(join(root, 'enable-code-host')),
    });
  const wakes = channel.wake ? bridgeWakes(read(join(root, 'wake-token'))) : undefined;
  const desktop = {
    home: profile.desktopHome ?? join(root, 'codex-home'),
    bridgeRoot: process.env.ORCHESTRA_BRIDGE_ROOT,
    openThread: async () => false,
    ...desktopOptions,
  };
  const app = await openCompanion(root, request ?? outbound(channel), backend, wakes, desktop, context);
  const tools = ownerTools(channel);
  return {
    ...app,
    tools,
    async local(name, args) {
      if (!tools.some((t) => t.name === name)) reject('FORBIDDEN');
      return app.handle({
        id: id(),
        owner: digest('local:' + channel.device_key).slice(0, 32),
        name,
        args,
        created: Date.now(),
      });
    },
  };
}

// Keep the receipt pump independent of the phone connection. A transport failure never resubmits a task.
export async function runOwner(root, signal) {
  const app = await startOwner(root);
  try {
    let errors = 0;
    while (!signal.aborted && app.enabled()) {
      await app.tick();
      try {
        await app.poll();
        errors = 0;
      } catch (e) {
        if (!errors)
          process.stderr.write(errorCode(e) === 'INTERNAL' ? 'GATEWAY_UNAVAILABLE\n' : 'ACCESS_RECHECK_REQUIRED\n');
        errors++;
      }
      await delay(Math.min(15000, 500 * 2 ** Math.min(errors, 5)), null, { signal }).catch((e) => {
        if (e.name !== 'AbortError') throw e;
      });
    }
  } finally {
    await app.close();
  }
}
