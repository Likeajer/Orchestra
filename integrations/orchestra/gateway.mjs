// Owner-only Streamable HTTP MCP. The phone and the companion use disjoint credentials.
// No browser or user-supplied account ID is needed. One gateway profile owns one device.
import { createServer as http } from 'node:http';
import { createServer as https } from 'node:https';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { controlTools, developmentInput } from '../dot/control-contract.mjs';
import { peerTools } from '../peer/contract.mjs';
import { collabTools } from '../peer/collab-contract.mjs';
import {
  credential,
  database,
  digest,
  fail,
  id,
  limitsSchema,
  parse,
  privateRoot,
  readPrivate,
  relayOrigin,
  token,
  writePrivate,
} from '../peer/common.mjs';

const label = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
export const channel = z.strictObject({
  device_ref: label,
  origin: z.string(),
  plaintext: z.boolean(),
  peer: z.boolean().default(false),
  collab: z.boolean().default(false),
  workshop: z.boolean().default(false),
  wake: z.boolean().default(false),
});
export const deviceFile = channel.extend({
  device_key: credential,
  sites_access: z
    .string()
    .regex(/^[\x21-\x7e]{16,1500}$/)
    .optional(),
});
export const clientFile = channel.extend({ owner_key: credential });
const schema =
  'CREATE TABLE jobs(ref TEXT PRIMARY KEY, actor TEXT, created INTEGER, body TEXT, reply TEXT);' +
  'CREATE TABLE files(actor TEXT,ref TEXT,kind TEXT,expires INTEGER,body BLOB,PRIMARY KEY(actor,ref,kind));';
const maxZip = 25 * 1024 * 1024;
const denied = () => ({ ok: false, error: 'FORBIDDEN', data: null });
const authorized = (secret, seal) =>
  typeof secret === 'string' &&
  /^[a-f0-9]{64}$/.test(secret) &&
  timingSafeEqual(Buffer.from(digest(secret), 'hex'), Buffer.from(seal, 'hex'));
const err = (code) => ({ ok: false, error: code, data: null });
const jobRef = /^[0-9a-f]{32}$/;

// Enrollment emits separate local files. Neither credential is included in the MCP catalogue.
export function gatewayInit(root, config) {
  const p = parse(channel, config);
  if (p.collab && !p.peer) fail('INVALID_ARGUMENT');
  p.origin = relayOrigin(p.origin, p.plaintext);
  privateRoot(root);
  const device_key = token(),
    owner_key = token();
  writePrivate(root, 'device.json', { ...p, device_key });
  writePrivate(root, 'client.json', { ...p, owner_key });
  writePrivate(root, 'gateway.json', { ...p, device: digest(device_key), owner: digest(owner_key), actor: id() });
  database(root, 'gateway.sqlite', limitsSchema.parse({}), schema, true).close();
  return { device_ref: p.device_ref, ready: true };
}

// Restrict the public contract before any work reaches the device. Its policy is independently enforced on every call.
export function ownerTools(config) {
  const tools = structuredClone(controlTools.filter((t) => t.name !== 'orchestra_wake_manager' || config.wake));
  if (config.workshop)
    tools.push({
      name: 'orchestra_develop',
      description: 'Ask for bounded work on an owner-uploaded ZIP copy. Requires a local grant.',
      inputSchema: z.toJSONSchema(developmentInput),
      outputSchema: tools.find((t) => t.name === 'orchestra_dispatch_task').outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    });
  if (config.peer)
    for (const t of structuredClone(config.collab ? [...peerTools, ...collabTools] : peerTools)) {
      t.inputSchema.properties.device_ref = { type: 'string' };
      t.inputSchema.required = [...(t.inputSchema.required ?? []), 'device_ref'];
      if (t.name === 'orchestra_peer_inbox') t.inputSchema.properties.limit.maximum = 3;
      if (t.name === 'orchestra_collab_list') t.inputSchema.properties.limit.maximum = 10;
      tools.push(t);
    }
  for (const t of tools) {
    const prop = t.inputSchema.properties.device_ref;
    if (prop) prop.enum = [config.device_ref];
    // Transport errors can precede the creation of any local receipt.
    if (t.outputSchema) t.outputSchema.properties.error = { type: ['string', 'null'] };
  }
  return tools;
}

