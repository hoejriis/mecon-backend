import type { components } from './deviceManagement.gen';
import { AmbiguousSendError, ApiError, type ApiClient } from './client';
import type { ApiErrorBody } from './types';

/**
 * Client for the Device Management API (contracts/device-management/v1, draft), the part a
 * Device User calls: what they may do with which device, their device, their jobs, a health
 * read, and the bind and confirmation of an enrolment that names them; and what the Fleet workspace
 * reads: the fleets the caller owns, one fleet's inventory, a device's health, diagnostics and log
 * reads, the cancel of a job, and a device's or a fleet's audit; and the Fleet Owner's changes of
 * one device: the releases it could be updated to, the preview of an assignment, an unassignment or
 * an update, and the apply of a preview. Opening an enrolment is the Fleet Owner's (createEnrolment).
 *
 * Same origin and session as the Reader API: the session cookie, and the Reader API's CSRF token
 * on every POST, refetched once on `csrf_failed`. No request is ever repeated on its own: a POST
 * whose outcome cannot be known is an AmbiguousSendError, and the caller decides (a read repeated
 * with the same Idempotency-Key is the same job).
 *
 * No Backend serves this API yet. A Backend that does not is told apart from a refusal, so that
 * the Reader shows the feature as unavailable and never as an empty list: see DmNotServedError.
 */
type S = components['schemas'];
export type DmCapabilities = S['Capabilities'];
export type DmDeviceCapabilities = S['DeviceCapabilities'];
export type DmDevice = S['DeviceView'];
export type DmJob = S['Job'];
export type DmJobList = S['JobList'];
export type DmReadResult = S['ReadResult'];
export type DmBindRequest = S['BindRequest'];
export type DmBindResult = S['BindResult'];
export type DmConfirmRequest = S['ConfirmRequest'];
export type DmEnrolmentResult = S['EnrolmentResult'];
/** An enrolment as `getEnrolment` reads it: `binding_nonce` only in the read of the account it names. */
export type DmEnrolmentState = S['EnrolmentState'];
export type DmCreateEnrolmentRequest = S['CreateEnrolmentRequest'];
export type DmFleetSummary = S['FleetSummary'];
export type DmFleetList = S['FleetList'];
export type DmInventoryItem = S['InventoryItem'];
export type DmInventoryPage = S['InventoryPage'];
export type DmJobResult = S['JobResult'];
export type DmReadOperation = S['StartReadRequest']['operation'];
export type DmAuditEntry = S['AuditEntry'];
export type DmAuditPage = S['AuditPage'];
export type DmReleaseList = S['ReleaseList'];
export type DmRelease = DmReleaseList['releases'][number];
export type DmPreviewRequest = S['PreviewRequest'];
export type DmPreview = S['Preview'];
export type DmApplyResult = S['ApplyResult'];
export type DmUpdateMethod = S['UpdateMethod'];
export type DmDeviceOffer = S['DeviceAssignmentOffer'];
export type DmDeviceOfferList = S['DeviceAssignmentOfferList'];

export const DM_BASE = '/api/device-management/v1';
/** The major version this client is written for; any other `contract` is not served to it. */
export const DM_CONTRACT_PREFIX = 'mecon-device-management/1.';

/** The contract's `Id`; anything else is refused before a request is made. */
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const JOB_ID = /^job-[0-9]+$/;
const ENROLMENT_ID = /^enr-[0-9]+$/;
const AUDIT_ID = /^aud-[0-9]+$/;
const PREVIEW_ID = /^prv-[0-9]+$/;
const CONFIRM_TOKEN = /^ct_[0-9a-f]{32}$/;
const CHANGE_OPERATIONS: ReadonlySet<string> = new Set(['firmware.update', 'device.assign', 'device.unassign', 'device.offer', 'device.offer_withdraw']);
/** The contract's bounds on an offer's lifetime in seconds (dm-offer-lifetime). */
export const OFFER_TTL_MIN = 300;
export const OFFER_TTL_MAX = 604800;
/**
 * A login address as the contract normalises it (the identity module's): trimmed and lower-cased, one at sign with
 * something on each side and no space, at most 254 characters. Null when it is not one.
 */
