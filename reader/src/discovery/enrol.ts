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
  /** The genesis public key of the invitation (its g field), or null when it carries none. */
  invitedGenesis?: string | null;
  ownOrigin: string;
  prime: (endpoints: readonly CatalogueEndpoint[], ownOrigin: string) => string[];
}): Promise<{ result: AcceptResult; primed: string[] }> {
  const store = new CatalogueStore(i.kv, i.nowS);
  await store.load();
  const result = await store.enrol(i.doc, i.invitedDeployment, i.invitedGenesis ?? null);
  return { result, primed: result.ok ? i.prime(store.endpoints(), i.ownOrigin) : [] };
}
