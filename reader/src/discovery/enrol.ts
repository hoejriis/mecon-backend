/**
 * Enrolment of a web Reader in a Deployment's endpoints (contracts/endpoint-discovery/v1, "Bootstrap and
 * enrolment"): the first catalogue is judged against the Deployment id of the invitation and, only if it is
 * accepted, every other cloud and proxy origin is primed (its shell and service worker are installed before they
 * are needed). A refused catalogue primes nothing. This makes no request: the caller fetched the document.
 */
import type { CatalogueEndpoint } from './catalogue';
import { CatalogueStore, type AcceptResult } from './catalogueStore';
import type { KvStore } from '../storage/migrations';

export async function enrolEndpoints(i: {
  kv: KvStore;
  nowS: () => number;
  doc: unknown;
  invitedDeployment: string;
  ownOrigin: string;
  /** The origin the document was fetched from. A given Deployment id (cat-given-pin) is accepted only when it is `ownOrigin`. */
  fromOrigin?: string;
  prime: (endpoints: readonly CatalogueEndpoint[], ownOrigin: string) => string[];
}): Promise<{ result: AcceptResult; primed: string[] }> {
  const store = new CatalogueStore(i.kv, i.nowS);
  await store.load();
  const source = i.fromOrigin !== undefined && i.fromOrigin !== '' && i.fromOrigin === i.ownOrigin ? 'own_origin' : 'other';
  const result = await store.enrol(i.doc, i.invitedDeployment, source);
  return { result, primed: result.ok ? i.prime(store.endpoints(), i.ownOrigin) : [] };
}
