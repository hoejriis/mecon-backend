/**
 * Enrolment of a web Reader in a Deployment's endpoints (contracts/endpoint-discovery/v1, "Bootstrap and
 * enrolment"): the first catalogue is judged against the Deployment id of the invitation and, only if it is
 * accepted, every other cloud and proxy origin is primed (its shell and service worker are installed before they
 * are needed). A refused catalogue primes nothing. This makes no request: the caller fetched the document.
 */
import type { CatalogueEndpoint } from './catalogue';
import { CatalogueStore, type AcceptResult } from './catalogueStore';
import type { KvStore } from '../storage/migrations';
import { CATALOGUE_ROUTE } from './identity';

const BOOTSTRAP_TIMEOUT_MS = 10_000;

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

/**
 * Enrolment from an invitation's bootstrap origin: fetches the catalogue from it (no redirect; the invite token only in
 * the `Mecon-Invite` header, only on this fetch; a cookie only to the Reader's own origin) and enrols with that origin
 * as the source, so a given Deployment id is accepted when the bootstrap origin is the page's own and refused as
 * `given_id_unpinned` for any other host. A fetch that fails or is not 200 refuses as `malformed`, primes nothing.
 */
export async function enrolFromBootstrap(i: {
  kv: KvStore;
  nowS: () => number;
  fetch: typeof fetch;
  bootstrapOrigin: string;
  inviteToken?: string | null;
  invitedDeployment: string;
  ownOrigin: string;
  prime: (endpoints: readonly CatalogueEndpoint[], ownOrigin: string) => string[];
}): Promise<{ result: AcceptResult; primed: string[] }> {
  let doc: unknown = null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), BOOTSTRAP_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = i.inviteToken ? { 'Mecon-Invite': i.inviteToken } : {};
    const r = await i.fetch(`${i.bootstrapOrigin}${CATALOGUE_ROUTE}`, { method: 'GET', headers, credentials: i.bootstrapOrigin === i.ownOrigin ? 'same-origin' : 'omit', cache: 'no-store', redirect: 'error', signal: ctl.signal });
    if (r.status === 200) doc = await r.json();
  } catch {
    doc = null;
  } finally {
    clearTimeout(timer);
  }
  if (doc === null) return { result: { ok: false, reason: 'malformed' }, primed: [] };
  return enrolEndpoints({ kv: i.kv, nowS: i.nowS, doc, invitedDeployment: i.invitedDeployment, ownOrigin: i.ownOrigin, fromOrigin: i.bootstrapOrigin, prime: i.prime });
}