export function normalizeAddress(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const n = s.trim().toLowerCase();
  return n.length >= 1 && n.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(n) ? n : null;
}
const UPDATE_METHODS: ReadonlySet<string> = new Set(['ota', 'serial_dfu']);
const READ_OPERATIONS: ReadonlySet<string> = new Set(['health.read', 'diagnostics.read', 'logs.read']);
/** The contract's bounds on the lines of a log read. */
const LOG_LINES_MAX = 200;
/** The contract's bounds on an inventory page and its cursor. */
const INVENTORY_LIMIT_MAX = 200;
const CURSOR_MAX = 512;
/** The contract's bound on an enrolment's lifetime in seconds. */
const ENROLMENT_TTL_MAX = 900;

/** The Backend does not serve this API (no route, or another major version). Not a refusal. */
export class DmNotServedError extends Error {
  readonly reason: 'no_route' | 'version';
  constructor(reason: 'no_route' | 'version', detail: string) {
    super(`Device management is not served by this Backend: ${detail}`);
    this.name = 'DmNotServedError';
    this.reason = reason;
  }
}

/** A malformed argument, refused before anything is sent. */
export class DmArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DmArgumentError';
  }
}

export interface DmSession {
  /** The Reader API's current CSRF token, or null before a session. */
  csrfToken(): string | null;
  /** Refetch the session (and so the CSRF token); used once after `csrf_failed`. */
  refreshSession(): Promise<unknown>;
  /** A 401: the one sign-out path. */
  onUnauthorized(): void;
}

export interface DmClientOptions extends DmSession {
  fetchImpl?: typeof fetch;
}

export interface DeviceManagementClient {
  /** The caller's devices and operations; with a device id, that one device. */
  getCapabilities(deviceId?: string): Promise<DmCapabilities>;
  getDevice(deviceId: string): Promise<DmDevice>;
  /** The caller's own jobs (and an enrolment's job, for the account it names). */
  listJobs(deviceId?: string): Promise<DmJobList>;
  getJob(jobId: string): Promise<DmJob>;
  /**
   * Ask the device for its health. The key is the caller's, one per user action: the same key
   * again is the same job (200), and a new key is a new read.
   */
  startHealthRead(deviceId: string, idempotencyKey: string): Promise<{ replayed: boolean; result: DmReadResult }>;
  /**
   * Ask the device for its health, its diagnostics or its log (`lines` 1 to 200, for a log read
   * only). The same key with the same body is the same job (200); a new key is a new read.
   */
  startRead(
    deviceId: string,
    operation: DmReadOperation,
    idempotencyKey: string,
    opts?: { lines?: number },
  ): Promise<{ replayed: boolean; result: DmReadResult }>;
  /**
   * Cancel a job the caller made. `at_once` (200): the job is cancelled. `requested` (202): the
   * cancel is recorded and the job moves only when the device confirms; it is not cancelled yet.
   * A job with nothing left to cancel is a 409 `not_cancellable` (an ApiError).
   */
  cancelJob(jobId: string): Promise<{ answer: 'at_once' | 'requested'; job: DmJob }>;
  /** The audit of one device or one fleet, the entries after `after` (an entry id), in order. */
  readAudit(scope: { deviceId: string } | { fleetId: string }, after?: string): Promise<DmAuditPage>;
  /**
   * Open the enrolment of one device into a fleet, with the Idempotency-Key the contract requires
   * (one per user action, minted when the user acts): the same key with the same request is the
   * same enrolment. An AmbiguousSendError is still never repeated by the client. The answer carries
   * the enrolment's binding nonce, a secret of the physical act.
   */
  createEnrolment(fleetId: string, req: DmCreateEnrolmentRequest, idempotencyKey: string): Promise<DmEnrolmentResult>;
  /**
   * Read an enrolment back. A Fleet Owner of its fleet reads it with no secret; the account it names
   * reads it with its `binding_nonce` while it is open (null after), so that their own Reader can
   * bind it. Anyone else is a 404 `not_found` (an ApiError).
   */
  getEnrolment(enrolmentId: string): Promise<DmEnrolmentState>;
  bindEnrolment(enrolmentId: string, req: DmBindRequest): Promise<DmBindResult>;
  confirmEnrolment(enrolmentId: string, req: DmConfirmRequest): Promise<DmEnrolmentResult>;
  /** The fleets the caller owns (empty when none). A Backend without the route is DmNotServedError. */
  listFleets(): Promise<DmFleetList>;
  /**
   * One page of a fleet's inventory. `cursor` is the `next_cursor` of the page before; `limit` is
   * 1 to 200. A 403 or 404 with the contract's error body is that fleet's refusal (an ApiError).
   */
  listFleetDevices(fleetId: string, page?: { cursor?: string; limit?: number }): Promise<DmInventoryPage>;
  /** The published releases built for this device, with the version it runs now. */
  listReleases(deviceId: string): Promise<DmReleaseList>;
  /**
   * Show an assignment, an unassignment or an update before it is done. Writes nothing in the
   * Backend, so it needs no key; the answer carries the confirmation token for its apply.
   */
  previewOperation(deviceId: string, req: DmPreviewRequest): Promise<DmPreview>;
  /** Every assignment offer of one device, in every state, newest first (a Fleet Owner's direct read). */
  listDeviceOffers(deviceId: string): Promise<DmDeviceOfferList>;
  /**
   * Do what a preview showed, once, with its confirmation token. The key is the caller's, one per
   * confirmed apply: the same key again is the first answer (200), never a second change.
   */
  applyPreview(previewId: string, confirmToken: string, idempotencyKey: string): Promise<{ replayed: boolean; result: DmApplyResult }>;
}

