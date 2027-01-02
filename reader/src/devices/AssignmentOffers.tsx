import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';
import type { AssignmentOffer } from '../api/types';

/** Refusals of an accept after which only a decline is offered: the person cannot change what stands in the way. */
const DECLINE_ONLY: ReadonlySet<string> = new Set(['offer_authority_lost', 'device_assigned', 'user_not_in_fleet']);
/** Refusals of an accept that leave the offer open: the list has not changed, so it is not read again. */
const STILL_OPEN: ReadonlySet<string> = new Set([...DECLINE_ONLY, 'assignment_limit', 'device_busy']);

/** One plain sentence for each reason the contract gives for an offer that cannot be answered. */
export function offerErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'offer_expired':
        return 'This offer has expired.';
      case 'offer_answered':
        return 'This offer has already been answered.';
      case 'offer_withdrawn':
        return 'The offer was withdrawn.';
      case 'offer_authority_lost':
        return 'The sender can no longer assign this device. You can only decline the offer.';
      case 'device_assigned':
        return 'This device is now assigned to another account.';
      case 'user_not_in_fleet':
        return 'You are no longer a member of the fleet this device belongs to. You can only decline the offer.';
      case 'assignment_limit':
        return 'You already have five devices, the most one account can have. Give one back before you accept this one.';
      case 'device_busy':
        return 'This device is being updated. Accept the offer again when the update has ended.';
      case 'conflict':
        return 'This answer clashes with an earlier one. Reload and try again.';
      case 'not_found':
        return 'This offer is no longer available.';
      default:
        if (e.status === 404) return 'This offer is no longer available.';
    }
    return 'The offer could not be answered. Try again later.';
  }
  return 'The offer could not be answered. Check your connection and try again.';
}

const ROLE_TEXT: Record<AssignmentOffer['device']['role'], string> = {
  companion: 'Companion',
  repeater: 'Repeater',
  room_server: 'Room server',
  unknown: 'Device',
};

function key(): string {
  return `offer-${crypto.randomUUID()}`;
}

/**
 * Device assignment offers made to the signed-in person: a section at the top of Device Settings,
 * shown only when the session advertises `assignment_offers` as available and there is at least one
 * open offer. Accepting asks for a confirmation first. An answer's Idempotency-Key is kept per offer
 * and answer, so a repeat after an unknown outcome replays the same answer, never a second one.
 */
export function AssignmentOffers() {
  const { session, api, loadDevices } = useAuth();
  const available = session?.capabilities.assignment_offers === 'available';
  const [offers, setOffers] = useState<AssignmentOffer[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  // Offers an accept was refused for for a reason in DECLINE_ONLY: decline only.
  const [declineOnly, setDeclineOnly] = useState<ReadonlySet<string>>(new Set());
  const [done, setDone] = useState<string | null>(null);
  const keys = useRef(new Map<string, string>());

  const load = useCallback(async () => {
    try {
      const list = await api.listAssignmentOffers();
      setOffers(list.items.filter((o) => o.state === 'pending'));
    } catch {
      /* the section stays as it was; nothing is invented */
    }
  }, [api]);

  useEffect(() => {
    if (available) void load();
  }, [available, load]);

  if (!available || offers.length === 0) return done ? <p role="status" className="state-body">{done}</p> : null;

  const answer = async (o: AssignmentOffer, what: 'accept' | 'decline') => {
    const k = `${o.id}/${what}`;
    if (!keys.current.has(k)) keys.current.set(k, key());
    setBusy(o.id);
    setNotes((n) => ({ ...n, [o.id]: '' }));
    try {
      if (what === 'accept') await api.acceptAssignmentOffer(o.id, keys.current.get(k)!);
      else await api.declineAssignmentOffer(o.id, keys.current.get(k)!);
      setConfirming(null);
      setDone(what === 'accept' ? `${o.device.label} is now assigned to you.` : `You declined the offer for ${o.device.label}.`);
      await load();
      if (what === 'accept') await loadDevices();
    } catch (e) {
      // A definite refusal is final for this key; a network failure keeps it for the repeat.
      if (e instanceof ApiError) keys.current.delete(k);
      setConfirming(null);
      setNotes((n) => ({ ...n, [o.id]: offerErrorText(e) }));
      if (e instanceof ApiError && DECLINE_ONLY.has(e.code)) setDeclineOnly((d) => new Set(d).add(o.id));
      if (e instanceof ApiError && e.status !== 401 && !STILL_OPEN.has(e.code)) await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="offers-h" className="offers">
      <h3 id="offers-h">Device offers</h3>
      <p className="state-body">Someone has offered you these devices. A device is assigned to you only if you accept.</p>
      {done && <p role="status" className="state-body">{done}</p>}
      <ul className="offer-list">
        {offers.map((o) => {
          return (
            <li key={o.id} aria-label={`Offer for ${o.device.label}`}>
              <strong>{o.device.label}</strong> <span className="state-body">({ROLE_TEXT[o.device.role]})</span>
              <p className="state-body">
                Offered by {o.offered_by.display_name}. Expires <time dateTime={o.expires_at}>{new Date(o.expires_at).toLocaleString()}</time>.
              </p>
              {notes[o.id] && (
                <p role="alert" className="notice">
                  {notes[o.id]}
                </p>
              )}
              {confirming === o.id ? (
                <p>
                  Assign {o.device.label} to your account?{' '}
                  <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => void answer(o, 'accept')}>
                    Confirm accept
                  </button>
                  <button type="button" className="btn btn-small btn-secondary" disabled={busy !== null} onClick={() => setConfirming(null)}>
                    Cancel
                  </button>
                </p>
              ) : (
                <p>
                  {!declineOnly.has(o.id) && (
                    <button type="button" className="btn btn-small" disabled={busy !== null} onClick={() => setConfirming(o.id)}>
                      Accept
                    </button>
                  )}
                  <button type="button" className="btn btn-small btn-secondary" disabled={busy !== null} onClick={() => void answer(o, 'decline')}>
                    Decline
                  </button>
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
