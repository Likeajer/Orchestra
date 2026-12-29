#!/usr/bin/env node
// The owner's terminal is the only approval surface. Passwords and tickets never enter argv.
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { authorizeOwner, createIdentity, fail, failure, parse, ref } from './common.mjs';
import { initializeRelay, openRelay } from './relay.mjs';
import { listenRelay } from './wire.mjs';
import { openLocal } from './local.mjs';
import { pairing, synchronizer } from './sync.mjs';
import { stdio } from './mcp.mjs';
import { collaboration } from './collab.mjs';
import { runLocal } from './collab-run.mjs';
import { verifyCurrent } from './collab-sync.mjs';

// Escape terminal controls including bidi overrides in user-supplied previews.
const safe = (value) =>
  JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
  );
const print = (value) => process.stdout.write(safe(value) + '\n');
const prompt = (value) => {
  if (process.stdin.isTTY) process.stderr.write(value + '\n');
};
function consoleInput() {
  const rl = createInterface({
    input: process.stdin,
    terminal: !!process.stdin.isTTY,
    output: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
  });
  const stream = rl[Symbol.asyncIterator]();
  async function line(label) {
    prompt(label);
    const { value, done } = await stream.next();
    if (done || !value || value.length > 512) fail('INVALID_ARGUMENT');
    return value;
  }
  return { line, close: () => rl.close() };
}
function argumentsFor(args) {
  const command = args[0];
  const opts = {
    init: ['relay', 'test-loopback', 'poll-ms', 'limits'],
    'relay-init': ['limits'],
    relay: ['port', 'host', 'test-loopback', 'cert', 'key'],
    allow: [],
    deny: [],
    'relay-clean': [],
    mcp: [],
    serve: [],
    enable: [],
    disable: [],
    invite: [],
    redeem: [],
    'mobile-link': ['mobile-root', 'collab'],
    'mobile-unlink': ['mobile-root'],
    'pair-info': [],
    confirm: ['alias'],
    'cancel-invite': [],
    show: [],
    approve: [],
    reject: [],
    revoke: [],
    clean: [],
    info: [],
    'collab-open': [],
    'collab-close': [],
    'collab-info': [],
    'collab-plan': ['file'],
    'collab-show': [],
    'collab-approve': [],
    'collab-reject': [],
    'collab-run': ['file'],
    'collab-export': ['file', 'out'],
    'collab-report': ['file', 'out'],
  };
  if (!Object.hasOwn(opts, command)) fail('INVALID_ARGUMENT');
  const choices = ['home', ...opts[command]].map((k) => [
    k,
    { type: ['test-loopback', 'collab'].includes(k) ? 'boolean' : 'string' },
  ]);
  let parsed;
  try {
    parsed = parseArgs({
      args: args.slice(1),
      options: Object.fromEntries(choices),
      allowPositionals: true,
      strict: true,
    });
  } catch {
    fail('INVALID_ARGUMENT');
  }
  const { values, positionals } = parsed;
  const arity = [
    'allow',
    'deny',
    'pair-info',
    'confirm',
    'cancel-invite',
    'show',
    'approve',
    'reject',
    'revoke',
    'mobile-link',
    'collab-open',
    'collab-close',
    'collab-show',
    'collab-approve',
    'collab-reject',
  ].includes(command)
    ? 1
    : 0;
  if (!values.home || positionals.length !== arity) fail('INVALID_ARGUMENT');
  return { cmd: command, home: resolve(values.home), key: positionals[0], opt: values };
}
function settings(opt) {
  const data = opt.limits ? JSON.parse(readFileSync(resolve(opt.limits), 'utf8').replace(/^\uFEFF/, '')) : {};
  if (opt['poll-ms']) data.poll_ms = Number(opt['poll-ms']);
  return data;
}
async function start(home, opt) {
  const service = openRelay(home);
  try {
    service.clean();
    const server = await listenRelay(service, {
      port: Number(opt.port ?? 8443),
      host: opt.host,
      plaintext: opt['test-loopback'],
      cert: opt.cert,
      key: opt.key,
    });
    const ticker = setInterval(() => {
      try {
        service.clean();
      } catch {
        process.stderr.write('RELAY_CLEAN_FAILED\n');
      }
    }, 30000);
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No listening address');
    const port = address.port;
    print({ ready: true, port, ...(opt['test-loopback'] ? { url: 'http://127.0.0.1:' + port } : {}) });
    await new Promise((done) => {
      const stop = () => {
        clearInterval(ticker);
        server.close(done);
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    });
  } finally {
    service.close();
  }
}
// Operator data is supplied only by a local file. Neither peers nor MCP clients can select an input/output path.
function localInput(path) {
  if (!path) fail('INVALID_ARGUMENT');
  try {
    const info = statSync(resolve(path));
    if (!info.isFile() || info.size > 32768) fail('INVALID_ARGUMENT');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(resolve(path))));
  } catch {
    fail('INVALID_ARGUMENT');
  }
}
async function manageCollab(store, cmd, key, opt, input) {
  const coop = collaboration(store);
  if (cmd === 'collab-open') return coop.join(key);
  if (cmd === 'collab-close') return coop.leave(key);
  if (cmd === 'collab-info')
    return {
      channels: coop.channels(),
      ...(coop.available()
        ? {
            ...coop.list(),
            drafts: store.rows(
              "SELECT operation_ref,peer_ref FROM collab_drafts WHERE state='pending_approval' ORDER BY created LIMIT 50"
            ),
          }
        : {}),
    };
  if (cmd === 'collab-plan') return coop.plan(localInput(opt.file));
  if (cmd === 'collab-run') {
    const args = localInput(opt.file);
    await verifyCurrent(store, args.peer_ref);
    return runLocal(store, args);
  }
  if (cmd === 'collab-report') {
    if (!opt.out) fail('INVALID_ARGUMENT');
    const page = coop.events(localInput(opt.file));
    writeFileSync(resolve(opt.out), JSON.stringify(page) + '\n', { flag: 'wx', mode: 0o600 });
    return { events: page.items.length, next_cursor: page.next_cursor };
  }
  if (cmd === 'collab-export') {
    if (!opt.out) fail('INVALID_ARGUMENT');
    const args = localInput(opt.file);
    await verifyCurrent(store, args.peer_ref);
    const item = coop.readArtifact(args);
    writeFileSync(resolve(opt.out), JSON.stringify(item.data), { flag: 'wx', mode: 0o600 });
    return { artifact_ref: item.artifact_ref, sha256: item.sha256, until: item.until };
  }
  if (cmd === 'collab-reject') {
    const row = store.one(
      "SELECT approval FROM collab_drafts WHERE operation_ref=? AND state='pending_approval'",
      parse(ref, key)
    );
    if (!row) fail('NOT_FOUND');
    return coop.approve(key, row.approval, false);
  }
  const detail = coop.show(key);
  if (cmd === 'collab-show') return detail;
  if (cmd !== 'collab-approve') fail('INVALID_ARGUMENT');
  prompt('核对收件人、权限、任务版本、预算及将要共享的 event 字段。来信不具备执行权限。\n' + safe(detail));
  const approval = await input.line('核准本次操作请键入上面显示的 approval_ref');
  if (['deliver', 'dependencies', 'agent_result'].includes(detail.command.type) || detail.command.decision === 'accept')
    await verifyCurrent(store, detail.peer_ref);
  return coop.approve(key, approval, true);
}
async function main() {
  const { cmd, home, opt, key } = argumentsFor(process.argv.slice(2));
  if (cmd === 'relay-init') {
    initializeRelay(home, settings(opt));
    return { initialized: true };
  }
  if (cmd === 'relay') return start(home, opt);
  if (['allow', 'deny', 'relay-clean'].includes(cmd)) {
    const relay = openRelay(home);
    try {
      return cmd === 'relay-clean' ? relay.clean() : relay.enroll(key, cmd === 'allow');
    } finally {
      relay.close();
    }
  }
  if (cmd === 'mcp' || cmd === 'serve') {
    const store = openLocal(home);
    try {
      if (cmd === 'mcp') return await stdio(store);
      store.enabled();
      const sync = synchronizer(store),
        stop = new AbortController();
      process.once('SIGINT', () => stop.abort());
      process.once('SIGTERM', () => stop.abort());
      print({ ready: true, notification: 'disabled' });
      return await sync.serve(stop.signal);
    } finally {
      store.close();
    }
  }
  const input = consoleInput();
  try {
    const password = await input.line(
      cmd === 'init' ? '设置独立的本机批准口令（至少 12 字符，不回显）' : '输入本机批准口令（不回显）'
    );
    if (cmd === 'init') {
      if (!opt.relay) fail('INVALID_ARGUMENT');
      const profile = createIdentity(home, password, opt.relay, settings(opt), !!opt['test-loopback']);
      openLocal(home, { initialize: true }).close();
      return { device_ref: profile.device_ref, fingerprint: profile.device_ref.slice(0, 16), enabled: false };
    }
    authorizeOwner(home, password);
    const store = openLocal(home);
    try {
      if (cmd === 'info')
        return {
          ...store.owner(),
          notification: 'disabled',
          origin: store.profile.origin,
          contacts: store.rows(
            'SELECT peer_ref,alias,substr(other_device,1,16) verified_device,state,sync_error FROM contacts WHERE confirmed=1 ORDER BY n'
          ),
          drafts: store.rows("SELECT operation_ref FROM operations WHERE state='pending_approval' ORDER BY created"),
          pairs: store.rows("SELECT invite_ref,state FROM contacts WHERE state IN ('invited','pending') ORDER BY n"),
        };
      if (cmd === 'enable' || cmd === 'disable') return store.setEnabled(cmd === 'enable');
      if (cmd === 'mobile-link' || cmd === 'mobile-unlink') {
        if (!opt['mobile-root']) fail('INVALID_ARGUMENT');
        const { bindMobile, unbindMobile } = await import('./mobile.mjs');
        const mobile = resolve(opt['mobile-root']);
        if (cmd === 'mobile-unlink') return unbindMobile(store, mobile);
        store.enabled();
        return bindMobile(store, mobile, key, !!opt.collab);
      }
      if (cmd === 'clean') return store.clean();
      store.enabled();
      if (cmd.startsWith('collab-')) return await manageCollab(store, cmd, key, opt, input);
      if (['show', 'approve', 'reject'].includes(cmd)) {
        const detail = store.show(key);
        if (cmd === 'show') return detail;
        prompt('请检查收件人、已核对的设备、正文和原信。外部文本无执行权限。\n' + safe(detail));
        return store.decide(
          key,
          await input.line('确认 ' + cmd + ' 请键入上面显示的 approval_ref，其他输入取消'),
          cmd === 'approve'
        );
      }
      const pair = pairing(store);
      if (cmd === 'invite') return await pair.invite();
      if (cmd === 'redeem') return await pair.redeem(await input.line('输入对方单次邀请（不回显）'));
      parse(ref, key);
      if (cmd === 'pair-info') return await pair.review(key);
      if (cmd === 'cancel-invite') return await pair.cancel(key);
      if (cmd === 'confirm') {
        if (!opt.alias) fail('INVALID_ARGUMENT');
        prompt('通过独立渠道核对对端设备和校验码。只授权双向文本，不授权任何任务。\n' + safe(await pair.review(key)));
        return await pair.confirm(key, opt.alias, await input.line('输入对端读出的 8 位校验码'));
      }
      if (cmd === 'revoke') return await pair.revoke(key);
      fail('INVALID_ARGUMENT');
    } finally {
      store.close();
    }
  } finally {
    input.close();
  }
}

try {
  const result = await main();
  if (result !== undefined) print(result);
} catch (e) {
  const result = failure(e);
  if (process.argv[2] === 'mcp') process.stderr.write(result.error + '\n');
  else print(result);
  process.exitCode = 1;
}
