import {codeHostDigest} from './control-local.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { validateProjectPath } from './control-archive.mjs';
import { createProjectEditor } from './control-edit.mjs';
import { runTests } from './control-sandbox.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sandbox = { type: 'readOnly', networkAccess: false };
const disabledFeatures = ['shell_tool', 'unified_exec', 'shell_snapshot', 'js_repl', 'code_mode', 'code_mode_host', 'multi_agent', 'apps', 'plugins', 'hooks', 'memories', 'browser_use', 'computer_use', 'image_generation', 'skill_mcp_dependency_install'];
const fixedConfig = {
  approval_policy: 'on-request', approvals_reviewer: 'user', sandbox_mode: 'read-only', web_search: 'disabled',
  model_provider: 'openai', mcp_servers: {}, plugins: {}, notify: [], project_doc_max_bytes: 0,
  check_for_update_on_startup: false, cli_auth_credentials_store: 'file',
  'analytics.enabled': false, 'features.goals': true,
  // A model can opt into V2 even with the feature default off. Disable its native tools explicitly.
  'features.multi_agent_v2.enabled': false, 'features.multi_agent_v2.disable_native_tools': true,
  ...Object.fromEntries(disabledFeatures.map(key => [`features.${key}`, false])),
};
const inputSchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
const dynamicTools = [
  { name: 'dot_list_files', description: 'List visible project directory entries. Use a relative path, or . for the project root.', inputSchema },
  { name: 'dot_read_text', description: 'Read a small UTF-8 project text file using a relative path. Credentials and hidden files are excluded.', inputSchema },
];
const developmentTools = [
  { name: 'dot_write_text', description: 'Create or replace a permitted small UTF-8 source file using a relative path. New directories are allowed. Configuration and static materials cannot be changed.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } }, required: ['path', 'text'], additionalProperties: false } },
  { name: 'dot_run_tests', description: 'Run the fixed Node test template in an independent restricted copy of this project. Returns the actual test outcome.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];
const textExtensions = new Set(['.md', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.xml', '.html', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rs', '.go', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.sql', '.sh', '.ps1', '.bat', '.cmd', '.ini', '.cfg', '.csv']);
const denyName = /(?:^\.|credential|secret|password|passwd|token|api[-_]?key|private[-_]?key|^auth(?:[._-]|$)|^id_(?:rsa|ed25519)|^node_modules$)/i;
const MAX_READ = 32 * 1024;
const MAX_REPLY = 12_000;

function ensure(condition, reason) {
  if (!condition) throw reasonError(reason);
}

function reasonError(reason) { return Object.assign(new Error(reason), { dotReason: reason }); }

function failureReason(error, fallback) {
  return error?.dotReason ?? fallback;
}

// The fixed sandbox produces real test stdout, which can still contain user
// test strings and native stack paths. Retain the outcome and relative TAP
// evidence while stripping common credential material and absolute paths.
export function sanitizedTestResult(result) {
  const output = result.output
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0e-\x1f\x7f]/g, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi, '[redacted key]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/g, '[redacted credential]')
    .replace(/\bBearer\s+[A-Za-z0-9_.~+\/-]{8,}/gi, 'Bearer [redacted credential]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|secret)\s*["']?\s*[:=]\s*["']?)[^"'\r\n\s,;]{8,}/gi, '$1[redacted credential]')
    .replace(/file:\/\/[^\r\n\s"'<>)]*/gi, '[redacted path]')
    .replace(/(?:\\\\\?\\)?[A-Za-z]:[\\/][^\r\n"'<>|)]*/g, '[redacted path]')
    .replace(/\\\\[^\r\n"'<>|)]*/g, '[redacted path]');
  return { passed: result.passed, exitCode: result.exitCode, output };
}

function canonical(directory) {
  ensure(typeof directory === 'string' && path.isAbsolute(directory), 'absolute_path_required');
  const resolved = realpathSync.native(directory);
  ensure(statSync(resolved).isDirectory(), 'directory_required');
  return resolved;
}

function inside(root, entry) {
  const relative = path.relative(root, entry);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Rust canonicalizes a resumed Windows rollout using the extended-length
// drive namespace. Normalize this ordinary filesystem form before comparing;
// device namespace paths remain ineligible.
function nativePath(value) {
  if (process.platform !== 'win32' || typeof value !== 'string') return value;
  if (/^\\\\\?\\[A-Za-z]:\\/.test(value)) return value.slice(4);
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  return value;
}

function samePath(first, second) {
  return typeof first === 'string' && typeof second === 'string' && path.relative(nativePath(first), nativePath(second)) === '';
}

// The caller owns the exclusive dedicated-home lease. Never inherit a login,
// proxy configuration, plugin path, default CODEX_HOME or arbitrary CLI flags.
function isolatedEnv(home,proxyPort) {
  const env = {};
  if(proxyPort){
    env.HTTP_PROXY=env.HTTPS_PROXY='http://127.0.0.1:'+proxyPort;
    env.NO_PROXY='localhost,127.0.0.1,::1';
  }
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, CODEX_HOME: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMP: home, TEMP: home, TMPDIR: home, CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' };
}

// A dedicated home may contain its own native auth/session files. Configuration
// is supplied exclusively by this adapter; profile/config overrides fail closed.
function checkHome(home) {
  const originalHomes = [path.join(homedir(), '.codex'), process.env.CODEX_HOME].filter(Boolean);
  for (const original of originalHomes) {
    if (existsSync(original)) ensure(!inside(realpathSync.native(original), home), 'dedicated_home_required');
  }
  ensure(!samePath(home, path.parse(home).root) && !samePath(home, homedir()), 'dedicated_home_required');
  for (const name of readdirSync(home)) {
    const entry = path.join(home, name);
    ensure(!lstatSync(entry).isSymbolicLink(), 'home_symlink_denied');
    ensure(!/\.toml$/i.test(name), 'dedicated_config_forbidden');
  }
}

function cliArgs(codeHost) {
  // Values here are compile-time primitives, empty arrays or empty TOML tables.
  return Object.entries({...fixedConfig,'features.code_mode_host':codeHost}).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
}

function safeProjectPath(root, name, development, directory) {
  ensure(typeof name === 'string' && name.length <= 500, 'invalid_path');
  if (name === '.') return root;
  const parts = development ? validateProjectPath(name, { directory, staticMaterial: true }).split('/') : name.split(/[\\/]/);
  ensure(parts.every(part => part && part !== '.' && part !== '..' && (development ? !part.normalize('NFKC').startsWith('.') : !denyName.test(part)) && !/[:\x00-\x1f]|[. ]$/.test(part)), 'path_denied');
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    ensure(!lstatSync(current).isSymbolicLink(), 'link_denied');
  }
  const actual = realpathSync.native(current);
  ensure(inside(root, actual) && samePath(actual, current), 'path_denied');
  return actual;
}

function projectTool(root, tool, args, development = false) {
  ensure(args && Object.keys(args).length === 1 && Object.hasOwn(args, 'path'), 'invalid_tool_arguments');
  ensure(samePath(realpathSync.native(root), root), 'path_denied');
  const entry = safeProjectPath(root, args.path, development, tool === 'dot_list_files');
  if (tool === 'dot_list_files') {
    const entries = readdirSync(entry, { withFileTypes: true })
      .filter(item => {
        if (item.isSymbolicLink() || !item.isDirectory() && !item.isFile()) return false;
        if (!development) return !denyName.test(item.name) && (item.isDirectory() || textExtensions.has(path.extname(item.name).toLowerCase()));
        if (item.name.normalize('NFKC').startsWith('.')) return false;
        try { validateProjectPath(args.path === '.' ? item.name : `${args.path}/${item.name}`, { directory: item.isDirectory(), staticMaterial: true }); return true; }
        catch { return false; }
      })
      .slice(0, 200).map(item => ({ name: item.name, directory: item.isDirectory() }));
    return JSON.stringify(entries).slice(0, MAX_READ);
  }
  ensure(tool === 'dot_read_text' && (development ? !['.pdf', '.png'].includes(path.extname(entry.normalize('NFKC')).toLowerCase()) : textExtensions.has(path.extname(entry).toLowerCase())), 'tool_denied');
  const fd = openSync(entry, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd, { bigint: true });
    ensure(info.isFile() && info.nlink === 1n && info.size <= BigInt(MAX_READ), 'file_denied');
    const current = lstatSync(entry, { bigint: true });
    // Windows path stats can report device 0 even for an NTFS file handle.
    ensure(!current.isSymbolicLink() && (!current.dev || current.dev === info.dev) && current.ino === info.ino && samePath(realpathSync.native(entry), entry), 'file_denied');
    const buffer = Buffer.alloc(MAX_READ + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    ensure(size <= MAX_READ && !buffer.subarray(0, size).includes(0), 'file_denied');
    const result = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    // Reject common embedded credential material even in otherwise visible files.
    ensure(!/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b|(?:api[_-]?key|access[_-]?token|password|secret)\s*["']?\s*[:=]\s*["'][^"'\r\n]{8,}/i.test(result), 'credential_content_denied');
    return result;
  } finally { closeSync(fd); }
}

function permissionCheck(result, cwd) {
  ensure(result?.approvalPolicy === 'on-request' && result?.approvalsReviewer === 'user' && result?.sandbox?.type === 'readOnly' && result.sandbox.networkAccess === false && samePath(result.cwd, cwd), 'native_permission_mismatch');
}

// A restore requires a persisted terminal turn and the home lease. Control
// commands must also match the currently owned operation, thread and turn.
export function createCodexHost({ command, home, requestTimeoutMs = 30_000, turnTimeoutMs = 30 * 60_000, loopbackResponsesUrl,
  codeHost=false,proxyPort=0 }) {
  ensure(Number.isInteger(proxyPort)&&proxyPort>=0&&proxyPort<=65535,'invalid_local_proxy');
  if(codeHost){
    // Code-mode-only models require the official V8 tool router. This does
    // not grant it a local environment, shell, plugins, or extra native tools.
    const helper=path.join(path.dirname(command),'codex-code-mode-host.exe');
    ensure(createHash('sha256').update(readFileSync(helper)).digest('hex')===codeHostDigest,'unverified_code_host');
  }
  home = canonical(home);
  checkHome(home);
  ensure(Number.isSafeInteger(requestTimeoutMs) && requestTimeoutMs > 0 && Number.isSafeInteger(turnTimeoutMs) && turnTimeoutMs > 0, 'invalid_timeout');
  // The native integration fixture can only direct the built-in provider to a
  // loopback endpoint. Ordinary execution inherits no endpoint override.
  ensure(loopbackResponsesUrl === undefined || /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(loopbackResponsesUrl), 'invalid_fixture_endpoint');
  const [executable, ...trustedArgs] = Array.isArray(command) ? command : [command];
  ensure(typeof executable === 'string' && path.isAbsolute(executable), 'absolute_executable_required');
  const pending = new Map();
  const owned = new Map(); // Native IDs created or safely restored by this host.
  let child, starting, childExit, stopped = false, sequence = 0, active = null;

  // A resumed native thread restores its dynamic tool catalog from history.
  // Keep a separate durable mode record so an ordinary read-only thread can
  // never become a development thread simply because a new caller asks.
  function modeRecord(threadId) { return path.join(home, `dot-development-${threadId}.json`); }
  function recordDevelopment(threadId, cwd, editor) {
    const fd = openSync(modeRecord(threadId), 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ threadId, cwd, rootIdentity: editor.rootIdentity, testTemplate: 'node-test' }));
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  function readDevelopment(threadId) {
    const file = modeRecord(threadId);
    if (!existsSync(file)) return null;
    const info = lstatSync(file, { bigint: true });
    ensure(info.isFile() && !info.isSymbolicLink() && info.nlink === 1n && info.size <= 4096n && samePath(realpathSync.native(file), file), 'invalid_development_binding');
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = fstatSync(fd, { bigint: true });
      ensure(info.ino === actual.ino && (!info.dev || info.dev === actual.dev) && actual.nlink === 1n && actual.isFile() && actual.size === info.size, 'invalid_development_binding');
      const bytes = Buffer.alloc(4097);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      ensure(BigInt(length) === info.size, 'invalid_development_binding');
      const value = JSON.parse(bytes.subarray(0, length).toString('utf8'));
      ensure(value?.threadId === threadId && value.testTemplate === 'node-test' && typeof value.rootIdentity === 'string' && typeof value.cwd === 'string', 'invalid_development_binding');
      return value;
    } finally { closeSync(fd); }
  }

  function terminate(reason) {
    if (stopped) return;
    stopped = true;
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(reasonError(reason)); }
    pending.clear();
    active?.finish('unknown', reason);
    child?.kill();
  }

  function send(message) {
    ensure(child && !stopped && !child.stdin.destroyed, 'host_disconnected');
    child.stdin.write(`${JSON.stringify(message)}\n`, error => { if (error) terminate('host_disconnected'); });
  }

  function rpc(method, params, control=false) {
    if (stopped) return Promise.reject(reasonError('host_disconnected'));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        if(!control)return terminate('rpc_timeout');
        // A lost control response must not kill a running turn.
        pending.delete(id);reject(reasonError('delivery_unconfirmed'));
      },control?6000:requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { send({ id, method, params }); } catch { terminate('host_disconnected'); }
    });
  }

  function answerRequest(message) {
    const { method, params, id } = message;
    if (active?.dispatched && !active.turnId && params?.threadId === active.threadId && active.buffer.length < 256) {
      active.buffer.push(message);
      return;
    }
    const sameTurn = active && !active.finished && active.dispatched && active.turnId && params?.threadId === active.threadId && params?.turnId === active.turnId;
    let result;
    if (method === 'item/tool/call') {
      const denied = { success: false, contentItems: [{ type: 'inputText', text: 'Project tool denied.' }] };
      if (!sameTurn || params.namespace) { send({ id, result: denied }); return; }
      const operation = active;
      operation.toolPending++;
      const name=[...dynamicTools,...developmentTools].some(t=>t.name===params.tool)?params.tool:'unsupported';
      operation.progress?.(name,'started');
      // All project operations run in request order. A test can never race a
      // write from the same turn, nor authorize work from a different turn.
      operation.toolChain = operation.toolChain.then(async () => {
        let reply = denied;
        try {
          ensure(active === operation && !operation.finished && !operation.interrupting && !stopped, 'turn_not_active');
          operation.beforeSubmit?.();
          let output;
          if (params.tool === 'dot_write_text' && operation.editor) {
            const args = params.arguments;
            ensure(args && !Array.isArray(args) && Object.keys(args).sort().join(',') === 'path,text', 'invalid_tool_arguments');
            const relative = operation.editor.write(args.path, args.text, operation.beforeSubmit);
            try { operation.development.onWrite(relative); } catch { terminate('development_receipt_failed'); return; }
            output = JSON.stringify({ written: relative });
          } else if (params.tool === 'dot_run_tests' && operation.editor) {
            const args = params.arguments;
            ensure(args && !Array.isArray(args) && Object.keys(args).length === 0 && operation.tests < 5, 'invalid_test_request');
            operation.editor.assertRoot();
            operation.beforeSubmit?.();
            operation.tests++;
            const outcome = sanitizedTestResult(await runTests(operation.cwd, 'node-test'));
            try { operation.development.onTest(outcome); } catch { terminate('development_receipt_failed'); return; }
            output = JSON.stringify({ ...outcome, output: outcome.output.slice(0, MAX_REPLY) });
          } else {
            output = projectTool(operation.cwd, params.tool, params.arguments, Boolean(operation.editor));
          }
          operation.beforeSubmit?.();
          ensure(active === operation && !operation.finished && !stopped, 'turn_not_active');
          reply = { success: true, contentItems: [{ type: 'inputText', text: output }] };
        } catch { /* Refusals contain neither paths nor file contents. */ }
        operation.progress?.(name,reply.success?'completed':'refused');
        if (!stopped && !operation.finished) send({ id, result: reply });
      }).catch(() => terminate('tool_response_failed')).finally(() => { operation.toolPending--; });
      return;
    } else if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
      if (sameTurn) active.emit('awaiting_approval', { reason: 'permission_denied', approval: 'denied' });
      result = { decision: 'decline' };
    } else if (method === 'item/permissions/requestApproval') {
      if (sameTurn) active.emit('awaiting_approval', { reason: 'permission_denied', approval: 'denied' });
      result = { permissions: {}, scope: 'turn' };
    } else {
      if (sameTurn) active.emit('awaiting_approval', { reason: 'unsupported_request_denied', approval: 'denied' });
      send({ id, error: { code: -32601, message: 'Request denied by Dot read-only policy' } });
      return;
    }
    send({ id, result });
  }

  function notification(message) {
    const operation = active;
    const { method, params } = message;
    if (!operation || params?.threadId !== operation.threadId) return;
    if (!operation.turnId) {
      if (operation.dispatched && ['turn/started', 'item/completed', 'turn/completed'].includes(method) && operation.buffer.length < 256) operation.buffer.push(message);
      return;
    }
    const turnId = params.turn?.id ?? params.turnId;
    if (turnId !== operation.turnId) return;
    if (method === 'turn/started' && params.turn.status === 'inProgress') operation.markStarted();
    if (method === 'item/completed' && params.item?.type === 'agentMessage' && !['commentary', 'partial_answer'].includes(params.item.phase) && typeof params.item.text === 'string') {
      operation.resultText = params.item.text;
    }
    if (method === 'turn/completed') {
      // An isolated test may still be draining. Wait for the tool chain before
      // reusing this host, but fence new work at the native interruption event.
      if(params.turn.status==='interrupted'){operation.finish('interrupted');return}
      if (operation.toolPending) { terminate('turn_completed_with_pending_tool'); return; }
      if (params.turn.status === 'completed') operation.finish('completed');
      else if (params.turn.status==='failed') operation.finish('failed', 'turn_failed');
      else operation.finish('unknown', 'unexpected_turn_status');
    }
  }

  function receive(line) {
    try {
      const message = JSON.parse(line);
      if (message.method && Object.hasOwn(message, 'id')) {
        answerRequest(message);
      } else if (message.method) notification(message);
      else if (pending.has(message.id)) {
        const { resolve, reject, timer } = pending.get(message.id);
        pending.delete(message.id); clearTimeout(timer);
        if (message.error) reject(reasonError('native_rpc_rejected'));
        else resolve(message.result);
      }
    } catch { terminate('invalid_host_protocol'); }
  }

  async function start() {
    ensure(!stopped, 'host_disconnected');
    if (!starting) starting = (async () => {
      const fixtureArgs = loopbackResponsesUrl ? ['-c', `openai_base_url=${JSON.stringify(loopbackResponsesUrl)}`] : [];
      child = spawn(executable, [...trustedArgs, 'app-server', '--listen', 'stdio://', '--strict-config', ...cliArgs(codeHost), ...fixtureArgs],
        { cwd: home, env: isolatedEnv(home,proxyPort), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      childExit = new Promise(resolve => child.once('close', resolve));
      child.on('error', () => terminate('host_disconnected'));
      child.on('exit', () => terminate('host_disconnected'));
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', receive);
      await rpc('initialize', { clientInfo: { name: 'orchestra_dot_readonly', version: '1.0.0' }, capabilities: { experimentalApi: true } });
      send({ method: 'initialized' });
    })().catch(error => { terminate('host_start_failed'); throw error; });
    await starting;
  }

  async function checkConfig(cwd) {
    const { config, layers } = await rpc('config/read', { cwd, includeLayers: true });
    ensure(config?.sandbox_mode === 'read-only' && config.approval_policy === 'on-request' && config.approvals_reviewer === 'user' && config.web_search === 'disabled' && config.model_provider === 'openai', 'native_config_mismatch');
    ensure((config.openai_base_url ?? undefined) === loopbackResponsesUrl, 'native_endpoint_mismatch');
    ensure(disabledFeatures.every(key => config.features?.[key] === (codeHost&&key==='code_mode_host')), 'native_features_mismatch');
    ensure(config.features.multi_agent_v2?.disable_native_tools === true, 'native_delegation_not_restricted');
    ensure(Object.keys(config.mcp_servers ?? {}).length === 0 && Object.keys(config.plugins ?? {}).length === 0 && (config.notify ?? []).length === 0, 'external_tools_denied');
    ensure(Array.isArray(layers) && layers.every(layer => layer.disabledReason || ['sessionFlags', 'packagedDefaults'].includes(layer.name?.type) || Object.keys(layer.config ?? {}).length === 0), 'external_config_denied');
    // Verify independent local authentication without opening the credential
    // file ourselves or requesting a token refresh. Native account metadata
    // remains private to this adapter.
    const authFile = path.join(home, 'auth.json');
    ensure(existsSync(authFile), 'dedicated_auth_missing');
    const auth = lstatSync(authFile);
    ensure(auth.isFile() && !auth.isSymbolicLink() && auth.nlink === 1 && samePath(realpathSync.native(authFile), authFile), 'dedicated_auth_invalid');
    const { account } = await rpc('account/read', { refreshToken: false });
    ensure(['apiKey', 'chatgpt'].includes(account?.type), 'dedicated_auth_unavailable');
    ensure(!loopbackResponsesUrl || account.type === 'apiKey', 'fixture_auth_invalid');
  }

  function verifyThread(thread, cwd, id) {
    ensure(thread && UUID.test(thread.id) && (!id || thread.id === id) && samePath(thread.cwd, cwd), 'thread_identity_mismatch');
    ensure(!thread.ephemeral && !thread.archived && thread.originator === 'orchestra_dot_readonly' && thread.sessionId === thread.id && !thread.parentThreadId && !thread.forkedFromId && !thread.attachedToThreadId, 'thread_identity_mismatch');
    if (thread.path) {
      const sessions = path.join(home, 'sessions');
      const rollout = nativePath(thread.path);
      ensure(path.isAbsolute(rollout) && inside(sessions, rollout), 'thread_rollout_outside_home');
      ensure(path.basename(rollout).endsWith(`${thread.id}.jsonl`), 'thread_rollout_name_mismatch');
      // New native threads reserve a rollout path before the first message
      // materializes it. A previously persisted thread must already exist.
      if (id || existsSync(rollout)) {
        ensure(samePath(realpathSync.native(rollout), rollout), 'thread_rollout_canonical_mismatch');
      } else {
        let ancestor = path.dirname(rollout);
        while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
        ensure(inside(home, ancestor) && samePath(realpathSync.native(ancestor), ancestor), 'thread_rollout_mismatch');
      }
    }
  }

  function checkedCwd(cwd) {
    cwd = canonical(cwd);
    ensure(!inside(cwd, home) && !inside(home, cwd), 'project_home_overlap');
    return cwd;
  }

  async function eligibility({ cwd, threadId, restore, lastTurnId, lastStatus='completed', editor, expectedDevelopment }) {
    if (!threadId) return { cwd, threadId: null, state: 'idle' };
    ensure(UUID.test(threadId), 'invalid_thread_id');
    const owner = owned.get(threadId);
    ensure(owner || (restore === true && UUID.test(lastTurnId)), 'thread_not_registered');
    if (owner) ensure(samePath(owner.cwd, cwd) && !owner.uncertain, 'thread_identity_mismatch');
    if (expectedDevelopment !== undefined) {
      const record = readDevelopment(threadId);
      ensure(Boolean(record) === expectedDevelopment && (!owner || owner.development === expectedDevelopment), 'thread_development_mode_mismatch');
      if (record) ensure(samePath(record.cwd, cwd) && record.rootIdentity === editor.rootIdentity, 'invalid_development_binding');
    }
    await start();
    const { thread } = await rpc('thread/read', { threadId, includeTurns: false });
    verifyThread(thread, cwd, threadId);
    const expected = owner ? 'idle' : 'notLoaded';
    ensure(thread.status?.type === expected && (owner || thread.path), 'thread_not_idle');
    const { goal } = await rpc('thread/goal/get', { threadId });
    ensure(goal === null, 'thread_goal_present');
    const { data } = await rpc('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc' });
    const previous = owner?.lastTurnId ?? lastTurnId;
    ensure(previous && data?.length === 1 && data[0].id === previous && data[0].status === lastStatus && ['completed','interrupted'].includes(lastStatus), 'last_turn_mismatch');
    return { cwd, threadId, state: 'idle' };
  }

  async function inspect(request) {
    try {
      const cwd = checkedCwd(request.cwd);
      if (stopped) return { cwd, threadId: request.threadId ?? null, state: 'unavailable', reason: 'host_disconnected' };
      if (active) return { cwd, threadId: request.threadId ?? null, state: 'busy' };
      await start();
      await checkConfig(cwd);
      return await eligibility({ ...request, cwd });
    } catch (error) {
      return { cwd: request.cwd, threadId: request.threadId ?? null, state: 'unavailable', reason: failureReason(error, 'target_not_eligible') };
    }
  }

  async function run(request, onEvent = () => {}) {
    ensure(!active, 'host_busy');
    let complete;
    const final = new Promise(resolve => { complete = resolve; });
    // Reserve the adapter before any async eligibility/config check. A delivery
    // is never repeated merely because an acknowledgement was lost.
    const operation = {
      operationId:request.operationId,threadId: request.threadId ?? null, cwd: null, turnId: null, buffer: [], dispatched: false,
      resultText: '', started: false, finished: false, eventChain: Promise.resolve(), toolChain: Promise.resolve(), toolPending: 0, tests: 0,
      beforeSubmit: request.beforeSubmit, progress:request.progress,
      emit(state, extra = {}) {
        const event = { operationId: request.operationId, state, threadId: this.threadId, ...(this.turnId ? { turnId: this.turnId } : {}), ...extra };
        this.eventChain = this.eventChain.then(() => onEvent(event));
        // A failed durable event sink makes the operation outcome uncertain.
        // Stop the host so a later request cannot silently overtake it.
        this.eventChain.catch(() => terminate('event_delivery_failed'));
        return event;
      },
      markStarted() { if (!this.started && !this.finished) { this.started = true; this.emit('started'); } },
      finish(state, reason) {
        if (this.finished) return;
        this.finished = true;
        clearTimeout(this.timer);
        const owner = owned.get(this.threadId);
        if (owner) {
          if (state === 'completed'||state==='interrupted') owner.lastTurnId = this.turnId;
          else if (this.dispatched) owner.uncertain = true;
        }
        const event = this.emit(state, { ...(reason ? { reason } : {}), ...(state === 'completed' ? { resultText: this.resultText } : {}) });
        Promise.all([this.eventChain, this.toolChain]).then(() => complete(event), () => complete({ ...event, state: 'unknown', reason: 'event_delivery_failed' }));
      },
    };
    active = operation;
    try {
      operation.cwd = checkedCwd(request.cwd);
      ensure(typeof request.operationId === 'string' && request.operationId.length > 0 && request.operationId.length <= 200, 'invalid_operation_id');
      ensure(typeof request.text === 'string' && request.text.trim() && request.text.length <= 32_000, 'invalid_input');
      if (request.development !== undefined) {
        const development = request.development;
        ensure(development && development.testTemplate === 'node-test' && typeof development.onWrite === 'function' && typeof development.onTest === 'function' && typeof request.beforeSubmit === 'function', 'invalid_development_request');
        operation.development = development;
        operation.editor = createProjectEditor(operation.cwd);
      }
      await start();
      await checkConfig(operation.cwd);
      await eligibility({ ...request, cwd: operation.cwd, editor: operation.editor, expectedDevelopment: Boolean(operation.editor) });
      if (!owned.has(operation.threadId)) {
        request.beforeSubmit?.(); // A grant may have expired during the native checks.
        const restoring = Boolean(operation.threadId);
        // The server needs goals enabled for thread/goal/get. Individual control
        // turns cannot create goals or let the model start a continuation.
        const params = { cwd: operation.cwd, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
          config: { 'features.goals': false } };
        const response = restoring
          ? await rpc('thread/resume', { ...params, threadId: operation.threadId, excludeTurns: true })
          : await rpc('thread/start', { ...params, environments: [], ephemeral: false, dynamicTools: operation.editor ? [...dynamicTools, ...developmentTools] : dynamicTools, historyMode: 'legacy' });
        permissionCheck(response, operation.cwd);
        verifyThread(response.thread, operation.cwd, operation.threadId);
        ensure(response.thread.status?.type === 'idle', 'thread_not_idle');
        let thread = response.thread;
        if (restoring) {
          // Resume restores the default local environment and has no
          // environments parameter. Clear it through the native settings API
          // before accepting the binding or sending a turn.
          ensure(Array.isArray(thread.environments) && thread.environments.every(env => env.environmentId === 'local' && samePath(env.cwd, operation.cwd)), 'native_thread_not_restricted');
          await rpc('thread/settings/update', { threadId: operation.threadId, environments: [], sandboxPolicy: sandbox, approvalPolicy: 'on-request', approvalsReviewer: 'user' });
          ({ thread } = await rpc('thread/read', { threadId: operation.threadId, includeTurns: false }));
          verifyThread(thread, operation.cwd, operation.threadId);
        }
        ensure(thread.status?.type === 'idle' && Array.isArray(thread.environments) && thread.environments.length === 0, 'native_thread_not_restricted');
        operation.threadId = response.thread.id;
        if (operation.editor && !restoring) recordDevelopment(operation.threadId, operation.cwd, operation.editor);
        owned.set(operation.threadId, { cwd: operation.cwd, lastTurnId: request.lastTurnId, development: Boolean(operation.editor) });
        operation.emit('bound');
        await operation.eventChain;
      }
      ensure(!operation.finished && !stopped, 'host_disconnected');
      request.beforeSubmit?.();
      operation.dispatched = true;
      operation.timer = setTimeout(() => terminate('turn_timeout'), turnTimeoutMs);
      const response = await rpc('turn/start', { threadId: operation.threadId, input: [{ type: 'text', text: request.text, textElements: [] }], cwd: operation.cwd, sandboxPolicy: sandbox, approvalPolicy: 'on-request', approvalsReviewer: 'user', environments: [] });
      ensure(UUID.test(response?.turn?.id), 'invalid_turn_id');
      operation.turnId = response.turn.id;
      operation.emit('delivered');
      for (const message of operation.buffer) {
        if (Object.hasOwn(message, 'id')) answerRequest(message);
        else notification(message);
      }
      operation.buffer.length = 0;
      if(response.turn.status==='interrupted')operation.finish('interrupted');
      else if (response.turn.status === 'failed') operation.finish('failed','turn_failed');
    } catch (error) {
      operation.finish(operation.dispatched ? 'unknown' : 'failed', operation.dispatched ? 'delivery_unconfirmed' : failureReason(error, 'target_or_host_rejected'));
    }
    const event = await final;
    active = null;
    return event;
  }

  async function close() { terminate('host_closed'); await childExit; await active?.toolChain; }
  // The acknowledgement is distinct from turn/completed(status=interrupted).
  async function direct({operationId,threadId,turnId,command,message,beforeSubmit}){
    const op=active;
    if(!op||op.finished||op.interrupting||!op.started||op.operationId!==operationId||
      !turnId||op.turnId!==turnId||op.threadId!==threadId||!owned.has(threadId))throw reasonError('stale_turn');
    beforeSubmit();
    if(command==='steer'){
      const reply=await rpc('turn/steer',{threadId,expectedTurnId:turnId,input:[{type:'text',text:message,textElements:[]}]},true);
      ensure(reply.turnId===turnId,'delivery_unconfirmed');
      return;
    }
    ensure(command==='interrupt','unsupported_request');
    op.interrupting=true;
    try{await rpc('turn/interrupt',{threadId,turnId},true)}
    catch(e){if(e.dotReason==='native_rpc_rejected')op.interrupting=false;throw e}
  }
  return { inspect, run, close, direct, status:()=>stopped?'disconnected':active?'busy':child?'connected':'on_demand' };
}
