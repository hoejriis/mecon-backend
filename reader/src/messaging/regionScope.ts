/**
 * The region scope of a Backend-path send (chat extensions, `GET /send-options`).
 *
 * The scope starts at the Backend's default and changes only by the user's choice. A scope wider
 * than the default is sent only after the user confirms it, every time it is chosen: the Reader
 * never widens a send by itself. The chosen scope is sent by id, so the send goes in exactly the
 * scope shown, or is refused.
 */
import type { RegionScope } from '../api/types';

export interface ScopeChoice {
  /** The scope the send goes in; null when the Backend lists none. */
  chosen: RegionScope | null;
  /** The Backend's default, for the confirmation text. */
  fallback: RegionScope | null;
  /** The chosen scope is wider than the default: the user must confirm before sending. */
  needsConfirm: boolean;
}

export function scopeChoice(scopes: RegionScope[], picked: string | null): ScopeChoice {
  const fallback = scopes.find((s) => s.default) ?? null;
  const chosen = (picked ? scopes.find((s) => s.id === picked) : undefined) ?? fallback;
  return { chosen, fallback, needsConfirm: Boolean(chosen?.wider_than_default) };
}

/** Narrowest first, as `breadth` orders them; ids are opaque and never compared. */
export function byBreadth(scopes: RegionScope[]): RegionScope[] {
  return [...scopes].sort((a, b) => a.breadth - b.breadth);
}
