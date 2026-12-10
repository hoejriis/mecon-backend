import { useEffect, useState, type ReactNode } from 'react';
import { OFFER_TTL_MAX, type DeviceManagementClient, type DmDeviceOffer, type DmPreview } from '../api/deviceManagement';
import { errorText } from '../devices/ManagedDevices';
import { at, isNotServed, refusalOf } from './reads';

/*
 * A device's assignment offers, as its Fleet Owner sees them (device-management/v1, dm-offer-read):
 * every offer in every state, newest first, ids and times only. Making and withdrawing one are
 * changes (DeviceChanges); the person offered the device answers it in their own Reader.
 */

/** The lifetimes the form offers; the contract's default and maximum is seven days (dm-offer-lifetime). */
export const OFFER_LIFETIMES: ReadonlyArray<{ label: string; seconds: number }> = [
  { label: '7 days', seconds: OFFER_TTL_MAX },
  { label: '1 day', seconds: 86400 },
  { label: '1 hour', seconds: 3600 },
];

export type AssignmentOffersLoad =
  | { status: 'loading' }
  | { status: 'ready'; items: DmDeviceOffer[] }
  | { status: 'not_served' }
  | { status: 'refused'; title: string; message: string; requestId: string | null }
  | { status: 'error'; message: string; requestId: string | null };

/** Reads the device's offers, again whenever `tick` changes (after an offer or a withdrawal is applied). */
export function useAssignmentOffers(dm: DeviceManagementClient, deviceId: string, enabled: boolean, tick: number): AssignmentOffersLoad {
  const [load, setLoad] = useState<AssignmentOffersLoad>({ status: 'loading' });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    // The list shown stays until the new one arrives; the first read starts from `loading`.
    dm.listDeviceOffers(deviceId).then(
      (list) => {
        if (live) setLoad({ status: 'ready', items: list.items });
      },
      (e: unknown) => {
        if (!live) return;
        if (isNotServed(e)) return setLoad({ status: 'not_served' });
        const refusal = refusalOf(e);
        setLoad(refusal ? { status: 'refused', ...refusal } : { status: 'error', ...errorText(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [dm, deviceId, enabled, tick]);
  return load;
}

/** The device's pending offer, if any: the contract allows one at most (dm-offer-one-pending). */
export function pendingOffer(load: AssignmentOffersLoad): DmDeviceOffer | null {
  return load.status === 'ready' ? (load.items.find((o) => o.state === 'pending') ?? null) : null;
}

const STATE_TEXT: Record<DmDeviceOffer['state'], string> = {
  pending: 'Pending: waiting for an answer',
  accepted: 'Accepted',
  declined: 'Declined',
  withdrawn: 'Withdrawn',
  expired: 'Expired',
};

function when(o: DmDeviceOffer): string {
  if (o.state === 'accepted' || o.state === 'declined') return o.answered_at !== undefined ? `, ${at(o.answered_at)}` : '';
  if (o.state === 'withdrawn') return o.withdrawn_at !== undefined ? `, ${at(o.withdrawn_at)}` : '';
  if (o.state === 'expired') return `, ${at(o.expires_at)}`;
  return `; expires ${at(o.expires_at)}`;
}

export function AssignmentOfferList({ load }: { load: AssignmentOffersLoad }): ReactNode {
  switch (load.status) {
    case 'loading':
      return (
        <p className="state-body" role="status">
          Reading the device's offers…
        </p>
      );
    case 'not_served':
      return <p className="state-body">This Backend does not serve the device's offers.</p>;
    case 'refused':
    case 'error':
      return (
        <p className="notice" role="alert">
          The device's offers could not be read: {load.message}
          {load.requestId ? ` (request ID ${load.requestId})` : ''}.
        </p>
      );
    case 'ready':
      if (load.items.length === 0) return <p className="state-body">This device has not been offered to anyone.</p>;
      return (
        <ul className="cap-list" aria-label="Offers of this device">
          {load.items.map((o) => (
            <li key={o.id}>
              <strong>{o.id}</strong> to {o.offered_to ?? o.account_id}, by {o.offered_by}, made {at(o.created_at)}: {STATE_TEXT[o.state]}
              {when(o)}
            </li>
          ))}
        </ul>
      );
  }
}

function Item({ label, value }: { label: string; value: string }) {
  return (
    <li>
      <span>{label}</span> <span>{value}</span>
    </li>
  );
}

export function offerPreview(p: DmPreview): ReactNode {
  const c = p.change;
  return (
    <ul className="cap-list" aria-label="What the offer does">
      <Item label="Offered to" value={c.offer_account_id ?? c.offer_address ?? 'Not named by the preview'} />
      <Item
        label="Expires"
        value={
          c.offer_expires_at !== undefined
            ? `${at(c.offer_expires_at)} if applied now (counted from the apply)`
            : 'Not named by the preview'
        }
      />
      <Item label="Withdraws" value={c.withdraws_offer_id ? `The pending offer ${c.withdraws_offer_id}` : 'Nothing: no offer is pending'} />
      <Item label="The device" value="Stays unassigned until the person accepts the offer in their Reader" />
    </ul>
  );
}

export function withdrawPreview(p: DmPreview): ReactNode {
  const c = p.change;
  return (
    <ul className="cap-list" aria-label="What the withdrawal does">
      <Item label="Offer" value={c.offer_id ?? 'Not named by the preview'} />
      <Item label="Offered to" value={c.offer_account_id ?? c.offer_address ?? 'Not named by the preview'} />
      <Item label="Afterwards" value="The person can no longer accept it" />
    </ul>
  );
}
