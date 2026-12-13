/**
 * Attempts bound to their instance (contracts/endpoint-discovery/v1, "Sends"; rules cmd-one, cmd-identity,
 * cmd-ambiguous, cmd-bound, cmd-recheck, cmd-explicit, cmd-draft). An attempt is bound to the instance it was first
 * posted to and is never posted to another one, automatically or at a switch, however long it stays ambiguous.
 * "Never resent automatically" means never to another Backend; the same attempt may be posted again to the same
 * Backend, which deduplicates it by the idempotency key. Drafts are never discarded or sent by a switch.
 */
import type { KvStore } from '../storage/migrations';

export const ATTEMPT_PREFIX = 'discovery:attempt:v1:';

export type LedgerPhase = 'posting' | 'waiting' | 'accepted' | 'ambiguous' | 'rejected';

export interface LedgerEntry {
  attemptId: string;
  draftId: string;
  /** The instance this attempt was first posted to. Never changes. */
  instanceId: string;
  phase: LedgerPhase;
  /** For a new attempt made on purpose after another: the attempt it names. */
  replaces: string | null;
}

export type BindResult = { ok: true; entry: LedgerEntry } | { ok: false; boundTo: string };

export class AttemptLedger {
  private entries = new Map<string, LedgerEntry>();

  constructor(private readonly kv: KvStore) {}

  async load(): Promise<void> {
    this.entries.clear();
    for (const key of await this.kv.keys(ATTEMPT_PREFIX)) {
      const v = (await this.kv.get(key)) as LedgerEntry | undefined;
      if (v && typeof v.attemptId === 'string' && typeof v.instanceId === 'string') this.entries.set(v.attemptId, v);
    }
  }

  get(attemptId: string): LedgerEntry | undefined {
    return this.entries.get(attemptId);
  }

  private async save(e: LedgerEntry): Promise<void> {
    this.entries.set(e.attemptId, e);
    await this.kv.put(ATTEMPT_PREFIX + e.attemptId, e);
  }

  /**
   * Binds an attempt to the instance it is about to be posted to. An attempt already bound to another instance is
   * refused: it is never posted anywhere else. The draft id and attempt id never change across a switch.
   */
  async bind(attemptId: string, draftId: string, instanceId: string, replaces: string | null = null): Promise<BindResult> {
    const held = this.entries.get(attemptId);
    if (held) return held.instanceId === instanceId ? { ok: true, entry: held } : { ok: false, boundTo: held.instanceId };
    const entry: LedgerEntry = { attemptId, draftId, instanceId, phase: 'posting', replaces };
    await this.save(entry);
    return { ok: true, entry };
  }

  /** True only for the instance the attempt is bound to (an unknown attempt is bound to none: it may not be posted). */
  mayPostTo(attemptId: string, instanceId: string): boolean {
    return this.entries.get(attemptId)?.instanceId === instanceId;
  }

  async settle(attemptId: string, phase: Exclude<LedgerPhase, 'posting'>): Promise<void> {
    const e = this.entries.get(attemptId);
    if (e) await this.save({ ...e, phase });
  }

  /** The active endpoint was lost: every attempt in flight on that instance is ambiguous (cmd-ambiguous). Nothing is resent. */
  async markLost(instanceId: string): Promise<void> {
    for (const e of this.entries.values()) if (e.instanceId === instanceId && e.phase === 'posting') await this.save({ ...e, phase: 'ambiguous' });
  }

  /** Every attempt held, for a handoff to another origin (state and bound instance only; never a request or a credential). */
  all(): LedgerEntry[] {
    return [...this.entries.values()];
  }

  /**
   * An attempt that arrived in a handoff, kept as it was: bound to the instance it was first posted to, never
   * rebound. A posting attempt arrives ambiguous (its outcome is unknown here) and nothing is posted by the
   * receiver (web-handoff). An attempt already held keeps its own record.
   */
  async adopt(attemptId: string, instanceId: string, phase: LedgerPhase): Promise<void> {
    if (this.entries.has(attemptId)) return;
    await this.save({ attemptId, draftId: '', instanceId, phase: phase === 'posting' ? 'ambiguous' : phase, replaces: null });
  }

  /** True while an attempt is being posted: a return to a better endpoint waits for it (sw-safe-point). */
  sendInFlight(): boolean {
    return [...this.entries.values()].some((e) => e.phase === 'posting');
  }

  /**
   * An attempt the user asks to check: allowed only to an endpoint of the instance it is bound to, by that action,
   * never by itself.
   */
  recheckTarget(attemptId: string, endpointInstanceId: string): boolean {
    const e = this.entries.get(attemptId);
    return !!e && e.phase === 'ambiguous' && e.instanceId === endpointInstanceId;
  }

  /**
   * A new attempt for the same draft, made only by an explicit user action, with a new attempt id; the old one stays
   * as it was and the new one names it. The new attempt is bound to the instance it is first posted to.
   */
  async newAttempt(draftId: string, newAttemptId: string, replaces: string, instanceId: string): Promise<BindResult> {
    if (!this.entries.has(replaces)) return { ok: false, boundTo: '' };
    return this.bind(newAttemptId, draftId, instanceId, replaces);
  }
}
