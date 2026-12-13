/**
 * The endpoint monitor: probes every endpoint the verified catalogue lists that a web client may use, keeps each
 * one's status and measured availability, and applies the selector. It makes NO request to anything but the
 * identity route (and, when an answer names a newer catalogue, the catalogue route) and it never sends a command
 * or a credential: the choice it publishes is a state and a hook, and acting on it (moving to another origin by
 * navigation, with a handoff and a notice) is the next slice. Rules: web-no-local, tls-web, id-proof, id-rate,
 * id-catalogue-version, cat-update, cat-revoked, sel-*, sw-*, part-client.
 */
import type { CatalogueEndpoint, CatalogueState } from './catalogue';
import type { IdentityAnswer, IdentityRefusal, ProbeOutcome } from './identity';
import { webMayUse } from './identity';
import { decide, holdDown, PARAMS, type Candidate, type EndpointState, type SwitchKind } from './selector';

export interface EndpointStatus extends Candidate {
  instanceId: string;
  origin: string;
  refusal: IdentityRefusal | null;
  authzAgeS: number | null;
  idScope: IdentityAnswer['id_scope'] | null;
}

/** The endpoint the client should be on, and why. Slice 4 acts on a change of this value. */
export interface Choice {
  endpointId: string;
  instanceId: string;
  origin: string;
  kind: SwitchKind;
  /** Seconds, on the monitor's clock. */
  since: number;
  /** The endpoint it replaced, null for the first. */
  from: { endpointId: string; instanceId: string; origin: string } | null;
}

export interface MonitorState {
  choice: Choice | null;
  /** No endpoint is up: the app, cache and drafts are still there, nothing is sent (sel-none, part-client). */
  noEndpoint: boolean;
  /** The chosen endpoint has no live session: the Reader asks for a sign-in there and sends nothing meanwhile. */
  needsSignIn: boolean;
  endpoints: EndpointStatus[];
  catalogue: CatalogueState;
}

export interface MonitorDeps {
  /** The usable endpoints of the verified catalogue, read every round (so a catalogue change is seen at once). */
  endpoints: () => CatalogueEndpoint[];
  catalogueState: () => CatalogueState;
  heldVersion: () => number;
  probe: (e: CatalogueEndpoint) => Promise<ProbeOutcome>;
  /** Fetches and adopts the catalogue this endpoint serves; the monitor reads `heldVersion` afterwards. */
  refresh: (e: CatalogueEndpoint) => Promise<void>;
  /** Seconds. */
  now: () => number;
  hasSession: (endpointId: string) => boolean;
  /** A send is in flight on the active endpoint: a return waits (sw-safe-point). */
  sendInFlight: () => boolean;
  /** The hook slice 4 attaches to: called once per change of choice. */
  onChoice?: (choice: Choice) => void;
  /** The active endpoint was lost: a send in flight on it is ambiguous from now on (cmd-ambiguous). */
  onActiveLost?: (endpointId: string, instanceId: string) => void;
}

interface Rec extends EndpointStatus {
  fails: number;
  window: number[];
  nextAt: number;
  lastProven: number;
  hintRtt: number;
}

export class EndpointMonitor {
  private recs = new Map<string, Rec>();
  private activeId: string | null = null;
  private activeSince: number | null = null;
  private hasChosen = false;
  private hadNone = false;
  private choice: Choice | null = null;
  private noneUpRounds = 0;
  private early = new Map<string, number>();
  private listeners = new Set<() => void>();
  private snapshot: MonitorState;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private busy: Promise<void> | null = null;

  constructor(private readonly d: MonitorDeps) {
    this.snapshot = this.build();
  }

  // ---- observable state (useSyncExternalStore-compatible)
  getState = (): MonitorState => this.snapshot;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private publish(): void {
    this.snapshot = this.build();
    for (const l of this.listeners) l();
  }

  private build(): MonitorState {
    const endpoints = [...this.recs.values()].map(({ id, kind, state, degraded, rttMs, upSince, oks, hasSession, instanceId, origin, refusal, authzAgeS, idScope }) => ({
      id, kind, state, degraded, rttMs, upSince, oks, hasSession, instanceId, origin, refusal, authzAgeS, idScope,
    }));
    const noEndpoint = this.activeId === null && !endpoints.some((e) => e.state === 'up');
    const active = this.activeId ? this.recs.get(this.activeId) : undefined;
    return { choice: this.choice, noEndpoint, needsSignIn: !!active && !this.d.hasSession(active.id), endpoints, catalogue: this.d.catalogueState() };
  }

