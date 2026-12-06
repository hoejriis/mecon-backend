/**
 * Who sends: the identities a composer offers and the one it starts with.
 *
 * An identity that only receives (`send_authorization: receive_only`, a delegate) is never offered,
 * whichever path: it never sends. With Backend sending available, only identities the Backend lets
 * send (`can_send`) are offered. With it off, the connected device's own identity sends on a local
 * path, and the device-ownership check gates that path.
 *
 * The starting sender is, in order: the user's own pick; with Backend sending off, the identity the
 * connected device holds, when it is offered; the conversation's own identity; the Backend's primary (`primary: true`).
 * A Backend that serves the chat extensions and marks no primary leaves the choice to the user
 * (no default). A Backend that does not serve them leaves the first offered identity.
 */
import type { Identity } from '../api/types';

export function offeredSenders(identities: Identity[], backendSend: boolean): Identity[] {
  return identities.filter((i) => i.send_authorization !== 'receive_only' && (!backendSend || i.can_send));
}

export function chooseSender(i: {
  offered: Identity[];
  all: Identity[];
  picked: string | null;
  ownedByDevice: Identity | undefined;
  conversationIdentityId: string | null;
}): Identity | null {
  const byId = (id: string | null) => (id ? i.offered.find((x) => x.id === id) : undefined);
  const primary = i.offered.find((x) => x.primary === true);
  // `primary` is a chat extension: present on every identity of a Backend that serves them.
  const extensions = i.all.some((x) => x.primary !== undefined);
  // The device's identity only when it is offered: a receive-only or not-permitted one never sends.
  return byId(i.picked) ?? byId(i.ownedByDevice?.id ?? null) ?? byId(i.conversationIdentityId) ?? primary ?? (extensions ? null : (i.offered[0] ?? null));
}
