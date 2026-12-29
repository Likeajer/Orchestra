// Pure data only. No file, command, endpoint, account, model or local Worker identifier is accepted from a peer.
import { z } from 'zod';
import { credential, prose, ref, requestId, time } from './common.mjs';

const strict = z.strictObject;
const label = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/);
const note = prose.max(384);
const version = z.int().min(1).max(10000);
export const costs = {
  public_status: 1,
  publish_contract: 2,
  implement_client: 3,
  verify_contract: 2,
  agent_summary: 1,
};
const action = z.enum(['public_status', 'publish_contract', 'implement_client', 'verify_contract', 'agent_summary']);
export const outputs = {
  public_status: ['status'],
  publish_contract: ['api_version', 'user_field'],
  implement_client: ['api_version', 'client_field'],
  verify_contract: ['api_version', 'verified'],
  agent_summary: ['summary'],
};
const field = z.enum(['status', 'api_version', 'user_field', 'client_field', 'verified', 'summary']);
const role = z.enum(['backend', 'client', 'reviewer', 'contributor']);
const unique = (schema, max, min = 1) =>
  z
    .array(schema)
    .min(min)
    .max(max)
    .refine((xs) => new Set(xs).size === xs.length);
const roles = unique(role, 4, 0);
const privileges = { actions: unique(action, 5), fields: unique(field, 6) };
const policy = { ...privileges, until: time, per_task: z.int().min(1).max(100), total: z.int().min(1).max(10000) };
const api = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/);
const status = z.enum(['planned', 'in_progress', 'ready', 'blocked', 'done']);
const exposed = { status: status.optional(), api_version: api.optional(), user_field: label.optional() };
export const product = strict({
  ...exposed,
  client_field: label.optional(),
  verified: z.boolean().optional(),
  summary: note.optional(),
});
const localSnapshot = strict(exposed);
const auto = strict({
  max_replies: z.int().min(1).max(100),
  min_interval_ms: z.int().min(1000).max(86400000),
  timeout_ms: z.int().min(1000).max(60000),
});
const target = { task_id: ref, version };
const scope = { scope_id: ref };
const group = { team_id: ref };
const invitation = { project: label, role, until: time };
const quality = { goal: note, deliverable: note, acceptance: note };
const dep = strict(target);
const propose = {
  ...scope,
  ...quality,
  action,
  units: z.int().min(1).max(100),
  deadline: time,
  team_id: ref.optional(),
  depends_on: z.array(dep).max(6).optional(),
};
const approval = { verdict: z.enum(['accepted', 'changes']), note: note.optional() };
const cancel = { reason: note };
const scopeRequest = { project: label, ...privileges };
const artifact = { artifact_ref: ref, sha256: credential, until: time, data: product, share_with: roles };
const proof = strict({ ...target, ...artifact });
const confined = { ...target, ...scope, team_id: ref.optional() };
const record = (type, args) => strict({ type: z.literal(type), ...args });
const terminalReason = z.enum(['superseded', 'membership_ended', 'scope_ended', 'dependency_changed']);
const shared = /** @type {const} */ ([
  record('scope_request', { ...scope, ...scopeRequest }),
  record('grant', { ...scope, ...policy }),
  record('deny_scope', scope),
  record('revoke_scope', scope),
  record('team_invite', { ...group, ...invitation }),
  record('team_response', { ...group, join: z.boolean() }),
  record('team_leave', group),
  record('propose', { ...target, ...propose }),
  record('dependencies', { ...confined, proofs: z.array(proof).min(1).max(6) }),
  record('decision', { ...target, decision: z.enum(['accept', 'reject', 'clarify']), note: note.optional() }),
  record('progress', {
    ...target,
    stage: z.enum(['working', 'needs_help', 'review_pending']),
    sequence: version,
    note: note.optional(),
  }),
  record('delivery', { ...confined, ...artifact, auto_source: ref.optional() }),
  record('review', { ...target, ...approval, artifact_ref: ref, sha256: credential }),
  record('cancel', { ...target, ...cancel }),
  record('cancel_response', { ...target, agree: z.boolean() }),
  record('invalidate', { ...target, reason: terminalReason }),
  record('abandon', { ...target, reason: note }),
]);
export const frame = strict({ v: z.literal(1), event: z.discriminatedUnion('type', shared) });

// Only drafts of this subset are available to the local MCP client. Enrollment and authority stay in the owner terminal.
export const proposal = record('propose', { ...propose, task_id: ref.optional(), base_version: version.optional() });
const modelCommands = /** @type {const} */ ([
  record('scope_request', scopeRequest),
  record('team_invite', { ...invitation, team_id: ref.optional() }),
  proposal,
  record('dependencies', target),
  record('review', { ...target, ...approval }),
  record('cancel', { ...target, ...cancel }),
  record('agent_result', { ...target, summary: note }),
  record('progress', { ...target, stage: z.enum(['working', 'needs_help']), note: note.optional() }),
]);
export const modelCommand = z.discriminatedUnion('type', modelCommands);
export const ownerCommand = z.discriminatedUnion('type', [
  ...modelCommands,
  record('grant', { ...scope, ...policy, snapshot: localSnapshot, auto_status: auto.optional() }),
  record('deny_scope', scope),
  record('revoke_scope', scope),
  record('team_response', { ...group, join: z.boolean() }),
  record('team_leave', group),
  record('decision', { ...target, decision: z.enum(['accept', 'reject', 'clarify']), note: note.optional() }),
  record('deliver', { ...target, until: time, share_with: roles.optional() }),
  record('cancel_response', { ...target, agree: z.boolean() }),
  record('abandon', { ...target, reason: note }),
]);
export const planInput = strict({
  peer_ref: ref,
  request_id: requestId,
  command: ownerCommand,
  dry_run: z.boolean().optional(),
});
export const runInput = strict({ peer_ref: ref, ...target });
export const listInput = strict({
  peer_ref: ref.optional(),
  type: z.enum(['scope', 'team', 'task', 'revision']).optional(),
  cursor: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(30).optional(),
});
export const artifactInput = strict({ peer_ref: ref, ...target, artifact_ref: ref });
export const eventInput = strict({
  peer_ref: ref.optional(),
  cursor: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(100).optional(),
});
