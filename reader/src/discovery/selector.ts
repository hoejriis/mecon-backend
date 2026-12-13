/**
 * Choosing an endpoint (contracts/endpoint-discovery/v1, "Monitoring and choosing"; rules sel-order, sel-eligible,
 * sel-session, sel-measured, sel-stay, sw-failover, sw-failback, sw-growth, sw-safe-point). Pure functions, so the
 * order and the hysteresis are read in one place and tested against the contract's own numbers.
 */
import type { EndpointKind } from './catalogue';

/** The contract's reference values, in seconds (its PARAMS). A change is a new version of the contract. */
export const PARAMS = {
  probe_interval_s: 15,
  probe_backoff_max_s: 60,
  down_after: 3,
  up_after: 3,
  window: 20,
  window_min: 10,
  degraded_below: 0.8,
  hold_down_s: 60,
  hold_down_max_s: 900,
  early_failure_s: 300,
  stable_reset_s: 600,
  throttle_down_after_s: 45,
} as const;

/**
 * The owner's order is local, cloud, proxy. A web client has no local candidate (it never probes one), so in
 * practice cloud then proxy; `local` keeps its rank here so the function is the contract's, not a web special case.
 */
export const KIND_RANK: Record<EndpointKind, number> = { local: 0, cloud: 1, proxy: 2 };

export type EndpointState = 'unknown' | 'up' | 'down' | 'refused' | 'unsupported';

/** What the selector needs to know of one endpoint. */
export interface Candidate {
  id: string;
  kind: EndpointKind;
  state: EndpointState;
  /** Up, but under 80 percent of the last 20 probes answered (with at least 10). */
  degraded: boolean;
  /** Measured round trip in ms; the catalogue's hint, or 0, until measured. */
  rttMs: number;
  /** Seconds since the endpoint became up; null when it is not up. */
  upSince: number | null;
  /** Consecutive answered probes. */
  oks: number;
  hasSession: boolean;
}

export const isCandidate = (c: Candidate) => c.state === 'up';

/**
 * Candidates best first. Only endpoints that are up; while any has a live session only those with one (sel-session).
 * A degraded endpoint ranks after every healthy one of any kind: measurement only demotes (sel-measured). Within a
 * kind the lower measured round trip, then the endpoint in use (sel-stay), then the id.
 */
export function rank(all: readonly Candidate[], activeId: string | null): Candidate[] {
  const up = all.filter(isCandidate);
  const sessioned = up.filter((c) => c.hasSession);
  const pool = sessioned.length ? sessioned : up;
  return [...pool].sort(
    (a, b) =>
      Number(a.degraded) - Number(b.degraded) ||
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      a.rttMs - b.rttMs ||
      (a.id === activeId ? -1 : b.id === activeId ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** The hold-down of an endpoint: 60 s, doubled for each early loss of it, to 900 s (sw-growth). */
export const holdDown = (earlyLosses: number): number => Math.min(PARAMS.hold_down_max_s, PARAMS.hold_down_s * 2 ** earlyLosses);

export type SwitchKind = 'initial' | 'recover' | 'failover' | 'failback';

export interface DecideInput {
  all: readonly Candidate[];
  activeId: string | null;
  activeSince: number | null;
  now: number;
  /** True once the client has chosen before in this run; with false the first choice has no hold-down (sw-restart). */
  hasChosen: boolean;
  /** True when the previous choice ended with no candidate (so the next is a recovery, not a failover). */
  hadNone: boolean;
  sendInFlight: boolean;
  earlyLosses: (id: string) => number;
}

export type Decision = { action: 'stay' } | { action: 'none' } | { action: 'switch'; to: string; kind: SwitchKind };

/**
 * Failover has no hysteresis: with no active endpoint, or one that is no longer a candidate, the best candidate is
 * taken at once. A better one is returned to (failback) only after it has answered three probes in a row, has been
 * up for the hold-down, the client has been on its current endpoint for the hold-down, and no send is in flight.
 */
export function decide(i: DecideInput): Decision {
  const ranked = rank(i.all, i.activeId);
  if (ranked.length === 0) return i.activeId === null ? { action: 'none' } : { action: 'stay' };
  const best = ranked[0]!;
  if (i.activeId === null) return { action: 'switch', to: best.id, kind: !i.hasChosen ? 'initial' : i.hadNone ? 'recover' : 'failover' };
  const here = ranked.findIndex((c) => c.id === i.activeId);
  if (here < 0) return { action: 'switch', to: best.id, kind: 'failover' };
  for (const t of ranked.slice(0, here)) {
    const hold = holdDown(i.earlyLosses(t.id));
    if (i.activeSince === null || i.now - i.activeSince < hold) continue;
    if (t.upSince === null || i.now - t.upSince < hold || t.oks < PARAMS.up_after) continue;
    if (i.sendInFlight) continue; // a return waits for a safe point (sw-safe-point)
    return { action: 'switch', to: t.id, kind: 'failback' };
  }
  return { action: 'stay' };
}
