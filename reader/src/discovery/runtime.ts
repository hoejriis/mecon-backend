/**
 * The web Reader's endpoint discovery at run time (contracts/endpoint-discovery/v1; rules web-navigate,
 * web-handoff, web-no-local, rec-cursor, cmd-bound). It joins what the earlier parts built (verified catalogue,
 * identity probes and choice, attempt ledger, per-instance cursors) to the page:
 *
 *  - the monitor chooses an endpoint; when the choice is at another origin the Reader says so, hands its drafts
 *    and attempt records to a window of that origin and never navigates without the handoff having arrived;
 *  - a window opened for a handoff receives it, and posts nothing;
 *  - the event cursor and the send binding are those of the instance this origin is.
 *
 * The web Reader holds a session only at its own origin and never calls the grant or exchange routes: an origin it
 * has not signed in at needs a sign-in there (web-navigate). A deployment with no verified catalogue, or whose
 * catalogue does not list this origin, gets no runtime at all and nothing changes.
 */
import { AttemptLedger } from './attempts';
import { hostOf, type CatalogueEndpoint } from './catalogue';
import { CatalogueStore } from './catalogueStore';
import { CursorStore, type EventCursor } from './cursors';
import { buildHandoff, type Handoff, type HandoffDraft, type ReceiveContext } from './handoff';
import { receiveHandoff, sendHandoff, isHandoffWindow, type PeerWindow, type ReceiveEnv, type SendResult, type TransportEnv } from './handoffTransport';
import { fetchCatalogueFrom, probeIdentity, webMayUse, type ProbeDeps } from './identity';
import { EndpointMonitor, type Choice } from './monitor';
import type { KvStore } from '../storage/migrations';

export type Notice =
  /** The handoff is going to the window of the new origin. */
  | { phase: 'moving'; origin: string }
  /** The browser did not open the window without a tap: the user taps to open it. Nothing was moved. */
  | { phase: 'tap'; origin: string }
  /** The window of the new origin has the drafts and attempt records. */
  | { phase: 'moved'; origin: string }
  /** The handoff did not arrive. Everything is still here. */
  | { phase: 'failed'; origin: string; reason: 'timeout' | 'refused' }
  /** This window was opened to continue from another origin. */
  | { phase: 'arrived'; origin: string; drafts: number; uncertain: number };

export interface RuntimeState {
  notice: Notice | null;
  /** Drafts handed over to this window. In memory only, never written to storage. */
  importedDrafts: HandoffDraft[];
}

export interface RuntimeDeps {
  kv: KvStore;
  /** Seconds. */
  nowS: () => number;
  nowMs: () => number;
  /** This window's own origin. */
  ownOrigin: string;
  /** Used for the catalogue and identity routes only. */
  fetch: ProbeDeps['fetch'];
  /** Whether this window holds a session (at its own origin; it holds no other). */
  hasSession: () => boolean;
  transport: TransportEnv & { open(url: string): (PeerWindow & { closed?: boolean }) | null };
  /** Present in a window that may have been opened for a handoff. */
  receive?: ReceiveEnv & { hash: string; clearFragment(): void };
}

export class DiscoveryRuntime {
  readonly store: CatalogueStore;
  readonly ledger: AttemptLedger;
  readonly cursors: CursorStore;
  readonly monitor: EndpointMonitor;
  private state: RuntimeState = { notice: null, importedDrafts: [] };
  private listeners = new Set<() => void>();
  private draftSource: () => HandoffDraft[] = () => [];
  private moveSeq = 0;
  private pending: Choice | null = null;
  private stopReceive: (() => void) | null = null;

  private constructor(
    private readonly d: RuntimeDeps,
    store: CatalogueStore,
    ledger: AttemptLedger,
    cursors: CursorStore,
  ) {
    this.store = store;
    this.ledger = ledger;
    this.cursors = cursors;
    this.monitor = new EndpointMonitor({
      endpoints: () => store.endpoints(),
      catalogueState: () => store.state(),
      heldVersion: () => store.version,
      probe: (e) => probeIdentity(e, { fetch: d.fetch, nowMs: d.nowMs, deploymentId: store.deploymentId ?? '' }),
      refresh: async (e) => {
        const doc = await fetchCatalogueFrom(e, { fetch: d.fetch, ownOrigin: d.ownOrigin });
        if (doc) await store.accept(doc);
      },
      now: d.nowS,
      // A session is held at this window's own origin only; every other origin needs a sign-in there.
      hasSession: (id) => id === this.own()?.id && d.hasSession(),
      sendInFlight: () => ledger.sendInFlight(),
      onChoice: (c) => this.onChoice(c),
      onActiveLost: (_id, instanceId) => void ledger.markLost(instanceId),
    });
  }

  /** The runtime, or null when there is nothing to run: no verified catalogue, or none that lists this origin. */
  static async create(d: RuntimeDeps): Promise<DiscoveryRuntime | null> {
    const store = new CatalogueStore(d.kv, d.nowS);
    await store.load();
    if (!store.catalogue) return null;
    const ledger = new AttemptLedger(d.kv);
    const cursors = new CursorStore(d.kv);
    await Promise.all([ledger.load(), cursors.load()]);
    const rt = new DiscoveryRuntime(d, store, ledger, cursors);
    return rt.own() ? rt : null;
  }

