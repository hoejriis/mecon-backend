/**
 * The region scope of a Backend-path send (chat extensions, `GET /send-options`).
 *
 * The scope starts at the Backend's default and changes only by the user's choice. A scope wider
 * than the default is sent only after the user confirms it, every time it is chosen: the Reader
 * never widens a send by itself. The chosen scope is sent by id, so the send goes in exactly the
 * scope shown, or is refused. A pick that a later read no longer lists is not replaced by the
 * default (which may be wider): the send is blocked until the user picks again.
 */
import type { RegionScope } from '../api/types';

export interface ScopeChoice {
  /** The scope the send goes in; null when the Backend lists none. */
  chosen: RegionScope | null;
  /** The Backend's default, for the confirmation text. */
  fallback: RegionScope | null;
  /** The chosen scope is wider than the default: the user must confirm before sending. */
  needsConfirm: boolean;
  /** The user's pick is no longer offered: nothing is chosen, and nothing is sent until they pick again. */
  pickGone: boolean;
}

export function scopeChoice(scopes: RegionScope[], picked: string | null): ScopeChoice {
  const fallback = scopes.find((s) => s.default) ?? null;
  if (picked === null) return { chosen: fallback, fallback, needsConfirm: Boolean(fallback?.wider_than_default), pickGone: false };
  const chosen = scopes.find((s) => s.id === picked) ?? null;
  return { chosen, fallback, needsConfirm: Boolean(chosen?.wider_than_default), pickGone: chosen === null };
}

/** Narrowest first, as `breadth` orders them; ids are opaque and never compared. */
export function byBreadth(scopes: RegionScope[]): RegionScope[] {
  return [...scopes].sort((a, b) => a.breadth - b.breadth);
}
