import type { components } from './adminApi.gen';
import { AmbiguousSendError, ApiError, type ApiClient } from './client';
import type { ApiErrorBody } from './types';

/**
 * Client for the Admin API (contracts/admin-api/v1, draft), the read-only part the Fleet
 * workspace's Infrastructure group uses: the infrastructure inventory (listNodes, getNode), the
 * broker, Proxy and federation status, and the capabilities (which actions the Backend lists).
 * The actions follow: `runAction` for one that is not destructive, `previewAction` (writes nothing)
 * and `applyAction` (once, with the confirmation token) for a destructive one.
 *
 * Same origin and session as the Reader API. Reads are GET. Writes are POST with the CSRF token (one refetch
 * of the session on `csrf_failed`, which made nothing). No request is repeated on its own: a write whose
 * outcome cannot be known is an AmbiguousSendError, and the caller sends the same Idempotency-Key again.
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
export type AdminActionName = S['ActionName'];
export type AdminActionResult = S['ActionResult'];
export type AdminPreview = S['Preview'];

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
  /** The CSRF token of the session, for a write. */
  csrfToken?: () => string | null;
  /** Refetch the session (and its CSRF token); used once after `csrf_failed`. */
  refreshSession?: () => Promise<unknown>;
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
  /** An action that is not destructive, in one request under `idempotencyKey`. */
  runAction(action: AdminActionName, targetId: string, idempotencyKey: string): Promise<AdminActionResult>;
  /** A preview of a destructive action. Writes nothing; no key. */
  previewAction(action: AdminActionName, targetId: string): Promise<AdminPreview>;
  /** The previewed action, once, with the preview's confirmation token under `idempotencyKey`. */
  applyAction(previewId: string, confirmToken: string, idempotencyKey: string): Promise<AdminActionResult>;
}

/** The contract's action names; anything else is refused before a request is made. */
export const ADMIN_ACTIONS: ReadonlySet<string> = new Set<AdminActionName>([
  'account.enable',
  'account.disable',
  'account.grant_admin',
  'account.revoke_admin',
  'source.pause',
  'source.resume',
  'source.retire',
  'node.drain',
  'node.resume',
  'node.restart',
  'node.rotate_credential',
  'node.remove',
  'backup.run',
]);
const PREVIEW_ID = /^prv-[0-9]+$/;
const CONFIRM_TOKEN = /^ct_[0-9a-f]{32}$/;

/** A fresh Idempotency-Key for one user action (1 to 64 characters, as the contract allows). */
export function newAdminIdempotencyKey(): string {
  return `adm-${crypto.randomUUID()}`;
}

/** The contract's `Id`, never `.` or `..`. */
export const isAdminId = (s: unknown): s is string => typeof s === 'string' && ID.test(s) && !DOT_SEGMENT.test(s);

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

/**
 * A POST that failed answers the contract's own error when the Backend settled it; a 5xx that is not
 * the contract's own "unavailable" (nothing was made) leaves the outcome unknown.
 */
function settlesPost(res: Response, body: unknown): boolean {
  if (res.status < 500) return true;
  return isErrorBody(body) && res.status === 503 && body.code === 'unavailable';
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

  /** One POST with the CSRF token; a `csrf_failed` refetches the session and sends once more (it made nothing). */
  async function post<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
    const attempt = async () => {
      const token = opts.csrfToken?.() ?? null;
      try {
        const res = await (opts.fetchImpl ?? fetch)(`${ADMIN_BASE}${path}`, {
          credentials: 'same-origin',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers, ...(token ? { 'X-CSRF-Token': token } : {}) },
          body: JSON.stringify(body),
        });
        if (res.status === 401) opts.onUnauthorized();
        return res;
      } catch (e) {
        throw new AmbiguousSendError(e);
      }
    };
    let res = await attempt();
    if (res.status === 403 && opts.refreshSession) {
      const err = await readBody(res.clone());
      if (isErrorBody(err) && err.code === 'csrf_failed') {
        await opts.refreshSession();
        res = await attempt();
      }
    }
    if (res.ok) {
      const parsed = await readBody(res);
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') throw new AmbiguousSendError(new Error(`unreadable ${res.status} answer`));
      return parsed as T;
    }
    if (!settlesPost(res, await readBody(res.clone()))) throw new AmbiguousSendError(new Error(`status ${res.status}`));
    throw await toError(res);
  }

  function checkAction(action: string, targetId: string): void {
    if (!ADMIN_ACTIONS.has(action)) throw new AdminArgumentError('not an action of the contract');
    if (!isAdminId(targetId)) throw new AdminArgumentError('target_id is not a valid id');
  }
  function checkKey(key: string): void {
    if (typeof key !== 'string' || key.length < 1 || key.length > 64) throw new AdminArgumentError('Idempotency-Key must be 1 to 64 characters');
  }

  return {
    async runAction(action, targetId, idempotencyKey) {
      checkAction(action, targetId);
      checkKey(idempotencyKey);
      return post<AdminActionResult>('/actions', { action, target_id: targetId }, { 'Idempotency-Key': idempotencyKey });
    },
    async previewAction(action, targetId) {
      checkAction(action, targetId);
      return post<AdminPreview>('/actions/previews', { action, target_id: targetId });
    },
    async applyAction(previewId, confirmToken, idempotencyKey) {
      if (typeof previewId !== 'string' || !PREVIEW_ID.test(previewId)) throw new AdminArgumentError('not a preview id');
      if (typeof confirmToken !== 'string' || !CONFIRM_TOKEN.test(confirmToken)) throw new AdminArgumentError('not a confirmation token');
      checkKey(idempotencyKey);
      return post<AdminActionResult>(`/actions/previews/${previewId}/apply`, { confirm_token: confirmToken }, { 'Idempotency-Key': idempotencyKey });
    },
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
  return createAdminApiClient({
    fetchImpl,
    csrfToken: () => api.csrfToken(),
    refreshSession: () => api.getSession(),
    onUnauthorized: () => api.sessionEnded(),
  });
}