  /** The endpoint of the verified catalogue this window is served from. */
  own(): CatalogueEndpoint | null {
    return this.store.endpoints().find((e) => e.origin === this.d.ownOrigin && webMayUse(e)) ?? null;
  }

  // ---- what MessagingContext uses

  /** The event cursor of the instance this origin is: never another instance's (rec-cursor). */
  get cursor(): EventCursor | null {
    const o = this.own();
    return o ? this.cursors.forInstance(o.instance_id) : null;
  }

  /** The send binding for `postAttempt`: an attempt is posted only while the endpoint in use is this instance (cmd-bound). */
  get binding(): { instanceId: string; current: () => string | null } | null {
    const o = this.own();
    if (!o) return null;
    return { instanceId: o.instance_id, current: () => this.monitor.getState().choice?.instanceId ?? o.instance_id };
  }

  setDraftSource(fn: () => HandoffDraft[]): () => void {
    this.draftSource = fn;
    return () => {
      if (this.draftSource === fn) this.draftSource = () => [];
    };
  }

  // ---- observable state
  getState = (): RuntimeState => this.state;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private set(patch: Partial<RuntimeState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  dismissNotice(): void {
    if (this.state.notice?.phase !== 'moving') this.set({ notice: null });
  }

  dismissDraft(id: string): void {
    this.set({ importedDrafts: this.state.importedDrafts.filter((x) => x.id !== id) });
  }

  // ---- life
  start(): void {
    this.monitor.start();
    const r = this.d.receive;
    if (r && isHandoffWindow(r.hash, r.opener)) {
      this.stopReceive = receiveHandoff(
        r,
        () => this.receiveContext(),
        (h) => void this.onHandoff(h),
      );
    }
  }

  stop(): void {
    this.monitor.stop();
    this.stopReceive?.();
    this.stopReceive = null;
  }

  /** Sign-out: a cursor belongs to a user, so every one goes. */
  async signedOut(): Promise<void> {
    await this.cursors.clearAll();
  }

  private receiveContext(): ReceiveContext | null {
    const o = this.own();
    const dep = this.store.deploymentId;
    return o && dep ? { deploymentId: dep, ownEndpointId: o.id, endpoints: this.store.endpoints() } : null;
  }

  // ---- leaving
  private onChoice(c: Choice): void {
    if (c.origin === this.d.ownOrigin) {
      this.pending = null;
      if (this.state.notice && this.state.notice.phase !== 'arrived') this.set({ notice: null });
      return;
    }
    void this.move(c);
  }

  /** Called again from a user tap when the browser would not open the window by itself. */
  retryMove(): void {
    const c = this.pending;
    if (c) void this.move(c);
  }

  private async move(c: Choice): Promise<void> {
    const own = this.own();
    const dep = this.store.deploymentId;
    if (!own || !dep) return;
    const seq = ++this.moveSeq;
    this.pending = c;
    this.set({ notice: { phase: 'moving', origin: c.origin } });
    // Drafts and attempt records, by name: no credential, session id or cursor is ever read into it.
    const handoff = buildHandoff({ deploymentId: dep, from: own.id, to: c.endpointId, drafts: this.draftSource(), ledger: this.ledger.all() });
    const r: SendResult = await sendHandoff(this.d.transport, { target: { origin: c.origin }, handoff });
    if (seq !== this.moveSeq) return;
    if (r === 'delivered') {
      this.pending = null;
      this.set({ notice: { phase: 'moved', origin: c.origin } });
    } else if (r === 'blocked') this.set({ notice: { phase: 'tap', origin: c.origin } });
    else this.set({ notice: { phase: 'failed', origin: c.origin, reason: r } });
  }

  // ---- entering
  private async onHandoff(h: Handoff): Promise<void> {
    const from = this.store.endpoints().find((e) => e.id === h.from);
    const known = new Set(this.state.importedDrafts.map((x) => x.id));
    const drafts = [...this.state.importedDrafts, ...h.drafts.filter((x) => !known.has(x.id) && x.text.trim() !== '')];
    const uncertain = Object.values(h.attempts).filter((a) => a.state === 'ambiguous' || a.state === 'waiting').length;
    this.set({ importedDrafts: drafts, notice: { phase: 'arrived', origin: from?.origin ?? '', drafts: drafts.length, uncertain } });
    this.d.receive?.clearFragment();
    // An attempt arrives as it was, bound to the instance it was first posted to; nothing is posted (posting arrives ambiguous).
    for (const [id, a] of Object.entries(h.attempts)) await this.ledger.adopt(id, a.instance, a.state);
  }
}

export const hostOfOrigin = (origin: string): string => hostOf(origin) + (/:\d+$/.test(origin) ? origin.slice(origin.lastIndexOf(':')) : '');
