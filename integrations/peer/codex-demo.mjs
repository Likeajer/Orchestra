// Two real Codex app-servers, no personal CODEX_HOME or paid inference.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { demo, inventory, toolName } from './demo.mjs';
import { collabDemo } from './collab-demo.mjs';
const collab = process.argv.includes('--collab');

const binary = process.argv[2] || process.env.CODEX_CLI_PATH;
if (!binary) throw Error('Supply the Codex executable');
let modelRequests = 0,
  turns = 0;
const calls = [];
const guard = createServer((_req, res) => {
  modelRequests++;
  res.writeHead(403).end();
});
guard.listen(0, '127.0.0.1');
await once(guard, 'listening');
const guardAddress = guard.address();
assert.ok(guardAddress && typeof guardAddress !== 'string');
const guardPort = guardAddress.port;

async function codex(lab, name) {
  const home = lab.homes('codex-' + name);
  mkdirSync(home);
  const q = JSON.stringify;
  writeFileSync(
    join(home, 'config.toml'),
    [
      'model = "gpt-5.5"',
      'model_provider = "local_probe"',
      'sandbox_mode = "read-only"',
      'approval_policy = "never"',
      '[model_providers.local_probe]',
      'name = "No inference"',
      'wire_api = "responses"',
      'base_url = "http://127.0.0.1:' + guardPort + '/v1"',
      'supports_websockets = false',
      '[features]',
      'plugins = false',
      '[mcp_servers.orchestra_peer]',
      'command = ' + q(process.execPath),
      'args = ' + q([resolve(import.meta.dirname, 'cli.mjs'), 'mcp', '--home', lab.homes(name)]),
      'required = true',
    ].join('\n')
  );
  const env = {
    ...lab.env,
    CODEX_HOME: home,
    CODEX_SQLITE_HOME: home,
    HOME: home,
    USERPROFILE: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    LOCALAPPDATA: home,
    APPDATA: home,
    CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1',
    NO_PROXY: '127.0.0.1,localhost',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
  };
  const proc = spawn(binary, ['app-server', '--stdio'], {
    cwd: home,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const waiters = new Map();
  let seq = 0;
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const frame = JSON.parse(line);
    if (frame.method === 'turn/started') turns++;
    waiters.get(frame.id)?.(frame);
  });
  const notify = (frame) => proc.stdin.write(JSON.stringify(frame) + '\n');
  function rpc(method, params) {
    const id = ++seq;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => no(Error('Codex RPC timed out: ' + method)), 20000);
      waiters.set(id, (r) => {
        clearTimeout(timer);
        waiters.delete(id);
        if (r.error) no(Error('Codex RPC refused ' + method + ' ' + r.error.code));
        else ok(r.result);
      });
      notify({ id, method, params });
    });
  }
  async function close() {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const timeout = setTimeout(() => proc.kill(), 5000);
    const stopped = once(proc, 'exit');
    proc.stdin.end();
    await stopped;
    clearTimeout(timeout);
  }
  try {
    await rpc('initialize', {
      clientInfo: { name: 'peer-acceptance', version: '1' },
      capabilities: { experimentalApi: true },
    });
    notify({ method: 'initialized' });
    const { thread } = await rpc('thread/start', { cwd: home, threadSource: 'user', historyMode: 'paginated' });
    const threadId = thread.id,
      server = 'orchestra_peer';
    const info = await rpc('mcpServerStatus/list', { threadId, detail: 'full' });
    const names = Object.keys(info.data.find((s) => s.name === server)?.tools ?? {});
    assert.deepEqual(names.sort(), inventory(collab));
    async function call(action, args = {}, error = undefined) {
      const tool = toolName(action);
      const r = await rpc('mcpServer/tool/call', { threadId, server, tool, arguments: args });
      const packet = r.structuredContent ?? JSON.parse(r.content[0].text);
      if (error) {
        assert.equal(packet.error, error);
        return packet;
      }
      if (!packet.ok) throw Error(action + ' ' + packet.error);
      if (action === 'collab_draft')
        calls.push({ device: name, tool, operation_ref: packet.data.operation_ref, state: packet.data.state });
      if (['send', 'reply'].includes(action))
        calls.push({ device: name, tool, message_id: packet.data.message_id, state: packet.data.state });
      return packet.data;
    }
    return { tools: names.map((name) => ({ name })), call, close };
  } catch (e) {
    await close();
    throw e;
  }
}
try {
  const result = collab ? await collabDemo(codex) : await demo(codex);
  assert.equal(modelRequests, 0);
  assert.equal(turns, 0);
  if (collab) assert.ok(calls.length >= 12);
  else assert.equal(calls.length, 4);
  console.log(
    JSON.stringify(
      {
        ...result,
        case: collab ? 'P1-P2-native' : 'T10',
        version: execFileSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true }).trim(),
        method: 'mcpServer/tool/call',
        modelRequests,
        turns,
        calls,
      },
      null,
      2
    )
  );
} finally {
  guard.close();
}