async function body(req, bound) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > bound) throw Error('limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const json = async (req) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await body(req, 524288)));

// Persist the authenticated envelope before polling. A timeout is not permission to replay a write.
export async function startGateway(root, { host = '127.0.0.1', port, cert, key } = {}) {
  const conf = readPrivate(root, 'gateway.json');
  const origin = new URL(relayOrigin(conf.origin, conf.plaintext));
  if ((conf.plaintext && (host !== '127.0.0.1' || origin.protocol !== 'http:')) || (!conf.plaintext && (!cert || !key)))
    throw Error('TLS_REQUIRED');
  const tls = conf.plaintext ? null : { cert: readFileSync(cert), key: readFileSync(key), minVersion: 'TLSv1.2' };
  const store = database(root, 'gateway.sqlite', limitsSchema.parse({ max_db_mib: 256 }));
  const { one, run, rows, space } = store;
  const tools = ownerTools(conf);
  const keep = () => {
    run('DELETE FROM jobs WHERE created<?', Date.now() - 180000);
    run('DELETE FROM files WHERE expires<=?', Date.now());
  };
  const active = () => {
    try {
      const profile = readPrivate(root, 'gateway.json');
      return profile.owner === conf.owner && profile.device === conf.device && profile.actor === conf.actor;
    } catch {
      return false;
    }
  };
  let stopped = false;
  async function call(name, args) {
    const entry = tools.find((t) => t.name === name);
    if (
      !entry ||
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      !Object.keys(args).every((k) => Object.hasOwn(entry.inputSchema.properties, k)) ||
      !(entry.inputSchema.required ?? []).every((k) => Object.hasOwn(args, k))
    )
      return err('INVALID_ARGUMENT');
    if ('device_ref' in args && args.device_ref !== conf.device_ref) return denied();
    keep();
    if (one('SELECT count(*) n FROM jobs WHERE reply IS NULL').n >= 32) return err('CAPACITY');
    const ref = id(),
      created = Date.now();
    const payload = JSON.stringify({ id: ref, owner: conf.actor, name, args, created });
    space(Buffer.byteLength(payload));
    run('INSERT INTO jobs VALUES(?,?,?,?,NULL)', ref, conf.actor, created, payload);
    for (let i = 0; i < 200 && !stopped; i++) {
      await delay(100);
      const row = one('SELECT reply FROM jobs WHERE ref=? AND actor=?', ref, conf.actor);
      if (row?.reply) {
        run('DELETE FROM jobs WHERE ref=?', ref);
        return active() ? JSON.parse(row.reply) : denied();
      }
    }
    return err('RECEIPT_PENDING');
  }
  async function mcp(msg) {
    const { id: rpc, method, params } = msg;
    let result;
    if (method === 'initialize' || method === 'server/discover')
      result = {
        protocolVersion: params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'orchestra-mobile', version: '1.0.0' },
      };
    else if (method === 'tools/list') result = { tools };
    else if (method === 'ping') result = {};
    else if (method === 'tools/call') {
      const packet = await call(params?.name, params?.arguments ?? {});
      result = {
        isError: !packet.ok,
        content: [{ type: 'text', text: JSON.stringify(packet) }],
        structuredContent: packet,
      };
    } else return { jsonrpc: '2.0', id: rpc, error: { code: -32601, message: 'Method not found' } };
    return { jsonrpc: '2.0', id: rpc, result };
  }
  async function handle(req, res) {
    const path = req.url;
    function send(status, data, binary = false) {
      res.writeHead(status, {
        'cache-control': 'no-store',
        'content-type': binary ? 'application/zip' : 'application/json',
        'x-content-type-options': 'nosniff',
      });
      res.end(binary ? data : JSON.stringify(data));
    }
    if (stopped || !active() || req.headers.origin !== undefined) return send(403, denied());
    const companion = path.startsWith('/agent/');
    const secret = companion
      ? req.headers['x-orchestra-device']
      : /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!authorized(secret, companion ? conf.device : conf.owner)) return send(401, denied());
    if (path === '/mcp') {
      if (req.method !== 'POST') return send(405, err('METHOD'));
      const msg = await json(req);
      if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return send(400, err('INVALID_ARGUMENT'));
      if (msg.id === undefined) return send(202, {});
      return send(200, await mcp(msg));
    }
    if (req.method === 'GET' && path === '/agent/next') {
      return send(
        200,
        rows(
          'SELECT body FROM jobs WHERE actor=? AND reply IS NULL AND created>? ORDER BY rowid LIMIT 4',
          conf.actor,
          Date.now() - 180000
        ).map((j) => JSON.parse(j.body))
      );
    }
    const parts = path.split('/');
    if (req.method === 'POST' && parts.length === 4 && parts[2] === 'reply' && jobRef.test(parts[3])) {
      const reply = await json(req);
      const result = run(
        'UPDATE jobs SET reply=?,body=NULL WHERE ref=? AND actor=? AND reply IS NULL AND created>?',
        JSON.stringify(reply),
        parts[3],
        conf.actor,
        Date.now() - 180000
      );
      return send(result.changes ? 200 : 409, { ok: !!result.changes });
    }
    if (!conf.workshop) return send(404, denied());
    function file(kind, ref) {
      const record = one(
        'SELECT body FROM files WHERE actor=? AND kind=? AND ref=? AND expires>?',
        conf.actor,
        kind,
        ref,
        Date.now()
      );
      return record ? send(200, record.body, true) : send(404, denied());
    }
    if (req.method === 'POST' && path === '/upload') {
      const data = await body(req, maxZip),
        upload_ref = digest(data).slice(0, 32);
      space(data.length);
      run("INSERT OR REPLACE INTO files VALUES(?,?,'input',?,?)", conf.actor, upload_ref, Date.now() + 3600000, data);
      return send(200, { upload_ref });
    }
    if (req.method === 'GET' && parts.length === 3 && parts[1] === 'download' && jobRef.test(parts[2])) {
      const proof = await call('orchestra_task_brief', { operation_ref: parts[2] });
      if (!proof.ok || !proof.data?.artifact_ready || proof.data.operation_ref !== parts[2]) return send(403, denied());
      return file('output', parts[2]);
    }
    if (companion && parts.length === 5 && parts[3] === conf.actor && jobRef.test(parts[4])) {
      if (req.method === 'GET' && parts[2] === 'input') return file('input', parts[4]);
      if (req.method === 'PUT' && parts[2] === 'artifact') {
        const data = await body(req, maxZip);
        space(data.length);
        run("INSERT OR REPLACE INTO files VALUES(?,?,'output',?,?)", conf.actor, parts[4], Date.now() + 3600000, data);
        return send(200, { ok: true });
      }
    }
    send(404, denied());
  }
  const handler = (req, res) =>
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  const server = tls ? https(tls, handler) : http(handler);
  server.requestTimeout = 35000;
  server.maxConnections = 96;
  try {
    await new Promise((ok, no) => {
      server.once('error', no);
      server.listen(port ?? Number(origin.port || 443), host, () => ok(null));
    });
  } catch (e) {
    store.close();
    throw e;
  }
  const timer = setInterval(keep, 30000).unref();
  return {
    server,
    async close() {
      stopped = true;
      clearInterval(timer);
      await new Promise((ok) => server.close(ok));
      store.close();
    },
  };
}
