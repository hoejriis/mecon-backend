import { AmbiguousSendError, ApiError } from '../api/client';
import { AdminArgumentError, AdminNotServedError, type AdminActionName, type AdminActionResult, type AdminCapabilities, type AdminNode } from '../api/adminApi';

/**
 * The node actions of the Infrastructure group, as pure functions: which action is offered for
 * which node, why one is not, what a failed preview or apply says, and what a result says. The
 * components are in NodeActions.tsx.
 *
 * Truthful UI: an action is offered only where the Backend lists it for the caller AND names the
 * node's kind in its `node_kinds` (Admin API draft.2). A Backend that names no kinds for an action
 * gets no guess: the action is not offered, with that reason. A destructive one is a preview, then an explicit confirmation,
 * then one apply. `requested` is not done: the end of a restart is a later state of the node.
 */

export const NODE_ACTIONS = ['node.drain', 'node.resume', 'node.restart', 'node.rotate_credential', 'node.remove'] as const satisfies readonly AdminActionName[];
export type NodeAction = (typeof NODE_ACTIONS)[number];
type Kind = AdminNode['kind'];


export const ACTION_LABEL: Record<NodeAction, string> = {
  'node.drain': 'Drain',
  'node.resume': 'Resume',
  'node.restart': 'Restart',
  'node.rotate_credential': 'Rotate the credential of',
  'node.remove': 'Remove',
};
/** The verb phrase of a button: "Drain", "Rotate credential", ... */
export const ACTION_BUTTON: Record<NodeAction, string> = {
  'node.drain': 'Drain',
  'node.resume': 'Resume',
  'node.restart': 'Restart',
  'node.rotate_credential': 'Rotate credential',
  'node.remove': 'Remove',
};
const KIND_NAME: Record<Kind, string> = { backend: 'a Backend instance', broker: 'a broker', connector: 'a Connector', proxy: 'a Proxy' };

export type ActionOffer =
  | { kind: 'offered'; action: NodeAction; destructive: boolean }
  | { kind: 'not_offered'; action: NodeAction; reason: string };

/** Every node action, offered or not offered with the reason. */
export function nodeActionOffers(node: AdminNode, caps: AdminCapabilities): ActionOffer[] {
  return NODE_ACTIONS.map((action): ActionOffer => {
    const listed = caps.actions.find((a) => a.action === action && a.target === 'node');
    if (!listed) return { kind: 'not_offered', action, reason: 'The Backend does not list it for you.' };
    if (!listed.node_kinds) return { kind: 'not_offered', action, reason: 'The Backend does not say which kinds of node it applies to.' };
    if (!listed.node_kinds.includes(node.kind)) return { kind: 'not_offered', action, reason: `Does not apply to ${KIND_NAME[node.kind]}.` };
    if (action === 'node.drain' && node.admin_state !== 'in_service') return { kind: 'not_offered', action, reason: 'Needs a node in service; this one is draining.' };
    if (action === 'node.resume' && node.admin_state !== 'draining') return { kind: 'not_offered', action, reason: 'Needs a draining node; this one is in service.' };
    return { kind: 'offered', action, destructive: listed.destructive };
  });
}

/** What a preview or an apply that did not go through says. */
export type ActionFailure =
  /** The preview lapsed or the state moved on: a fresh preview is offered, nothing is applied. */
  | { kind: 'stale'; code: string; message: string; requestId: string | null }
  | { kind: 'refused'; status: number; code: string; title: string; message: string; requestId: string | null }
  | { kind: 'not_served' }
  /** The request may or may not have reached the Backend. */
  | { kind: 'ambiguous' }
  | { kind: 'failed'; message: string; requestId: string | null };

const STALE_CODES: ReadonlySet<string> = new Set(['stale_preview', 'preview_expired']);

const TITLES: Record<string, string> = {
  forbidden: 'Refused',
  unauthenticated: 'Signed out',
  not_found: 'Not found',
  preview_not_found: 'Preview not found',
  preview_required: 'A preview is required',
  not_destructive: 'Not a destructive action',
  preview_consumed: 'Preview already used',
  confirmation_required: 'Confirmation required',
  confirmation_invalid: 'Confirmation refused',
  idempotency_conflict: 'Conflicting request',
  invalid_state: 'Not in the right state',
  last_backend: 'The last Backend instance in service',
  node_unreachable: 'The node is not reachable',
  action_not_applicable: 'Does not apply to this node',
  use_peer_retirement: 'A Backend instance is retired, not removed',
  invalid_value: 'Refused value',
  unavailable: 'Not available now',
  bad_request: 'Bad request',
};

export function actionFailure(e: unknown): ActionFailure {
  if (e instanceof AmbiguousSendError) return { kind: 'ambiguous' };
  if (e instanceof AdminNotServedError) return { kind: 'not_served' };
  if (e instanceof AdminArgumentError) return { kind: 'failed', message: e.message, requestId: null };
  if (e instanceof ApiError) {
    const message = e.message || e.code;
    if (STALE_CODES.has(e.code)) return { kind: 'stale', code: e.code, message, requestId: e.requestId };
    if (e.status >= 400 && e.status < 500) {
      return { kind: 'refused', status: e.status, code: e.code, title: TITLES[e.code] ?? `Refused (${e.status})`, message, requestId: e.requestId };
    }
    return { kind: 'failed', message, requestId: e.requestId };
  }
  return { kind: 'failed', message: e instanceof Error ? e.message : 'Unknown error', requestId: null };
}

/** What an answer of the Backend says. `requested` is never "done". */
export function resultText(r: AdminActionResult): string {
  return r.result === 'applied'
    ? `Applied: the Backend answered that ${r.action} was applied to ${r.target_id} (audit entry ${r.audit_id}, Admin revision ${r.admin_rev}).`
    : `Requested, not done: the Backend recorded the request for ${r.action} on ${r.target_id} (audit entry ${r.audit_id}). Its end is a later state of the node.`;
}

/** How long a requested action is followed, and how often. */
export const ACTION_POLL_MS = 3000;
export const ACTION_POLL_LIMIT_MS = 60_000;

/**
 * What the node's last action says of a requested one: only the state of the same action, named by
 * its `action_id`, counts (Admin API draft.2), so an earlier action's end, even with the same name
 * and outcome, is never taken for this one's. `requested` is not an end.
 */
export function followOutcome(node: AdminNode, result: AdminActionResult): 'succeeded' | 'failed' | 'requested' | 'none' {
  const la = node.last_action;
  if (!la || la.action_id !== result.action_id) return 'none';
  return la.state;
}

/** Whether an answer is the Backend's answer to a request sent before: it says so (`replayed`), or the Reader resent the key itself. */
export const isReplay = (r: AdminActionResult, resent: boolean): boolean => resent || r.replayed;
