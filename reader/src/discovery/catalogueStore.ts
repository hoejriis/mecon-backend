/**
 * The verified catalogue store: what the Reader holds after a catalogue has passed `checkCatalogue`, kept in a
 * KvStore so a restart keeps it (sw-restart). It is the only place that adopts a catalogue, and adopts only a
 * checked one, so nothing else holds an unverified endpoint list.
 */
import type { KvStore } from '../storage/migrations';
import {
  catalogueState,
  checkCatalogue,
  isPrivateEntry,
  type Catalogue,
  type CatalogueEndpoint,
  type CatalogueRefusal,
  type CatalogueState,
  type Pinned,
} from './catalogue';
import { signedText } from './jcs';

export const HELD_KEY = 'discovery:held:v1';

/** The persisted record: the document in use, plus the canonical text of each form at the held version. */
interface Held {
  doc: Catalogue;
  /** The newest full-form entries only a full form carries: a later public form never removes them (cat-forms). */
  privateEntries: CatalogueEndpoint[];
  canonical: { public?: string; full?: string };
}

export type AcceptResult = { ok: true; version: number; changed: boolean } | { ok: false; reason: CatalogueRefusal };

export class CatalogueStore {
  private held: Held | null = null;

  constructor(
    private readonly kv: KvStore,
    private readonly clock: () => number,
  ) {}

  /** Reads the held record at start. A record that does not parse as one is ignored, never half used. */
  async load(): Promise<void> {
    const v = (await this.kv.get(HELD_KEY)) as Held | undefined;
    this.held = v && v.doc && typeof v.doc.version === 'number' && Array.isArray(v.doc.endpoints) && v.canonical ? v : null;
  }

  get catalogue(): Catalogue | null {
    return this.held?.doc ?? null;
  }

  get deploymentId(): string | null {
    return this.held?.doc.deployment_id ?? null;
  }

  get version(): number {
    return this.held?.doc.version ?? 0;
  }

  state(): CatalogueState {
    return catalogueState(this.held?.doc ?? null, this.clock());
  }

  /**
   * The endpoints of the held catalogue that may be used now: none when there is no catalogue or it is dead; a
   * stale one still counts (a Reader that has been offline is not locked out); revoked instances never.
   */
  endpoints(): CatalogueEndpoint[] {
    const h = this.held;
    if (!h || this.state() === 'dead') return [];
    const revoked = new Set(h.doc.revoked_instances);
    return [...h.doc.endpoints, ...h.privateEntries].filter((e) => !revoked.has(e.instance_id));
  }

  private pinned(): Pinned | null {
    const h = this.held;
    return h ? { deployment_id: h.doc.deployment_id, genesis_key: h.doc.genesis_key, id_form: h.doc.deployment_id_form ?? 'derived', root_key: h.doc.root_key, version: h.doc.version, canonical: h.canonical } : null;
  }

  /**
   * First catalogue, from the bootstrap origin, judged against the Deployment id of the invitation. `source` says
   * whether it was read from the Reader's own origin; a given Deployment id is accepted (and its pair pinned) only then.
   */
  async enrol(doc: unknown, invitedDeployment: string, source: 'own_origin' | 'other' = 'other'): Promise<AcceptResult> {
    const c = await checkCatalogue(doc, { now: this.clock(), invitedDeployment, source });
    if (!c.ok) return c;
    return this.adopt(doc as Catalogue, true);
  }

  /** A later catalogue, judged against what is held. A refused one changes nothing: the held one stays. */
  async accept(doc: unknown): Promise<AcceptResult> {
    if (!this.held) return { ok: false, reason: 'deployment_mismatch' };
    const c = await checkCatalogue(doc, { now: this.clock(), pinned: this.pinned() });
    if (!c.ok) return c;
    return this.adopt(doc as Catalogue, false);
  }

  private async adopt(doc: Catalogue, fresh: boolean): Promise<AcceptResult> {
    const prev = fresh ? null : this.held;
    const text = signedText(doc as unknown as Record<string, unknown>);
    const sameVersion = prev !== null && prev.doc.version === doc.version;
    const canonical = sameVersion ? { ...prev.canonical, [doc.form]: text } : { [doc.form]: text };
    // Entries only a full form carries are kept through a public form, unless their instance is revoked (cat-forms).
    let privateEntries: CatalogueEndpoint[] = [];
    const revoked = new Set(doc.revoked_instances);
    if (doc.form === 'public' && prev) {
      const inDoc = new Set(doc.endpoints.map((e) => e.id));
      privateEntries = [...prev.doc.endpoints, ...prev.privateEntries].filter((e) => isPrivateEntry(e) && !inDoc.has(e.id) && !revoked.has(e.instance_id));
      const seen = new Set<string>();
      privateEntries = privateEntries.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
    }
    // A full form replaces the document in use; a public form of the same version does not displace a full one.
    const keepFull = sameVersion && prev.doc.form === 'full' && doc.form === 'public';
    const next: Held = keepFull ? { ...prev, canonical } : { doc, privateEntries, canonical };
    const changed = !prev || prev.doc.version !== doc.version || prev.canonical[doc.form] !== text;
    this.held = next;
    await this.kv.put(HELD_KEY, next);
    return { ok: true, version: doc.version, changed };
  }

  /** Forgets everything (the Deployment was left). */
  async clear(): Promise<void> {
    this.held = null;
    await this.kv.delete(HELD_KEY);
  }
}
