// One authenticated endpoint. No forwarding addresses or commands in this protocol.
import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { codes, credential, fail, failure, parse, PeerError, prose, ref, relayOrigin, time } from './common.mjs';

const ordinal = z.int().nonnegative();
const stamp = { relation_id: ref, generation: time, conversation_id: ref };
// An optional channel is valid only for an independently confirmed collaboration generation.
const channel = { channel_id: ref.optional() };
const content = {
  ...channel,
  ...stamp,
  message_id: ref,
  sent_at: time,
  expires_at: time,
  text: prose,
  kind: z.enum(['text', 'reply', 'collab']),
  reply_to: ref.nullable(),
};
function validReference(v) {
  return (
    (v.kind === 'collab') === !!v.channel_id &&
    (v.kind === 'reply') === (v.reply_to !== null) &&
    v.message_id !== v.reply_to &&
    v.sent_at < v.expires_at
  );
}
export const envelope = z
  .strictObject({ version: z.literal(1), ...content, relay_cursor: time })
  .refine(validReference);
const invitation = { invite_ref: ref };
const checked = z.string().regex(/^[0-9]{8}$/);
export const view = z.strictObject({
  ...invitation,
  ...stamp,
  role: z.enum(['issuer', 'applicant']),
  state: z.enum(['invited', 'pending', 'active', 'revoked', 'cancelled', 'expired']),
  other_device: credential.nullable(),
  my_confirmation: z.boolean(),
  check_code: checked.nullable(),
  expires_at: time,
});
const result = z
  .strictObject({
    ...stamp,
    ...channel,
    message_id: ref,
    state: z.enum(['relay_accepted', 'received', 'expired', 'needs_review']),
    received_at: time.nullable(),
    relay_cursor: time,
  })
  .refine((r) => (r.state === 'received') === (r.received_at !== null));
export const boundary = (link) => ({
  relation_id: link.relation_id,
  generation: link.generation,
  conversation_id: link.conversation_id,
});
export function sameLink(a, b) {
  return a.relation_id === b.relation_id && a.generation === b.generation && a.conversation_id === b.conversation_id;
}

const operations = {
  invite: [{}, z.strictObject({ ticket: credential, link: view })],
  redeem: [{ ticket: credential }, view],
  inspect: [invitation, view],
  confirm: [{ ...invitation, check_code: checked }, view],
  cancel: [invitation, view],
  revoke: [stamp, view],
  subscription: [
    { ...stamp, nonce: ref, intent: z.enum(['join', 'check', 'leave']) },
    z.strictObject({
      ...stamp,
      nonce: ref,
      channel_id: ref.nullable(),
      pending_through: ordinal,
      state: z.enum(['joining', 'active', 'closed']),
    }),
  ],
  submit: [content, result],
  pull: [
    { ...stamp, ...channel, after: ordinal, limit: z.int().min(1).max(16).optional() },
    z.strictObject({ ...stamp, ...channel, items: z.array(envelope).max(16) }),
  ],
  ack: [{ ...stamp, ...channel, message_id: ref, relay_cursor: time }, result],
  status: [{ ...stamp, ...channel, message_id: ref }, result],
};
const input = Object.fromEntries(
  Object.entries(operations).map(([action, [fields]]) => [
    action,
    z.strictObject({ action: z.literal(action), version: z.literal(1), ...fields }),
  ])
);
export function decode(value) {
  if (value?.version !== 1) fail('INVALID_VERSION');
  if (typeof value.action !== 'string' || !Object.hasOwn(input, value.action)) fail('INVALID_TYPE');
  if (value.action === 'submit' && !['text', 'reply', 'collab'].includes(value.kind)) fail('INVALID_TYPE');
  const data = parse(input[value.action], value);
  if (value.action === 'submit' && !validReference(data)) fail('INVALID_REFERENCE');
  return data;
}
export function response(action, data) {
  if (!Object.hasOwn(operations, action)) fail('INVALID_TYPE');
  return parse(operations[action][1], data, 'INVALID_RESPONSE');
}