/** A fresh Idempotency-Key for one user action (1 to 64 characters, as the contract allows). */
export function newIdempotencyKey(): string {
  return `dm-${crypto.randomUUID()}`;
}

/** `.` and `..` match the contract's `Id` but are path segments: a URL would resolve them away. */
const DOT_SEGMENT = /^\.{1,2}$/;

function checkId(value: string, re: RegExp, what: string): string {
  if (typeof value !== 'string' || !re.test(value) || DOT_SEGMENT.test(value)) throw new DmArgumentError(`${what} is not a valid id`);
  return encodeURIComponent(value);
}

function fail(what: string): never {
  throw new DmArgumentError(what);
}

function checkKey(key: string): void {
  if (typeof key !== 'string' || key.length < 1 || key.length > 64) throw new DmArgumentError('Idempotency-Key must be 1 to 64 characters');
}

/** A preview body exactly as the contract has it: one of its three shapes, and nothing else. */
function previewBody(req: DmPreviewRequest): DmPreviewRequest {
  const r = req as { operation?: unknown; release_id?: unknown; method?: unknown; user_id?: unknown };
  if (typeof r?.operation !== 'string' || !CHANGE_OPERATIONS.has(r.operation)) throw new DmArgumentError('not a change operation');
  if (r.operation === 'device.unassign') return { operation: 'device.unassign' };
  if (r.operation === 'device.offer') {
    const o = req as { account_id?: unknown; address?: unknown; expires_in_s?: unknown };
    // Exactly one target: an account of the fleet, or an address (dm-offer-address).
    if ((o.account_id === undefined) === (o.address === undefined)) throw new DmArgumentError('an offer names an account id or an address, one of them');
    const target =
      o.address !== undefined
        ? { address: normalizeAddress(o.address) ?? fail('address is not an email address') }
        : { account_id: (checkId(o.account_id as string, ID, 'account_id'), o.account_id as string) };
    const ttl = o.expires_in_s;
    // The contract's default lifetime applies when none is sent.
    if (ttl === undefined) return { operation: 'device.offer', ...target } as DmPreviewRequest;
    if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < OFFER_TTL_MIN || ttl > OFFER_TTL_MAX) {
      throw new DmArgumentError(`expires_in_s must be a whole number from ${OFFER_TTL_MIN} to ${OFFER_TTL_MAX}`);
    }
    return { operation: 'device.offer', ...target, expires_in_s: ttl } as DmPreviewRequest;
  }
  if (r.operation === 'device.offer_withdraw') {
    const o = req as { offer_id?: unknown };
    checkId(o.offer_id as string, ID, 'offer_id');
    return { operation: 'device.offer_withdraw', offer_id: o.offer_id as string };
  }
  if (r.operation === 'device.assign') {
    checkId(r.user_id as string, ID, 'user_id');
    return { operation: 'device.assign', user_id: r.user_id as string };
  }
  checkId(r.release_id as string, ID, 'release_id');
  if (r.method !== undefined && (typeof r.method !== 'string' || !UPDATE_METHODS.has(r.method))) throw new DmArgumentError('not an update method');
  return r.method === undefined
    ? { operation: 'firmware.update', release_id: r.release_id as string }
    : { operation: 'firmware.update', release_id: r.release_id as string, method: r.method as DmUpdateMethod };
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

