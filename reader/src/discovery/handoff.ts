/**
 * The handoff of a web Reader moving to another endpoint origin (contracts/endpoint-discovery/v1, "PWA origin and
 * cache continuity"; schema `schemas/handoff.schema.json`; rules web-navigate, web-handoff). It carries the
 * Deployment id, the endpoint left and entered, the drafts (id and text) and, per attempt, its state and the
 * instance it is bound to. It never carries a credential, a session id or an event cursor: it is built from named
 * fields only, so nothing else can ride along, and a received one with any other field is refused.
 */
import type { CatalogueEndpoint } from './catalogue';
import { webMayUse } from './identity';
import type { LedgerEntry } from './attempts';

export const HANDOFF_CONTRACT = 'mecon-endpoint-discovery/1.0.0-draft.5';
/** The fragment of the address the new window is opened at. It carries nothing: a fragment never reaches a server. */
export const HANDOFF_FRAGMENT = '#mecon-handoff';
/** The fragment of a hidden frame that only primes an origin's shell and service worker. */
export const PRIME_FRAGMENT = '#mecon-prime';

export const HANDOFF_ATTEMPT_STATES = ['posting', 'waiting', 'ambiguous', 'accepted', 'rejected'] as const;
export type HandoffAttemptState = (typeof HANDOFF_ATTEMPT_STATES)[number];

export interface HandoffDraft {
  id: string;
  text: string;
}

export interface Handoff {
  contract: string;
  deployment_id: string;
  from: string;
  to: string;
  drafts: HandoffDraft[];
  attempts: Record<string, { state: HandoffAttemptState; instance: string }>;
}

/** The top-level and nested field names of the schema, which a test compares with the schema file. */
export const HANDOFF_FIELDS = ['contract', 'deployment_id', 'from', 'to', 'drafts', 'attempts'] as const;
export const HANDOFF_DRAFT_FIELDS = ['id', 'text'] as const;
export const HANDOFF_ATTEMPT_FIELDS = ['state', 'instance'] as const;

/** Bounds, so a message cannot make the receiver hold or render an unbounded amount. */
export const HANDOFF_LIMITS = { drafts: 500, attempts: 2000, textChars: 200_000, idChars: 200 } as const;

export function buildHandoff(i: { deploymentId: string; from: string; to: string; drafts: readonly HandoffDraft[]; ledger: readonly LedgerEntry[] }): Handoff {
  const attempts: Handoff['attempts'] = Object.create(null) as Handoff['attempts'];
  for (const e of i.ledger) attempts[e.attemptId] = { state: e.phase, instance: e.instanceId };
  return {
    contract: HANDOFF_CONTRACT,
    deployment_id: i.deploymentId,
    from: i.from,
    to: i.to,
    drafts: i.drafts.map((d) => ({ id: d.id, text: d.text })),
    attempts: { ...attempts },
  };
}

export type HandoffRefusal = 'malformed' | 'deployment_mismatch' | 'wrong_target' | 'unknown_origin' | 'wrong_origin';

export interface ReceiveContext {
  deploymentId: string;
  /** The endpoint of the verified catalogue this window is served from. */
  ownEndpointId: string;
  /** The usable endpoints of the receiver's own verified catalogue. */
  endpoints: readonly CatalogueEndpoint[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(o).every((k) => allowed.includes(k));

/**
 * The endpoint of the receiver's catalogue that a message from `origin` may come from: a cloud or proxy endpoint
 * on the public certificate store, never the receiver's own. None means the sender is not one of the Deployment's
 * web origins and is not answered at all.
 */
export function senderEndpoint(ctx: ReceiveContext, origin: string): CatalogueEndpoint | null {
  const own = ctx.endpoints.find((e) => e.id === ctx.ownEndpointId);
  return ctx.endpoints.find((e) => e.origin === origin && e.id !== ctx.ownEndpointId && e.origin !== own?.origin && webMayUse(e)) ?? null;
}

/**
 * Checks a received payload against the schema, the Deployment id, the receiver's own endpoint and the sender's
 * origin. A posting attempt is returned as ambiguous (the receiver posts nothing).
 */
export function checkHandoff(raw: unknown, ctx: ReceiveContext, senderOrigin: string): { ok: true; handoff: Handoff } | { ok: false; reason: HandoffRefusal } {
  if (senderEndpoint(ctx, senderOrigin) === null) return { ok: false, reason: 'unknown_origin' };
  if (!isObj(raw) || !onlyKeys(raw, HANDOFF_FIELDS) || !HANDOFF_FIELDS.every((k) => k in raw)) return { ok: false, reason: 'malformed' };
  const { contract, deployment_id, from, to, drafts, attempts } = raw;
  if (typeof contract !== 'string' || !/^mecon-endpoint-discovery\/\d+\.\d+\.\d+(-draft\.\d+)?$/.test(contract)) return { ok: false, reason: 'malformed' };
  if (typeof deployment_id !== 'string' || !/^dep_[0-9a-f]{32}$/.test(deployment_id)) return { ok: false, reason: 'malformed' };
  if (typeof from !== 'string' || typeof to !== 'string' || !Array.isArray(drafts) || !isObj(attempts)) return { ok: false, reason: 'malformed' };
  if (drafts.length > HANDOFF_LIMITS.drafts) return { ok: false, reason: 'malformed' };
  const outDrafts: HandoffDraft[] = [];
  for (const d of drafts) {
    if (!isObj(d) || !onlyKeys(d, HANDOFF_DRAFT_FIELDS) || typeof d.id !== 'string' || d.id === '' || typeof d.text !== 'string') return { ok: false, reason: 'malformed' };
    if (d.id.length > HANDOFF_LIMITS.idChars || d.text.length > HANDOFF_LIMITS.textChars) return { ok: false, reason: 'malformed' };
    outDrafts.push({ id: d.id, text: d.text });
  }
  const ids = Object.keys(attempts);
  if (ids.length > HANDOFF_LIMITS.attempts) return { ok: false, reason: 'malformed' };
  const outAttempts: Handoff['attempts'] = {};
  for (const id of ids) {
    const a = attempts[id];
    if (id === '__proto__' || id.length > HANDOFF_LIMITS.idChars) return { ok: false, reason: 'malformed' };
    if (!isObj(a) || !onlyKeys(a, HANDOFF_ATTEMPT_FIELDS) || typeof a.instance !== 'string' || a.instance === '') return { ok: false, reason: 'malformed' };
    if (typeof a.state !== 'string' || !(HANDOFF_ATTEMPT_STATES as readonly string[]).includes(a.state)) return { ok: false, reason: 'malformed' };
    // A posting attempt arrives ambiguous: its outcome is unknown here and the receiver posts nothing.
    Object.defineProperty(outAttempts, id, { value: { state: a.state === 'posting' ? 'ambiguous' : (a.state as HandoffAttemptState), instance: a.instance }, enumerable: true, writable: true, configurable: true });
  }
  if (deployment_id !== ctx.deploymentId) return { ok: false, reason: 'deployment_mismatch' };
  if (to !== ctx.ownEndpointId) return { ok: false, reason: 'wrong_target' };
  // The endpoint left must be one the receiver's own catalogue lists, and it must be where the message came from.
  const left = ctx.endpoints.find((e) => e.id === from);
  if (!left) return { ok: false, reason: 'unknown_origin' };
  if (left.origin !== senderOrigin) return { ok: false, reason: 'wrong_origin' };
  return { ok: true, handoff: { contract, deployment_id, from, to, drafts: outDrafts, attempts: outAttempts } };
}
