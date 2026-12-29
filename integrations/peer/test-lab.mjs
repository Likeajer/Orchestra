// Owner-controlled devices, real stores and a virtual clock. The process demo covers real sockets.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createIdentity, deviceKey, id, token } from './common.mjs';
import { initializeRelay, openRelay } from './relay.mjs';
import { openLocal } from './local.mjs';
import { callPeer } from './contract.mjs';
import { pairing, synchronizer } from './sync.mjs';

export function lab(t, settings = {}, atRelay = settings) {
  let now = Date.now();
  const root = mkdtempSync(join(tmpdir(), 'orchestra-unit-'));
  const clock = () => now;
  const target = join(root, 'relay');
  initializeRelay(target, atRelay);
  const relay = openRelay(target, clock);
  const stores = [];
  t.after(() => {
    stores.forEach((s) => s.close());
    relay.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 8 });
  });
  function node(name) {
    const home = join(root, name);
    const profile = createIdentity(home, token(), 'http://127.0.0.1:1', { poll_ms: 100, ...settings }, true);
    const store = openLocal(home, { initialize: true, clock });
    stores.push(store);
    store.setEnabled(true);
    const secret = deviceKey(home, profile);
    relay.enroll(profile.device_ref, true);
    const request = async (action, args = {}) => relay.handle(secret, { version: 1, action, ...args });
    const pair = pairing(store, request);
    const worker = synchronizer(store, request);
    function call(action, args = {}, error) {
      const result = callPeer(store, 'orchestra_peer_' + action, args);
      if (error) {
        assert.equal(result.error, error);
        return result;
      }
      assert.equal(result.ok, true, action + ' ' + result.error);
      return result.data;
    }
    function draft(peer, text = 'hello', request_id = id()) {
      return call('send', { peer_ref: peer.peer_ref, text, request_id, dry_run: false });
    }
    function approve(op) {
      return store.decide(op.operation_ref, store.show(op.operation_ref).approval_ref, true);
    }
    const status = (op) => call('status', { operation_ref: op.operation_ref });
    return { home, profile, store, secret, request, pair, worker, call, draft, approve, status };
  }
  const a = node('a'),
    b = node('b'),
    c = node('c');
  async function link(first = a, second = b, alias = 'peer') {
    const i = await first.pair.invite();
    const r = await second.pair.redeem(i.ticket);
    await second.pair.confirm(i.invite_ref, 'other', r.check_code);
    await first.pair.confirm(i.invite_ref, alias, r.check_code);
    await second.pair.review(i.invite_ref);
    return [first, second].map((n) => n.store.find('invite_ref', i.invite_ref));
  }
  return {
    a,
    b,
    c,
    relay,
    root,
    target,
    node,
    link,
    clock,
    advance: (ms) => {
      now += ms;
    },
  };
}