/**
 * Turns a non-2xx answer into an error. A 404 that does not carry the contract's error body is
 * a Backend with no such route: the API is not served.
 */
async function toError(res: Response): Promise<Error> {
  const body = await readBody(res);
  if (res.status === 404 && !isErrorBody(body)) return new DmNotServedError('no_route', `${res.status} without an error body`);
  return new ApiError(res.status, isErrorBody(body) ? body : null, `Request failed (${res.status})`);
}

/**
 * A POST answered with something that does not settle it. A 503 `unavailable` and a 501 are the
 * contract's own answers that nothing was made; any other 5xx, a body that is not the contract's,
 * or no answer at all leaves the outcome unknown.
 */
function settlesPost(res: Response, body: unknown): boolean {
  if (res.status < 500) return true;
  if (!isErrorBody(body)) return false;
  return (res.status === 503 && body.code === 'unavailable') || res.status === 501;
}

export function createDeviceManagementClient(opts: DmClientOptions): DeviceManagementClient {
  const doFetch = (input: string, init?: RequestInit) => (opts.fetchImpl ?? fetch)(input, init);

  async function send(path: string, init: RequestInit): Promise<Response> {
    const res = await doFetch(`${DM_BASE}${path}`, { credentials: 'same-origin', ...init });
    if (res.status === 401) opts.onUnauthorized();
    return res;
  }

  async function get<T>(path: string): Promise<T> {
    const res = await send(path, { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw await toError(res);
    // A host that does not route /api serves its index.html with 200 (deploy/Caddyfile's
    // try_files): an answer that is not JSON is no answer of this API.
    if (!(res.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) {
      throw new DmNotServedError('no_route', `${res.status} answer that is not JSON`);
    }
    return (await res.json()) as T;
  }

  /**
   * One POST, with the CSRF token. A 403 `csrf_failed` refetches the session and sends once more,
   * exactly as the Reader API client does; a csrf refusal made nothing, so that repeat is safe.
   */
  async function post<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
    const attempt = async () => {
      const token = opts.csrfToken();
      try {
        // An operation with no request body (a cancel) sends none.
        return await send(path, {
          method: 'POST',
          headers: {
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            Accept: 'application/json',
            ...headers,
            ...(token ? { 'X-CSRF-Token': token } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (e) {
        throw new AmbiguousSendError(e);
      }
    };
    let res = await attempt();
    if (res.status === 403) {
      const err = await readBody(res.clone());
      if (isErrorBody(err) && err.code === 'csrf_failed') {
        await opts.refreshSession();
        res = await attempt();
      }
    }
    if (res.ok) {
      const parsed = await readBody(res);
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') throw new AmbiguousSendError(new Error(`unreadable ${res.status} answer`));
      return { status: res.status, body: parsed as T };
    }
    const errBody = await readBody(res.clone());
    if (!settlesPost(res, errBody)) throw new AmbiguousSendError(new Error(`status ${res.status}`));
    throw await toError(res);
  }

  async function startRead(deviceId: string, operation: DmReadOperation, idempotencyKey: string, ro: { lines?: number } = {}) {
    const path = `/devices/${checkId(deviceId, ID, 'device_id')}/reads`;
    if (!READ_OPERATIONS.has(operation)) throw new DmArgumentError('not a read operation');
    checkKey(idempotencyKey);
    const body: { operation: DmReadOperation; lines?: number } = { operation };
    if (ro.lines !== undefined) {
      // Only a log read names lines (dm-read-ops).
      if (operation !== 'logs.read') throw new DmArgumentError('only a log read names lines');
      if (!Number.isInteger(ro.lines) || ro.lines < 1 || ro.lines > LOG_LINES_MAX) {
        throw new DmArgumentError(`lines must be a whole number from 1 to ${LOG_LINES_MAX}`);
      }
      body.lines = ro.lines;
    }
    const r = await post<DmReadResult>(path, body, { 'Idempotency-Key': idempotencyKey });
    return { replayed: r.status === 200, result: r.body };
  }

  return {
    async getCapabilities(deviceId) {
      const q = deviceId === undefined ? '' : `?device_id=${checkId(deviceId, ID, 'device_id')}`;
      let caps: DmCapabilities;
      try {
        caps = await get<DmCapabilities>(`/capabilities${q}`);
      } catch (e) {
        // Without a device id the contract has no 404 at all: any 404 means no such route.
        if (deviceId === undefined && e instanceof ApiError && e.status === 404) throw new DmNotServedError('no_route', 'capabilities answered 404');
        throw e;
      }
      if (typeof caps?.contract !== 'string' || !caps.contract.startsWith(DM_CONTRACT_PREFIX)) {
        throw new DmNotServedError('version', `contract ${String(caps?.contract)}`);
      }
      return caps;
    },
    getDevice: async (deviceId) => get<DmDevice>(`/devices/${checkId(deviceId, ID, 'device_id')}`),
    listJobs: async (deviceId) => get<DmJobList>(`/jobs${deviceId === undefined ? '' : `?device_id=${checkId(deviceId, ID, 'device_id')}`}`),
    getJob: async (jobId) => get<DmJob>(`/jobs/${checkId(jobId, JOB_ID, 'job_id')}`),
    startHealthRead(deviceId, idempotencyKey) {
      return startRead(deviceId, 'health.read', idempotencyKey);
    },
    startRead,
    async cancelJob(jobId) {
      const r = await post<DmJob>(`/jobs/${checkId(jobId, JOB_ID, 'job_id')}/cancel`, undefined);
      return { answer: r.status === 200 ? 'at_once' : 'requested', job: r.body };
    },
    async readAudit(scope, after) {
      const q = new URLSearchParams();
      if ('deviceId' in scope) q.set('device_id', decodeURIComponent(checkId(scope.deviceId, ID, 'device_id')));
      else q.set('fleet_id', decodeURIComponent(checkId(scope.fleetId, ID, 'fleet_id')));
      if (after !== undefined) {
        if (typeof after !== 'string' || !AUDIT_ID.test(after)) throw new DmArgumentError('after is not an audit entry id');
        q.set('after', after);
      }
      return get<DmAuditPage>(`/audit?${q.toString()}`);
    },
    async createEnrolment(fleetId, req, idempotencyKey) {
      const path = `/fleets/${checkId(fleetId, ID, 'fleet_id')}/enrolments`;
      checkKey(idempotencyKey);
      const r = req as { role?: unknown; assign_to?: unknown; ttl_s?: unknown };
      if (r?.role !== 'companion' && r?.role !== 'repeater') throw new DmArgumentError('role must be companion or repeater');
      const body: DmCreateEnrolmentRequest = { role: r.role };
      if (r.assign_to !== undefined) {
        checkId(r.assign_to as string, ID, 'assign_to');
        body.assign_to = r.assign_to as string;
      }
      if (r.ttl_s !== undefined) {
        if (!Number.isInteger(r.ttl_s) || (r.ttl_s as number) < 1 || (r.ttl_s as number) > ENROLMENT_TTL_MAX) {
          throw new DmArgumentError(`ttl_s must be a whole number from 1 to ${ENROLMENT_TTL_MAX}`);
        }
        body.ttl_s = r.ttl_s as number;
      }
      return (await post<DmEnrolmentResult>(path, body, { 'Idempotency-Key': idempotencyKey })).body;
    },
    getEnrolment: async (enrolmentId) => get<DmEnrolmentState>(`/enrolments/${checkId(enrolmentId, ENROLMENT_ID, 'enrolment_id')}`),
    async bindEnrolment(enrolmentId, req) {
      return (await post<DmBindResult>(`/enrolments/${checkId(enrolmentId, ENROLMENT_ID, 'enrolment_id')}/bind`, req)).body;
    },
    async confirmEnrolment(enrolmentId, req) {
      return (await post<DmEnrolmentResult>(`/enrolments/${checkId(enrolmentId, ENROLMENT_ID, 'enrolment_id')}/confirm`, req)).body;
    },
    async listFleets() {
      try {
        return await get<DmFleetList>('/fleets');
      } catch (e) {
        // The contract has no 404 for the list of fleets: any 404 is a Backend without the route.
        if (e instanceof ApiError && e.status === 404) throw new DmNotServedError('no_route', 'fleets answered 404');
        throw e;
      }
    },
    async listFleetDevices(fleetId, page = {}) {
      const path = `/fleets/${checkId(fleetId, ID, 'fleet_id')}/devices`;
      const q = new URLSearchParams();
      if (page.cursor !== undefined) {
        if (typeof page.cursor !== 'string' || page.cursor.length < 1 || page.cursor.length > CURSOR_MAX) {
          throw new DmArgumentError(`cursor must be 1 to ${CURSOR_MAX} characters`);
        }
        q.set('cursor', page.cursor);
      }
      if (page.limit !== undefined) {
        if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > INVENTORY_LIMIT_MAX) {
          throw new DmArgumentError(`limit must be a whole number from 1 to ${INVENTORY_LIMIT_MAX}`);
        }
        q.set('limit', String(page.limit));
      }
      const qs = q.toString();
      return get<DmInventoryPage>(`${path}${qs ? `?${qs}` : ''}`);
    },
    listReleases: async (deviceId) => get<DmReleaseList>(`/devices/${checkId(deviceId, ID, 'device_id')}/releases`),
    async listDeviceOffers(deviceId) {
      return get<DmDeviceOfferList>(`/devices/${checkId(deviceId, ID, 'device_id')}/assignment-offers`);
    },
    async previewOperation(deviceId, req) {
      const path = `/devices/${checkId(deviceId, ID, 'device_id')}/previews`;
      return (await post<DmPreview>(path, previewBody(req))).body;
    },
    async applyPreview(previewId, confirmToken, idempotencyKey) {
      const path = `/previews/${checkId(previewId, PREVIEW_ID, 'preview_id')}/apply`;
      if (typeof confirmToken !== 'string' || !CONFIRM_TOKEN.test(confirmToken)) throw new DmArgumentError('not a confirmation token');
      checkKey(idempotencyKey);
      const r = await post<DmApplyResult>(path, { confirm_token: confirmToken }, { 'Idempotency-Key': idempotencyKey });
      return { replayed: r.status === 200, result: r.body };
    },
  };
}

/** The Device Management client on the Reader API client's session. */
export function deviceManagementFor(api: ApiClient, fetchImpl?: typeof fetch): DeviceManagementClient {
  return createDeviceManagementClient({
    fetchImpl,
    csrfToken: () => api.csrfToken(),
    refreshSession: () => api.getSession(),
    onUnauthorized: () => api.sessionEnded(),
  });
}
