// Shared local storage conventions. The relay never imports a task executor or a Desktop adapter.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';

export const id = () => randomBytes(16).toString('hex');
export const token = () => randomBytes(32).toString('hex');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const ref = z.string().regex(/^[a-f0-9]{32}$/);
export const credential = z.string().regex(/^[a-f0-9]{64}$/);
export const time = z.int().positive();
export const alias = z
  .string()
  .min(1)
  .max(60)
  .refine((s) => s.isWellFormed() && s === s.trim() && !/[\p{Cc}\p{Cf}]/u.test(s));
export const prose = z
  .string()
  .min(1)
  .max(32768)
  .refine((s) => s.isWellFormed() && s.trim() !== '' && !/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(s));
export const requestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/);
export const day = 86400000;
// UI labels distinguish a human-verified device from an account or a server-side revocation.
export const verifiedDevice = '已核对的设备';
export const pendingRevocation = '本机已停用，远端撤销待同步';
export const limitsSchema = z.strictObject({
  max_bytes: z.int().min(1).max(32768).default(8192),
  max_pending: z.int().min(1).max(50000).default(200),
  per_minute: z.int().min(1).max(10000).default(30),
  max_db_mib: z.int().min(2).max(32768).default(128),
  retention_ms: z
    .int()
    .min(1000)
    .max(3 * day)
    .default(3 * day),
  history_days: z.int().min(1).max(3650).default(30),
  invite_ms: z.int().min(1000).max(600000).default(600000),
  poll_ms: z.int().min(100).max(60000).default(3000),
  retry_max_ms: z.int().min(1000).max(3600000).default(60000),
  timeout_ms: z.int().min(250).max(60000).default(10000),
});
export const retryAfter = {
  QUEUE_FULL: 'retry_after_backlog_drains',
  STORAGE_FULL: 'clean_history_or_raise_limit',
  RATE_LIMIT: 'retry_after_delay',
  UNAVAILABLE: 'check_status_with_same_request_id',
  CREDENTIAL_INVALID: 'restore_device_access_then_enable',
  DISABLED: 'owner_must_enable',
  REQUEST_CONFLICT: 'inspect_original_request',
  NEEDS_REVIEW: 'check_original_receipt',
};
// Only known codes may leave the service. No exception strings, request bodies or filesystem paths.
export const codes = [
  'INVALID_ARGUMENT',
  'INVALID_ENCODING',
  'INVALID_VERSION',
  'INVALID_TYPE',
  'TEXT_TOO_LONG',
  'FORBIDDEN',
  'CREDENTIAL_INVALID',
  'DISABLED',
  'NOT_FOUND',
  'INVITE_UNAVAILABLE',
  'ALREADY_LINKED',
  'CHECK_FAILED',
  'NOT_ACTIVE',
  'REVOKED',
  'EXPIRED',
  'INVALID_REFERENCE',
  'REQUEST_CONFLICT',
  'ENVELOPE_CONFLICT',
  'RATE_LIMIT',
  'QUEUE_FULL',
  'STORAGE_FULL',
  'UNAVAILABLE',
  'NEEDS_REVIEW',
  'INVALID_RESPONSE',
  'INTERNAL',
  'ALREADY_INITIALIZED',
  'BUDGET_EXCEEDED',
  'STALE_VERSION',
  'DEPENDENCY_BLOCKED',
  'SCOPE_DENIED',
  'REVIEW_REQUIRED',
  'WORKER_FAILED',
];
export class PeerError extends Error {
  constructor(code, retry = 0) {
    super(code);
    this.code = code;
    this.retry = retry;
  }
}
export function fail(code, retry) {
  throw new PeerError(code, retry);
}
export function failure(e) {
  const code =
    e instanceof PeerError && codes.includes(e.code)
      ? e.code
      : e?.errcode === 13
        ? 'STORAGE_FULL'
        : e?.errcode === 5
          ? 'UNAVAILABLE'
          : 'INTERNAL';
  return {
    ok: false,
    error: code,
    data: null,
    ...(retryAfter[code] ? { next: retryAfter[code] } : {}),
    ...(e instanceof PeerError && e.retry > 0 ? { retry_after_ms: e.retry } : {}),
  };
}
export function parse(schema, value, code = 'INVALID_ARGUMENT') {
  const result = schema.safeParse(value);
  if (!result.success) fail(code);
  return result.data;
}
export function checkText(text, limits) {
  parse(prose, text);
  if (Buffer.byteLength(text, 'utf8') > limits.max_bytes) fail('TEXT_TOO_LONG');
}
// HTTP never accepts credentials, redirects or routing information from the peer.
export function relayOrigin(input, plaintext) {
  let u;
  try {
    u = new URL(input);
  } catch {
    fail('INVALID_ARGUMENT');
  }
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== '/' ||
    !(u.protocol === 'https:' || (plaintext === true && u.protocol === 'http:' && u.hostname === '127.0.0.1'))
  )
    fail('INVALID_ARGUMENT');
  return u.origin;
}

