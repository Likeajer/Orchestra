// The standalone transport has no Manager dependencies or access to the user's model credentials.
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

class JsonRpcProcess {
  constructor(child, timeout) {
    this.child = child;
    this.closed = new Promise((resolve) => child.once('close', resolve));
    this.timeout = timeout;
    this.sequence = 0;
    this.pending = new Map();
    const unavailable = () => {
      for (const cb of this.pending.values()) cb({ error: { code: 'UNAVAILABLE' } });
    };
    child.on('error', unavailable);
    child.once('close', unavailable);
    child.stdin.on('error', unavailable);
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const frame = JSON.parse(line);
        if (!frame.method) this.pending.get(frame.id)?.(frame);
      } catch {
        unavailable();
      }
    });
  }
  request(method, params) {
    const id = ++this.sequence;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        no(Error('Host timeout'));
      }, this.timeout);
      this.pending.set(id, (result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (result.error) no(Error('Host refused request'));
        else ok(result.result);
      });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ method, params }) + '\n');
  }
  async close() {
    this.child.stdin.end();
    const fallback = setTimeout(() => this.child.kill(), 3000).unref();
    try { await this.closed; } finally { clearTimeout(fallback); }
  }
}
/** A separate local control connection restricted to reading and appending native input. */
export async function connectDesktopQueueRpc(options) {
  // The Host locates existing materialized rollouts through SQLite. Never let an
  // empty control profile acquire the state backfill lease for a live store.
  const state = new DatabaseSync(join(options.home, 'state_5.sqlite'), { readOnly: true });
  try {
    if (state.prepare('SELECT status FROM backfill_state WHERE id = 1').get()?.status !== 'complete') {
      throw new Error('DESKTOP_QUEUE_INDEX_NOT_READY');
    }
  } finally {
    state.close();
  }
  const profile = mkdtempSync(join(tmpdir(), 'orchestra-dot-queue-'));
  const cleanProfile = () => {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      /* The isolated empty profile has no user data. */
    }
  };
  // Use the explicit SQLite authority without loading the Desktop user's auth,
  // MCP configuration, plugins, environment overrides or repository configuration.
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, {
    CODEX_HOME: profile,
    CODEX_SQLITE_HOME: options.home,
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: profile,
    LOCALAPPDATA: profile,
    TEMP: profile,
    TMP: profile,
    TMPDIR: profile,
    CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
  });
  const config = {
    sandbox_mode: 'read-only',
    approval_policy: 'on-request',
    approvals_reviewer: 'user',
    web_search: 'disabled',
    model_provider: 'openai',
    openai_base_url: 'http://127.0.0.1:1/v1',
    chatgpt_base_url: 'http://127.0.0.1:1/backend-api',
    mcp_servers: {},
    plugins: {},
    notify: [],
    project_doc_max_bytes: 0,
    check_for_update_on_startup: false,
    cli_auth_credentials_store: 'file',
    'analytics.enabled': false,
    'otel.exporter': 'none',
    'otel.trace_exporter': 'none',
    'otel.metrics_exporter': 'none',
    'features.goals': true,
    ...Object.fromEntries(
      [
        'shell_tool',
        'unified_exec',
        'shell_snapshot',
        'js_repl',
        'code_mode',
        'code_mode_host',
        'multi_agent',
        'multi_agent_v2',
        'apps',
        'plugins',
        'hooks',
        'memories',
        'browser_use',
        'computer_use',
        'image_generation',
        'skill_mcp_dependency_install',
      ].map((key) => [`features.${key}`, false])
    ),
  };
  const args = [
    'app-server',
    '--listen',
    'stdio://',
    '--strict-config',
    ...Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]),
  ];
  const child = spawn(options.command, args, {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: profile,
    env,
  });
  child.once('close', cleanProfile);
  child.stderr.resume();
  const rpc = new JsonRpcProcess(child, 15_000);
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'orchestra-dot-queue', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    rpc.notify('initialized', {});
    return {
      request(method, params) {
        if (
          !['thread/list', 'thread/goal/get', 'thread/queue/list', 'thread/queue/add', 'thread/turns/list'].includes(
            method
          )
        ) {
          throw new Error('DESKTOP_QUEUE_RPC_DENIED');
        }
        return rpc.request(method, params);
      },
      close() {
        return rpc.close();
      },
    };
  } catch (error) {
    await rpc.close();
    throw error;
  }
}
