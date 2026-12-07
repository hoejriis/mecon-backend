import type { components } from './adminApi.gen';
import { ApiError, type ApiClient } from './client';
import type { ApiErrorBody } from './types';

/**
 * Client for the Admin API (contracts/admin-api/v1, draft), the read-only part the Fleet
 * workspace's Infrastructure group uses: the infrastructure inventory (listNodes, getNode), the
 * broker, Proxy and federation status, and the capabilities (which actions the Backend lists).
 * No action is called here; an action is a later change.
 *
 * Same origin and session as the Reader API; only GET. No request is repeated on its own.
 *
 * No Backend serves this API to the Reader yet. A Backend that does not is told apart from a
 * refusal, so that the Reader shows the group as not served and never as an empty inventory:
 * see AdminNotServedError.
 */
type S = components['schemas'];
export type AdminCapabilities = S['Capabilities'];
export type AdminNode = S['NodeView'];
export type AdminNodeList = S['NodeList'];
export type AdminFederationStatus = S['FederationStatus'];
export type AdminPeer = S['PeerStatus'];
export type AdminBrokerStatus = S['BrokerStatus'];
export type AdminBroker = AdminBrokerStatus['brokers'][number];
export type AdminProxyStatus = S['ProxyStatus'];
export type AdminProxy = AdminProxyStatus['proxies'][number];

export const ADMIN_BASE = '/api/admin/v1';
/** The major version this client is written for; any other `contract` is not served to it. */
export const ADMIN_CONTRACT_PREFIX = 'mecon-admin-api/1.';

/** The contract's `Id`; anything else is refused before a request is made. */
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const DOT_SEGMENT = /^\.{1,2}$/;

/** The Backend does not serve this API (no route, or another major version). Not a refusal. */
export class AdminNotServedError extends Error {
  readonly reason: 'no_route' | 'version';
  constructor(reason: 'no_route' | 'version', detail: string) {
    super(`The Admin API is not served by this Backend: ${detail}`);
    this.name = 'AdminNotServedError';
    this.reason = reason;
  }
}

/** A malformed argument, refused before anything is sent. */
export class AdminArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminArgumentError';
  }
}

export interface AdminClientOptions {
  fetchImpl?: typeof fetch;
  /** A 401: the one sign-out path. */
  onUnauthorized: () => void;
}

export interface AdminApiClient {
  /** The actions the caller may take and the limits. A Backend that serves another major version is not served. */
  getCapabilities(): Promise<AdminCapabilities>;
  listNodes(): Promise<AdminNodeList>;
  getNode(nodeId: string): Promise<AdminNode>;
  getFederationStatus(): Promise<AdminFederationStatus>;
  getBrokerStatus(): Promise<AdminBrokerStatus>;
  getProxyStatus(): Promise<AdminProxyStatus>;
}

function isErrorBody(v: unknown): v is ApiErrorBody {
  return !!v && typeof v === 'object' && typeof (v as { code?: unknown }).code === 'string';
}

async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** A 404 without the contract's error body is a Backend with no such route: the API is not served. */
async function toError(res: Response): Promise<Error> {
  const body = await readBody(res);
  if (res.status === 404 && !isErrorBody(body)) return new AdminNotServedError('no_route', `${res.status} without an error body`);
  return new ApiError(res.status, isErrorBody(body) ? body : null, `Request failed (${res.status})`);
}

export function createAdminApiClient(opts: AdminClientOptions): AdminApiClient {
  async function get<T>(path: string, listRoute = false): Promise<T> {
    const res = await (opts.fetchImpl ?? fetch)(`${ADMIN_BASE}${path}`, {
      credentials: 'same-origin',
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (res.status === 401) opts.onUnauthorized();
    if (!res.ok) {
      const err = await toError(res);
      // A route with no id has no 404 in the contract: any 404 there is a Backend without the route.
      if (listRoute && err instanceof ApiError && err.status === 404) throw new AdminNotServedError('no_route', `${path} answered 404`);
      throw err;
    }
    // A host that does not route /api serves its index.html with 200: not an answer of this API.
    if (!(res.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) {
      throw new AdminNotServedError('no_route', `${res.status} answer that is not JSON`);
    }
    return (await res.json()) as T;
  }

  return {
    async getCapabilities() {
      const caps = await get<AdminCapabilities>('/capabilities', true);
      if (typeof caps?.contract !== 'string' || !caps.contract.startsWith(ADMIN_CONTRACT_PREFIX)) {
        throw new AdminNotServedError('version', `contract ${String(caps?.contract)}`);
      }
      return caps;
    },
    listNodes: () => get<AdminNodeList>('/nodes', true),
    getNode(nodeId) {
      if (typeof nodeId !== 'string' || !ID.test(nodeId) || DOT_SEGMENT.test(nodeId)) throw new AdminArgumentError('node_id is not a valid id');
      return get<AdminNode>(`/nodes/${encodeURIComponent(nodeId)}`);
    },
    getFederationStatus: () => get<AdminFederationStatus>('/status/federation', true),
    getBrokerStatus: () => get<AdminBrokerStatus>('/status/brokers', true),
    getProxyStatus: () => get<AdminProxyStatus>('/status/proxy', true),
  };
}

/** The Admin API client on the Reader API client's session. */
export function adminApiFor(api: ApiClient, fetchImpl?: typeof fetch): AdminApiClient {
  return createAdminApiClient({ fetchImpl, onUnauthorized: () => api.sessionEnded() });
}
