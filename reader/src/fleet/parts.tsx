import type { ReactNode } from 'react';
import type { Offer } from './reads';

/** A section of the device page, with its heading. */
export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="fleet-section" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  );
}

/** What a section says when its operation is not offered: never a control. */
export function OfferText({ offer, noun }: { offer: Exclude<Offer, { kind: 'available' }>; noun: string }) {
  const a = /^[aeiou]/.test(noun) ? 'an' : 'a';
  switch (offer.kind) {
    case 'loading':
      return <p className="state-body">Learning what this device offers…</p>;
    case 'unknown':
      return <p className="state-body">Whether this device offers {a} {noun} is not known: {offer.message}</p>;
    case 'not_served':
      return <p className="state-body">Not offered by this Backend{offer.reason ? `: ${offer.reason}` : '.'}</p>;
    case 'unsupported':
      return (
        <p className="state-body">
          This device does not support {a} {noun}.{offer.reason ? ` ${offer.reason}` : ''}
        </p>
      );
    case 'not_offered':
      return <p className="state-body">
          {a === 'an' ? 'An' : 'A'} {noun} is not offered to you for this device.
        </p>;
  }
}