// Only a newly created leaf may be sealed. Never change an existing project directory's permissions.
export function privateRoot(root) {
  mkdirSync(resolve(root, '..'), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (e) {
    if (e.code === 'EEXIST') fail('ALREADY_INITIALIZED');
    throw e;
  }
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot, 'System32');
    const sid = execFileSync(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
    }).match(/S-1-[0-9-]+/i)?.[0];
    if (!sid) fail('FORBIDDEN');
    execFileSync(
      join(system, 'icacls.exe'),
      [root, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)(F)', '*S-1-5-18:(OI)(CI)(F)'],
      { windowsHide: true, stdio: 'pipe' }
    );
  }
}
export function privateFile(file) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    (process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o077))
  )
    fail('FORBIDDEN');
  return file;
}
export function readPrivate(root, name) {
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info?.isDirectory() || (process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o077)))
    fail('FORBIDDEN');
  return JSON.parse(readFileSync(privateFile(join(root, name)), 'utf8'));
}
export function writePrivate(root, name, object) {
  writeFileSync(join(root, name), JSON.stringify(object) + '\n', { flag: 'wx', mode: 0o600 });
}

// A high-entropy API token authenticates one device. The relay operator enrolls its public hash only.
export function createIdentity(root, password, origin, limits, plaintext) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 512 || !password.isWellFormed())
    fail('INVALID_ARGUMENT');
  const secret = token(),
    salt = id();
  const profile = {
    origin: relayOrigin(origin, plaintext),
    device_ref: digest(secret),
    plaintext,
    limits: parse(limitsSchema, limits),
  };
  privateRoot(root);
  writePrivate(root, 'device.json', { secret, salt, verifier: scryptSync(password, salt, 32).toString('hex') });
  writePrivate(root, 'profile.json', profile);
  return profile;
}
export function profileAt(root) {
  const p = readPrivate(root, 'profile.json');
  return {
    origin: relayOrigin(p.origin, p.plaintext),
    plaintext: p.plaintext === true,
    device_ref: parse(credential, p.device_ref),
    limits: parse(limitsSchema, p.limits),
  };
}
export function deviceKey(root, profile) {
  const record = readPrivate(root, 'device.json');
  if (digest(record.secret) !== profile.device_ref) fail('CREDENTIAL_INVALID');
  return record.secret;
}
export function authorizeOwner(root, password) {
  const { salt, verifier } = readPrivate(root, 'device.json');
  if (
    !password ||
    password.length > 512 ||
    !timingSafeEqual(scryptSync(password, salt, 32), Buffer.from(verifier, 'hex'))
  )
    fail('FORBIDDEN');
}

// Each node owns a separate database. Single-writer transactions include the receipt for the corresponding effect.
export function database(root, name, limits, sql, initialize = false, supported = 1) {
  const path = join(root, name);
  if (initialize) writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(privateFile(path));
  const one = (query, ...args) => db.prepare(query).get(...args);
  const rows = (query, ...args) => db.prepare(query).all(...args);
  const run = (query, ...args) => db.prepare(query).run(...args);
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw e;
    }
  }
  try {
    db.exec('PRAGMA busy_timeout=4000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;');
    if (initialize) atomic(() => db.exec(sql + '; PRAGMA user_version=1;'));
    if (![1, supported].includes(Number(one('PRAGMA user_version').user_version))) fail('INVALID_VERSION');
    const page = Number(one('PRAGMA page_size').page_size);
    db.exec('PRAGMA max_page_count=' + Math.floor((limits.max_db_mib * 1048576) / page));
    // Reserve space for acknowledgments, cancellation and cleanup at the hard SQLite ceiling.
    function space(bytes = 0) {
      const used =
        (Number(one('PRAGMA page_count').page_count) - Number(one('PRAGMA freelist_count').freelist_count)) * page;
      if (used + bytes + 65536 > limits.max_db_mib * 1048576) fail('STORAGE_FULL');
    }
    return { one, rows, run, atomic, space, close: () => db.close() };
  } catch (e) {
    db.close();
    throw e;
  }
}