  // ---- catalogue changes: a new endpoint is adopted unknown; an absent or revoked one is forgotten (cat-update, cat-revoked)
  private sync(): void {
    const now = this.d.now();
    const listed = new Map(this.d.endpoints().map((e) => [e.id, e]));
    for (const id of [...this.recs.keys()]) {
      if (!listed.has(id)) {
        const r = this.recs.get(id)!;
        this.recs.delete(id);
        this.early.delete(id);
        if (this.activeId === id) this.loseActive(r, now, false);
      }
    }
    for (const e of listed.values()) {
      const supported = webMayUse(e);
      const r = this.recs.get(e.id) ?? {
        id: e.id, kind: e.kind, state: (supported ? 'unknown' : 'unsupported') as EndpointState, degraded: false, rttMs: e.rtt_hint_ms ?? 0,
        upSince: null, oks: 0, hasSession: false, instanceId: e.instance_id, origin: e.origin, refusal: null, authzAgeS: null, idScope: null,
        fails: 0, window: [], nextAt: now, lastProven: now, hintRtt: e.rtt_hint_ms ?? 0,
      };
      // An entry whose key, instance or origin changed is a different endpoint: what was proven of it is void.
      if (r.instanceId !== e.instance_id || r.origin !== e.origin || r.kind !== e.kind) {
        Object.assign(r, { state: supported ? 'unknown' : 'unsupported', upSince: null, oks: 0, fails: 0, window: [], refusal: null, kind: e.kind, instanceId: e.instance_id, origin: e.origin });
        if (this.activeId === r.id) this.loseActive(r, now, false);
      }
      r.hintRtt = e.rtt_hint_ms ?? 0;
      this.recs.set(e.id, r);
    }
  }

  // ---- probing
  private availability(r: Rec): number {
    return r.window.length < PARAMS.window_min ? 1 : r.window.reduce((a, b) => a + b, 0) / r.window.length;
  }

  private push(r: Rec, v: 0 | 1): void {
    r.window.push(v);
    if (r.window.length > PARAMS.window) r.window.shift();
    r.degraded = r.state === 'up' && this.availability(r) < PARAMS.degraded_below;
  }

  private loseActive(r: Rec, now: number, early = true): void {
    if (early && this.activeSince !== null && now - this.activeSince < PARAMS.early_failure_s) this.early.set(r.id, (this.early.get(r.id) ?? 0) + 1);
    this.activeId = null;
    this.activeSince = null;
    this.d.onActiveLost?.(r.id, r.instanceId);
  }

  private refuse(r: Rec, reason: IdentityRefusal, now: number): void {
    r.state = 'refused';
    r.refusal = reason;
    r.fails = 0;
    r.oks = 0;
    r.upSince = null;
    r.degraded = false;
    if (this.activeId === r.id) this.loseActive(r, now);
  }

  private fail(r: Rec, now: number): void {
    this.push(r, 0);
    r.fails += 1;
    r.oks = 0;
    if (r.state === 'refused') return;
    if (r.fails >= PARAMS.down_after && r.state !== 'down') {
      r.state = 'down';
      r.upSince = null;
      r.degraded = false;
      if (this.activeId === r.id) this.loseActive(r, now);
    }
  }

  private async probeOne(listed: CatalogueEndpoint, r: Rec): Promise<void> {
    const out = await this.d.probe(listed);
    const now = this.d.now();
    // The catalogue may have changed under the probe (a refresh, a revocation): an answer for an entry that is gone is dropped.
    if (this.recs.get(r.id) !== r) return;
    r.nextAt = now + PARAMS.probe_interval_s;
    switch (out.kind) {
      case 'unsupported':
        r.state = 'unsupported';
        return;
      case 'throttled':
        // A 429 is no answer: it counts no failure for an endpoint that is up and neither proves nor fails one that is not.
        r.nextAt = now + out.retryAfterS;
        if (r.state === 'up' && now - r.lastProven > PARAMS.throttle_down_after_s) {
          r.state = 'down';
          r.upSince = null;
          r.oks = 0;
          if (this.activeId === r.id) this.loseActive(r, now);
        }
        return;
      case 'fail':
        this.fail(r, now);
        return;
      case 'refused':
        this.refuse(r, out.reason, now);
        return;
      case 'ok': {
        // An answer that names a newer catalogue than the one held: fetch it first (id-catalogue-version). An
        // endpoint that cannot show one of at least that version is refused and gets nothing.
        if (out.answer.catalogue_version > this.d.heldVersion()) {
          await this.d.refresh(listed);
          this.sync();
          if (this.recs.get(r.id) !== r) return;
          if (this.d.heldVersion() < out.answer.catalogue_version) return this.refuse(r, 'catalogue_unproven', this.d.now());
        }
        r.refusal = null;
        this.push(r, 1);
        r.fails = 0;
        r.oks += 1;
        r.lastProven = now;
        r.rttMs = out.rttMs;
        r.authzAgeS = out.answer.authz_age_s;
        r.idScope = out.answer.id_scope;
        if (r.state !== 'up') {
          r.state = 'up';
          r.upSince = now;
          r.oks = 1;
        }
        r.degraded = this.availability(r) < PARAMS.degraded_below;
        return;
      }
    }
  }

