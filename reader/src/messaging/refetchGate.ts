/**
 * Coalesces refetches of one resource. At most one fetch is in flight; after a fetch ends no new
 * one starts for `windowMs`; requests that arrive meanwhile only mark the resource dirty and are
 * served by exactly one trailing fetch when the window ends. While the page is hidden nothing
 * runs; the dirty mark is kept and served once the page is visible again (`poke`).
 */
export const REFETCH_WINDOW_MS = 2000;
/** A server-sent Retry-After is honoured up to this long. */
export const MAX_RETRY_DELAY_MS = 60_000;

/** What a gated fetch returns: nothing, or `{ retryAfterMs }` when the server said "try again later". */
export type GateOutcome = void | { retryAfterMs: number; failed?: boolean };
/** Consecutive failed fetches after which the gate waits for the next event or a visible poke. */
export const MAX_CONSECUTIVE_FAILURES = 3;

export interface RefetchGateOptions {
  windowMs?: number;
  hidden?: () => boolean;
  now?: () => number;
}

export class RefetchGate {
  private fn: (() => Promise<GateOutcome>) | null = null;
  private dirty = false;
  private inflight = false;
  private gen = 0;
  private notBefore = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  /** Too many failures in a row: wait for the next event or a visible poke. */
  private halted = false;
  private disposed = false;
  private readonly windowMs: number;
  private readonly hidden: () => boolean;
  private readonly now: () => number;

  constructor(o: RefetchGateOptions = {}) {
    this.windowMs = o.windowMs ?? REFETCH_WINDOW_MS;
    this.hidden = o.hidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
    this.now = o.now ?? Date.now;
  }

  /** A live event: mark dirty and fetch when the gate allows. */
  request(fn: () => Promise<GateOutcome>): void {
    this.fn = fn;
    this.dirty = true;
    this.resume();
    this.pump();
  }

  /** The page may have become visible, or a timer fired: serve a dirty mark if the gate allows. */
  poke(): void {
    this.resume();
    this.pump();
  }

  /**
   * An explicit user action: fetches now, ignoring the window and the hidden state, unless one is
   * already in flight, in which case it is served by the trailing fetch.
   */
  prompt(fn: () => Promise<GateOutcome>): void {
    this.fn = fn;
    this.resume();
    if (this.inflight) {
      this.dirty = true;
      return;
    }
    this.start(fn);
  }

  /** A resync: whatever is pending is dropped, the fetch starts now and supersedes one in flight. */
  reset(fn: () => Promise<GateOutcome>): void {
    this.fn = fn;
    this.resume();
    this.start(fn); // clears the dirty mark and any timer
  }

  /** Forget everything pending (state was cleared). */
  clear(): void {
    this.cancelTimer();
    this.dirty = false;
    this.gen++;
    this.inflight = false;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private resume(): void {
    this.failures = 0;
    this.halted = false;
  }

  private pump(): void {
    if (this.disposed || this.halted || !this.dirty || !this.fn || this.inflight || this.hidden()) return;
    const wait = this.notBefore - this.now();
    if (wait > 0) {
      if (this.timer === undefined) {
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.pump();
        }, wait);
      }
      return;
    }
    this.start(this.fn);
  }

  private start(fn: () => Promise<GateOutcome>): void {
    this.cancelTimer();
    this.dirty = false;
    this.inflight = true;
    const g = ++this.gen;
    void fn().then(
      (out) => this.finish(g, out),
      () => this.finish(g, undefined),
    );
  }

  private finish(g: number, out: GateOutcome): void {
    if (g !== this.gen || this.disposed) return; // superseded by a reset or cleared
    this.inflight = false;
    this.notBefore = this.now() + this.windowMs;
    if (out) {
      this.dirty = true;
      // Too many failures in a row: stop retrying; the next event or a visible poke starts again.
      if (out.failed && ++this.failures >= MAX_CONSECUTIVE_FAILURES) this.halted = true;
      const after = Math.min(Math.max(out.retryAfterMs, 0), MAX_RETRY_DELAY_MS);
      this.notBefore = Math.max(this.notBefore, this.now() + after);
    }
    this.pump();
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