async function readJson(stream, max) {
  let size = 0;
  const parts = [];
  for await (const part of stream) {
    size += part.length;
    if (size > max) fail('TEXT_TOO_LONG');
    parts.push(part);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  } catch {
    fail('INVALID_ENCODING');
  }
  try {
    return JSON.parse(text);
  } catch {
    fail('INVALID_ARGUMENT');
  }
}
const errorReply = z.strictObject({
  ok: z.literal(false),
  error: z.enum(codes),
  data: z.null(),
  next: z.string().optional(),
  retry_after_ms: time.optional(),
});

// A gateway may have lost the response after a commit. Only a schema-valid rejection
// can establish refusal. Honor rate limits even when a proxy generated the HTTP 429.
async function readResponse(res, action) {
  if (res.statusCode === 429) {
    const value = res.headers['retry-after'] ?? '';
    const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    res.resume();
    fail('RATE_LIMIT', Number.isSafeInteger(wait) && wait > 0 ? wait : 1000);
  }
  if (res.statusCode >= 500) {
    res.resume();
    fail('UNAVAILABLE');
  }
  let packet;
  try {
    packet = await readJson(res, 2097152);
  } catch (e) {
    fail(e instanceof PeerError ? 'INVALID_RESPONSE' : 'UNAVAILABLE');
  }
  if (res.statusCode === 200 && packet?.ok === true) return response(action, packet.data);
  const e = parse(errorReply, packet, 'INVALID_RESPONSE');
  fail(e.error, e.retry_after_ms);
}

// The origin is fixed at initialization. Node's HTTPS client does not follow redirects.
export function transport(profile, secret) {
  const url = new URL('/v1/peer', relayOrigin(profile.origin, profile.plaintext));
  const channel = url.protocol === 'https:' ? https : http;
  return async (action, args = {}) => {
    const body = JSON.stringify(decode({ ...args, version: 1, action }));
    try {
      const packet = await new Promise((resolve, reject) => {
        const request = channel.request(
          url,
          {
            method: 'POST',
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            signal: AbortSignal.timeout(profile.limits.timeout_ms),
            headers: {
              authorization: 'Bearer ' + secret,
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (res) => {
            readResponse(res, action).then(resolve, reject);
          }
        );
        request.on('error', reject);
        request.end(body);
      });
      return packet;
    } catch (e) {
      if (e instanceof PeerError) throw e;
      fail('UNAVAILABLE');
    }
  };
}

// Plaintext is an explicit loopback-only test mode. Production terminates TLS here.
export async function listenRelay(service, { host = '127.0.0.1', port = 8443, cert, key, plaintext = false }) {
  if (
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    (plaintext && (host !== '127.0.0.1' || cert || key)) ||
    (!plaintext && (!cert || !key))
  )
    fail('INVALID_ARGUMENT');
  const handler = async (req, res) => {
    let status = 200,
      result;
    try {
      const auth = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
      if (!auth || req.method !== 'POST' || req.url !== '/v1/peer') fail('FORBIDDEN');
      if (req.headers['content-type'] !== 'application/json') fail('INVALID_ARGUMENT');
      if (Number(req.headers['content-length']) > 262144) fail('TEXT_TOO_LONG');
      const body = await readJson(req, 262144);
      result = { ok: true, data: service.handle(auth[1], body) };
    } catch (e) {
      result = failure(e);
      status =
        result.error === 'CREDENTIAL_INVALID'
          ? 401
          : result.error === 'FORBIDDEN'
            ? 403
            : result.error === 'RATE_LIMIT'
              ? 429
              : result.error === 'INTERNAL'
                ? 500
                : 400;
    }
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...(result.retry_after_ms ? { 'retry-after': Math.ceil(result.retry_after_ms / 1000) } : {}),
    });
    res.end(JSON.stringify(result));
  };
  const server = plaintext
    ? http.createServer(handler)
    : https.createServer(
        {
          cert: readFileSync(cert),
          key: readFileSync(key),
          minVersion: 'TLSv1.2',
        },
        handler
      );
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.maxConnections = 128;
  await new Promise((ok, no) => {
    server.once('error', no);
    server.listen(port, host, () => ok(null));
  });
  return server;
}