  /** Probes every endpoint that is due, then chooses. Calls overlap safely: a second call waits for the first. */
  round(): Promise<void> {
    const run = async () => {
      this.sync();
      const now = this.d.now();
      const due = this.d.endpoints().filter((e) => (this.recs.get(e.id)?.nextAt ?? 0) <= now && this.recs.get(e.id)?.state !== 'unsupported');
      await Promise.all(due.map((e) => this.probeOne(e, this.recs.get(e.id)!)));
      this.choose();
    };
    const next = (this.busy ?? Promise.resolve()).then(run, run);
    this.busy = next.catch(() => undefined);
    return next;
  }

  /** A network change probes every endpoint at once. It resets no hold-down (sw-roam). */
  networkChanged(): Promise<void> {
    const now = this.d.now();
    for (const r of this.recs.values()) r.nextAt = now;
    return this.round();
  }

  /** The active endpoint's connection was refused or closed: it is lost at once, without waiting for three probes (sw-failover). */
  connectionLost(endpointId: string): void {
    const r = this.recs.get(endpointId);
    if (!r || r.state === 'unsupported') return;
    const now = this.d.now();
    r.state = 'down';
    r.upSince = null;
    r.oks = 0;
    r.degraded = false;
    r.nextAt = now;
    if (this.activeId === endpointId) this.loseActive(r, now);
    this.choose();
  }

  // ---- choosing
  private choose(): void {
    const now = this.d.now();
    // 600 s on an endpoint forgets its early losses (sw-growth).
    if (this.activeId && this.activeSince !== null && now - this.activeSince >= PARAMS.stable_reset_s) this.early.delete(this.activeId);
    for (const r of this.recs.values()) r.hasSession = this.d.hasSession(r.id);
    const dec = decide({
      all: [...this.recs.values()],
      activeId: this.activeId,
      activeSince: this.activeSince,
      now,
      hasChosen: this.hasChosen,
      hadNone: this.hadNone,
      sendInFlight: this.d.sendInFlight(),
      earlyLosses: (id) => this.early.get(id) ?? 0,
    });
    if (dec.action === 'none') {
      if (this.hasChosen) this.hadNone = true;
    } else if (dec.action === 'switch') {
      const to = this.recs.get(dec.to)!;
      const from = this.choice ? { endpointId: this.choice.endpointId, instanceId: this.choice.instanceId, origin: this.choice.origin } : null;
      this.activeId = to.id;
      this.activeSince = now;
      this.hasChosen = true;
      this.hadNone = false;
      this.choice = { endpointId: to.id, instanceId: to.instanceId, origin: to.origin, kind: dec.kind, since: now, from };
      this.publish();
      this.d.onChoice?.(this.choice);
      return;
    }
    this.publish();
  }

  /** The seconds to the next round: 15 while an endpoint is up; 15, 30 then 60 while none is (sel-none). */
  intervalS(): number {
    if (this.noneUpRounds === 0) return PARAMS.probe_interval_s;
    return Math.min(PARAMS.probe_backoff_max_s, PARAMS.probe_interval_s * 2 ** Math.min(this.noneUpRounds - 1, 2));
  }

  /** Starts probing on a timer; every round re-arms the next. */
  start(setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        await this.round();
      } catch {
        // A probe never throws out of the loop: a failure is a failed probe.
      }
      const anyUp = [...this.recs.values()].some((r) => r.state === 'up');
      this.noneUpRounds = anyUp ? 0 : this.noneUpRounds + 1;
      if (this.running) this.timer = setTimer(() => void loop(), this.intervalS() * 1000);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** For tests and the status screen: the hold-down now applying to an endpoint. */
  holdDownOf(endpointId: string): number {
    return holdDown(this.early.get(endpointId) ?? 0);
  }
}
