import { AmbiguousSendError, ApiError, createApiClient } from './client';
import {
  DM_BASE,
  DmArgumentError,
  DmNotServedError,
  createDeviceManagementClient,
  deviceManagementFor,
  newIdempotencyKey,
  type DmBindRequest,
} from './deviceManagement';
import { createBackend, json, sessionWith, type Backend } from '../test/backend';
import capabilities from '../../../contracts/device-management/v1/fixtures/capabilities.json';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import enrolmentBound from '../../../contracts/device-management/v1/fixtures/enrolment-bound.json';
import enrolmentOpen from '../../../contracts/device-management/v1/fixtures/enrolment-open.json';
import enrolmentCompleted from '../../../contracts/device-management/v1/fixtures/enrolment-completed.json';
import enrolmentEnrolee from '../../../contracts/device-management/v1/fixtures/enrolment-enrolee.json';
import enrolmentState from '../../../contracts/device-management/v1/fixtures/enrolment-state.json';
import errorForbidden from '../../../contracts/device-management/v1/fixtures/error-forbidden.json';
import errorNotFound from '../../../contracts/device-management/v1/fixtures/error-not-found.json';
import fleets from '../../../contracts/device-management/v1/fixtures/fleets.json';
import fleetInventory from '../../../contracts/device-management/v1/fixtures/fleet-inventory.json';
import errorUnsupported from '../../../contracts/device-management/v1/fixtures/error-unsupported.json';
import jobUpdateRunning from '../../../contracts/device-management/v1/fixtures/job-update-running.json';
import readAccepted from '../../../contracts/device-management/v1/fixtures/read-accepted.json';
import jobLogs from '../../../contracts/device-management/v1/fixtures/job-logs.json';
import auditPage from '../../../contracts/device-management/v1/fixtures/audit-page.json';
import releases from '../../../contracts/device-management/v1/fixtures/releases.json';
import previewAssign from '../../../contracts/device-management/v1/fixtures/preview-assign.json';
import applyResult from '../../../contracts/device-management/v1/fixtures/apply-result.json';
import errorStale from '../../../contracts/device-management/v1/fixtures/error-stale-preview.json';
import assignmentOffers from '../../../contracts/device-management/v1/fixtures/assignment-offers.json';
import previewOffer from '../../../contracts/device-management/v1/fixtures/preview-offer.json';

const CSRF = 'csrf-token-1';
const KEY = 'dm-key-0001';
const unavailable = { code: 'unavailable', message: 'audit is down', request_id: 'req-9', retryable: true };
const csrfFailed = { code: 'csrf_failed', message: 'csrf', request_id: 'req-8', retryable: false };
const BIND: DmBindRequest = {
  fleet_id: 'fl-a',
  binding_nonce: 'a7c603e7cb78fcd546c63a0e7318f319',
  connection: { transport: 'usb' },
  device: {
    // synthetic values of the right shape; the client sends them as given and never checks a signature
    device_uid: '00112233445566778899aabbccddeeff',
    node_key: '0'.repeat(64),
    device_id_sig_nonce: 'A'.repeat(86) + '==',
    hardware: 'hw-a',
    role: 'companion',
    deployment_state: 'none',
    firmware_version: '0.3.20',
    capabilities: ['health.read'],
  },
};

function setup(over: { csrf?: () => string | null; refresh?: () => Promise<unknown> } = {}) {
  const b = createBackend();
  const onUnauthorized = vi.fn();
  const refreshSession = vi.fn(over.refresh ?? (async () => undefined));
  const dm = createDeviceManagementClient({
    fetchImpl: b.fetchMock as unknown as typeof fetch,
    csrfToken: over.csrf ?? (() => CSRF),
    refreshSession,
    onUnauthorized,
  });
  return { b, dm, onUnauthorized, refreshSession };
}

const route = (b: Backend, method: string, path: string, ...r: Array<() => Response>) => b.on(`${method} ${DM_BASE}${path}`, ...r);
const text = (status: number, body = 'Not Found') => () => new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });

describe('device management: reads', () => {
  it('reads the capabilities, uncached and same-origin', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/capabilities', json(capabilities));
    await expect(dm.getCapabilities()).resolves.toEqual(capabilities);
    const [call] = b.calls;
    expect(call).toMatchObject({ method: 'GET', path: `${DM_BASE}/capabilities` });
    const init = b.fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
  });

  it('asks for one device by query', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/capabilities?device_id=dev-1', json(capabilities));
    await dm.getCapabilities('dev-1');
    expect(b.calls).toHaveLength(1);
  });

  it('tells a Backend without the route apart from a refusal', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/capabilities', text(404));
    await expect(dm.getCapabilities()).rejects.toMatchObject({ name: 'DmNotServedError', reason: 'no_route' });
    // The contract has no 404 for the list itself, so even an error body there means no route.
    route(b, 'GET', '/capabilities', json(errorNotFound, 404));
    await expect(dm.getCapabilities()).rejects.toBeInstanceOf(DmNotServedError);
    // For one device a contract 404 is the device's not_found, not a missing API.
    route(b, 'GET', '/capabilities?device_id=dev-9', json(errorNotFound, 404));
    await expect(dm.getCapabilities('dev-9')).rejects.toMatchObject({ name: 'ApiError', status: 404, code: 'not_found' });
    route(b, 'GET', '/devices/dev-9', text(404));
    await expect(dm.getDevice('dev-9')).rejects.toBeInstanceOf(DmNotServedError);
  });

  it('takes a 200 that is not JSON (a host serving its index.html) as not served', async () => {
    const { b, dm } = setup();
    const html = () => new Response('<!doctype html><title>Reader</title>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    route(b, 'GET', '/capabilities', html);
    await expect(dm.getCapabilities()).rejects.toMatchObject({ name: 'DmNotServedError', reason: 'no_route' });
    route(b, 'GET', '/jobs', html);
    await expect(dm.listJobs()).rejects.toBeInstanceOf(DmNotServedError);
    route(b, 'GET', '/jobs', () => new Response('{"jobs":[]}', { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
    await expect(dm.listJobs()).resolves.toEqual({ jobs: [] });
  });

  it('refuses a contract of another major version', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/capabilities', json({ ...capabilities, contract: 'mecon-device-management/2.0.0' }));
    await expect(dm.getCapabilities()).rejects.toMatchObject({ name: 'DmNotServedError', reason: 'version' });
    route(b, 'GET', '/capabilities', json({ ...capabilities, contract: undefined }));
    await expect(dm.getCapabilities()).rejects.toMatchObject({ reason: 'version' });
  });

  it('reads a device, the jobs and one job', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/devices/dev-1', json(device));
    route(b, 'GET', '/jobs', json({ jobs: [jobUpdateRunning] }));
    route(b, 'GET', '/jobs?device_id=dev-1', json({ jobs: [] }));
    route(b, 'GET', '/jobs/job-1', json(jobUpdateRunning));
    await expect(dm.getDevice('dev-1')).resolves.toEqual(device);
    await expect(dm.listJobs()).resolves.toEqual({ jobs: [jobUpdateRunning] });
    await expect(dm.listJobs('dev-1')).resolves.toEqual({ jobs: [] });
    await expect(dm.getJob('job-1')).resolves.toEqual(jobUpdateRunning);
  });

  it('passes the contract error body through', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/devices/dev-2', json(errorForbidden, 403));
    const err = await dm.getDevice('dev-2').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 403, code: 'forbidden', requestId: 'req-1', retryable: false });
  });

  it('refuses a malformed id before anything is sent', async () => {
    const { b, dm } = setup();
    for (const p of [
      () => dm.getDevice('../jobs'),
      () => dm.getDevice('..'),
      () => dm.getDevice('.'),
      () => dm.startHealthRead('..', KEY),
      () => dm.startHealthRead('.', KEY),
      () => dm.listJobs('..'),
      () => dm.getCapabilities('.'),
      () => dm.getDevice(''),
      () => dm.getDevice('a'.repeat(65)),
      () => dm.getCapabilities('dev 1'),
      () => dm.listJobs('dev/1'),
      () => dm.getJob('1'),
      () => dm.getJob('job-1?x=1'),
      () => dm.startHealthRead('dev-1#', KEY),
      () => dm.bindEnrolment('enr-x', BIND),
      () => dm.getEnrolment('enr-1/bind'),
      () => dm.getEnrolment('..'),
      () => dm.confirmEnrolment('job-1', { outcome: 'refused', code: 'wrong_device' }),
    ]) {
      await expect(p()).rejects.toBeInstanceOf(DmArgumentError);
    }
    expect(b.calls).toEqual([]);
  });

  it('accepts an id that only contains dots among other characters', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/devices/dev.1', json(device));
    await dm.getDevice('dev.1');
    route(b, 'GET', '/devices/...', json(device));
    await dm.getDevice('...');
    expect(b.calls.map((c) => c.path)).toEqual(['/api/device-management/v1/devices/dev.1', '/api/device-management/v1/devices/...']);
  });

  it('hands a 401 to the sign-out path', async () => {
    const { b, dm, onUnauthorized } = setup();
    route(b, 'GET', '/jobs', json({ code: 'unauthenticated', message: 'no', request_id: 'req-1', retryable: false }, 401));
    await expect(dm.listJobs()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('device management: health read', () => {
  it('sends the CSRF token, the caller key and exactly the health operation', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    await expect(dm.startHealthRead('dev-1', KEY)).resolves.toEqual({ replayed: false, result: readAccepted });
    const [call] = b.calls;
    expect(call!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(call!.headers.get('Idempotency-Key')).toBe(KEY);
    expect(JSON.parse(call!.body!)).toEqual({ operation: 'health.read' });
  });

  it('reports a replay of the same key (200) as the same job', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 200));
    await expect(dm.startHealthRead('dev-1', KEY)).resolves.toMatchObject({ replayed: true });
  });

  it('needs a key of 1 to 64 characters and sends nothing without one', async () => {
    const { b, dm } = setup();
    await expect(dm.startHealthRead('dev-1', '')).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.startHealthRead('dev-1', 'k'.repeat(65))).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toEqual([]);
    const k = newIdempotencyKey();
    expect(k.length).toBeGreaterThan(0);
    expect(k.length).toBeLessThanOrEqual(64);
    expect(newIdempotencyKey()).not.toBe(k);
  });

  it('never repeats a read whose outcome is unknown', async () => {
    const { b, dm } = setup();
    b.on(`POST ${DM_BASE}/devices/dev-1/reads`, () => {
      throw new TypeError('network down');
    });
    await expect(dm.startHealthRead('dev-1', KEY)).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.calls).toHaveLength(1);
  });

  it.each([
    ['a 502 from a proxy', text(502, 'Bad Gateway')],
    ['a 500 with an error body', json({ code: 'internal', message: 'x', request_id: 'req-1', retryable: false }, 500)],
    ['a 503 that is not the contract answer', text(503, 'busy')],
    ['a 503 whose code is not unavailable', json({ code: 'overloaded', message: 'x', request_id: 'req-1', retryable: true }, 503)],
    ['an unreadable 202', text(202, 'not json')],
  ])('treats %s as unknown, sent once', async (_name, responder) => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/reads', responder);
    await expect(dm.startHealthRead('dev-1', KEY)).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.calls).toHaveLength(1);
  });

  it('treats the contract 503 unavailable and 501 as settled refusals', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/reads', json(unavailable, 503));
    await expect(dm.startHealthRead('dev-1', KEY)).rejects.toMatchObject({ name: 'ApiError', status: 503, code: 'unavailable', retryable: true });
    route(b, 'POST', '/devices/dev-1/reads', json(errorUnsupported, 501));
    await expect(dm.startHealthRead('dev-1', KEY)).rejects.toMatchObject({ name: 'ApiError', status: 501, code: 'unsupported' });
    expect(b.calls).toHaveLength(2);
  });

  it('refetches the session once on csrf_failed and sends once more with the same key', async () => {
    let token = 'old-token';
    const { b, dm, refreshSession } = setup({ csrf: () => token, refresh: async () => { token = 'new-token'; } });
    route(b, 'POST', '/devices/dev-1/reads', json(csrfFailed, 403), json(readAccepted, 202));
    await expect(dm.startHealthRead('dev-1', KEY)).resolves.toMatchObject({ replayed: false });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(b.calls.map((c) => [c.headers.get('X-CSRF-Token'), c.headers.get('Idempotency-Key')])).toEqual([
      ['old-token', KEY],
      ['new-token', KEY],
    ]);
  });

  it('surfaces a second csrf_failed instead of looping', async () => {
    const { b, dm, refreshSession } = setup();
    route(b, 'POST', '/devices/dev-1/reads', json(csrfFailed, 403));
    await expect(dm.startHealthRead('dev-1', KEY)).rejects.toMatchObject({ status: 403, code: 'csrf_failed' });
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(b.calls).toHaveLength(2);
  });

  it('does not refetch on any other 403', async () => {
    const { b, dm, refreshSession } = setup();
    route(b, 'POST', '/devices/dev-1/reads', json(errorForbidden, 403));
    await expect(dm.startHealthRead('dev-1', KEY)).rejects.toMatchObject({ code: 'forbidden' });
    expect(refreshSession).not.toHaveBeenCalled();
    expect(b.calls).toHaveLength(1);
  });
});

describe('device management: diagnostics and log reads', () => {
  it('sends the operation it is given, and the lines of a log read', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    await dm.startRead('dev-1', 'diagnostics.read', KEY);
    await dm.startRead('dev-1', 'logs.read', KEY, { lines: 200 });
    await dm.startRead('dev-1', 'logs.read', KEY);
    expect(b.calls.map((c) => JSON.parse(c.body!))).toEqual([
      { operation: 'diagnostics.read' },
      { operation: 'logs.read', lines: 200 },
      { operation: 'logs.read' },
    ]);
    expect(b.calls.every((c) => c.headers.get('Idempotency-Key') === KEY && c.headers.get('X-CSRF-Token') === CSRF)).toBe(true);
  });

  it('refuses lines outside 1 to 200, lines on another read, and an operation that is not a read', async () => {
    const { b, dm } = setup();
    await expect(dm.startRead('dev-1', 'logs.read', KEY, { lines: 0 })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.startRead('dev-1', 'logs.read', KEY, { lines: 201 })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.startRead('dev-1', 'logs.read', KEY, { lines: 1.5 })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.startRead('dev-1', 'health.read', KEY, { lines: 5 })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.startRead('dev-1', 'firmware.update' as never, KEY)).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toEqual([]);
  });
});

describe('device management: cancel', () => {
  it('a 200 is cancelled at once; a 202 is a recorded request; neither sends a body', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/jobs/job-1/cancel', json({ ...jobLogs, state: 'cancelled' }, 200), json(jobLogs, 202));
    await expect(dm.cancelJob('job-1')).resolves.toMatchObject({ answer: 'at_once', job: { state: 'cancelled' } });
    await expect(dm.cancelJob('job-1')).resolves.toMatchObject({ answer: 'requested' });
    for (const c of b.calls) {
      expect(c.body).toBeNull();
      expect(c.headers.get('Content-Type')).toBeNull();
      expect(c.headers.get('X-CSRF-Token')).toBe(CSRF);
    }
  });

  it('passes not_cancellable through, and never repeats a cancel whose outcome is unknown', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/jobs/job-1/cancel', json({ code: 'not_cancellable', message: 'ended', request_id: 'req-3', retryable: false }, 409));
    await expect(dm.cancelJob('job-1')).rejects.toMatchObject({ name: 'ApiError', status: 409, code: 'not_cancellable' });
    route(b, 'POST', '/jobs/job-2/cancel', text(502, 'Bad Gateway'));
    await expect(dm.cancelJob('job-2')).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.count(`POST ${DM_BASE}/jobs/job-2/cancel`)).toBe(1);
    await expect(dm.cancelJob('1')).rejects.toBeInstanceOf(DmArgumentError);
  });
});

describe('device management: audit', () => {
  it('reads a device\'s or a fleet\'s audit, after a cursor', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/audit?device_id=dev-1', json(auditPage));
    route(b, 'GET', '/audit?device_id=dev-1&after=aud-2', json({ entries: [] }));
    route(b, 'GET', '/audit?fleet_id=fl-a', json(auditPage));
    await expect(dm.readAudit({ deviceId: 'dev-1' })).resolves.toEqual(auditPage);
    await expect(dm.readAudit({ deviceId: 'dev-1' }, 'aud-2')).resolves.toEqual({ entries: [] });
    await expect(dm.readAudit({ fleetId: 'fl-a' })).resolves.toEqual(auditPage);
  });

  it('refuses a bad cursor or id before anything is sent; a refusal is an ApiError, a 404 without a body not served', async () => {
    const { b, dm } = setup();
    await expect(dm.readAudit({ deviceId: 'dev-1' }, 'job-2')).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.readAudit({ deviceId: '..' })).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toEqual([]);
    route(b, 'GET', '/audit?device_id=dev-1', json(errorForbidden, 403));
    await expect(dm.readAudit({ deviceId: 'dev-1' })).rejects.toMatchObject({ name: 'ApiError', status: 403 });
    route(b, 'GET', '/audit?device_id=dev-2', text(404));
    await expect(dm.readAudit({ deviceId: 'dev-2' })).rejects.toBeInstanceOf(DmNotServedError);
  });
});

describe('device management: enrolment', () => {
  it('opens an enrolment for a fleet with the body the contract has, its Idempotency-Key, and never repeats it', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/fleets/fl-a/enrolments', json(enrolmentOpen, 201));
    await expect(dm.createEnrolment('fl-a', { role: 'companion', assign_to: 'u-member' }, 'k-enrol-1')).resolves.toEqual(enrolmentOpen);
    expect(JSON.parse(b.calls[0]!.body!)).toEqual({ role: 'companion', assign_to: 'u-member' });
    expect(b.calls[0]!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(b.calls[0]!.headers.get('Idempotency-Key')).toBe('k-enrol-1');
    route(b, 'POST', '/fleets/fl-b/enrolments', text(504, 'Gateway Timeout'));
    await expect(dm.createEnrolment('fl-b', { role: 'repeater' }, 'k-enrol-2')).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.calls).toHaveLength(2);
  });

  it('refuses a malformed enrolment request before sending anything', async () => {
    const { b, dm } = setup();
    await expect(dm.createEnrolment('../x', { role: 'companion' }, 'k')).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.createEnrolment('fl-a', { role: 'room' as never }, 'k')).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.createEnrolment('fl-a', { role: 'companion', assign_to: 'a b' }, 'k')).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.createEnrolment('fl-a', { role: 'companion', ttl_s: 901 }, 'k')).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toHaveLength(0);
  });

  it("reads an enrolment back: the enrolee's read carries its nonce, an owner's does not, and a stranger's is a not_found", async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/enrolments/enr-1', json(enrolmentEnrolee));
    const mine = await dm.getEnrolment('enr-1');
    expect(mine.binding_nonce).toBe(enrolmentEnrolee.binding_nonce);
    expect(mine.binding_nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(b.calls[0]!.method).toBe('GET');
    route(b, 'GET', '/enrolments/enr-1', json(enrolmentState));
    expect('binding_nonce' in (await dm.getEnrolment('enr-1'))).toBe(false);
    route(b, 'GET', '/enrolments/enr-1', json(errorNotFound, 404));
    await expect(dm.getEnrolment('enr-1')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('binds with the body as given and returns the provisioning the Reader writes', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/enrolments/enr-1/bind', json(enrolmentBound, 200));
    const r = await dm.bindEnrolment('enr-1', BIND);
    expect(r.provisioning).toEqual(enrolmentBound.provisioning);
    expect(r.provisioning.deployment_text).toBe(JSON.stringify(r.provisioning.deployment));
    expect(JSON.parse(b.calls[0]!.body!)).toEqual(BIND);
    expect(b.calls[0]!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(b.calls[0]!.headers.get('Idempotency-Key')).toBeNull();
  });

  it('confirms with what the device answered', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/enrolments/enr-1/confirm', json(enrolmentCompleted, 200));
    const req = { outcome: 'provisioned' as const, read_back: '{"op":"deployment.read"}' };
    await expect(dm.confirmEnrolment('enr-1', req)).resolves.toEqual(enrolmentCompleted);
    expect(JSON.parse(b.calls[0]!.body!)).toEqual(req);
  });

  it('never repeats a bind or a confirmation on its own', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/enrolments/enr-1/bind', text(504, 'Gateway Timeout'));
    route(b, 'POST', '/enrolments/enr-1/confirm', () => {
      throw new TypeError('offline');
    });
    await expect(dm.bindEnrolment('enr-1', BIND)).rejects.toBeInstanceOf(AmbiguousSendError);
    await expect(dm.confirmEnrolment('enr-1', { outcome: 'not_provisioned', deployment_state: 'none' })).rejects.toBeInstanceOf(
      AmbiguousSendError,
    );
    expect(b.calls).toHaveLength(2);
  });

  it('passes a refusal through as the contract states it', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/enrolments/enr-1/bind', json({ code: 'already_enrolled', message: 'x', request_id: 'req-3', retryable: false }, 409));
    await expect(dm.bindEnrolment('enr-1', BIND)).rejects.toMatchObject({ status: 409, code: 'already_enrolled' });
  });
});

describe('device management: fleet reads', () => {
  it('lists the fleets the caller owns, uncached', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets', json(fleets));
    await expect(dm.listFleets()).resolves.toEqual(fleets);
    expect(b.calls).toHaveLength(1);
    expect(b.fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'GET', credentials: 'same-origin', cache: 'no-store' });
  });

  it('takes any 404 on the list of fleets as an older Backend, never a refusal', async () => {
    for (const r of [text(404), json(errorNotFound, 404)]) {
      const { b, dm } = setup();
      route(b, 'GET', '/fleets', r);
      await expect(dm.listFleets()).rejects.toBeInstanceOf(DmNotServedError);
    }
  });

  it('takes a 200 that is not JSON on the list of fleets as not served', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets', () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
    await expect(dm.listFleets()).rejects.toMatchObject({ name: 'DmNotServedError', reason: 'no_route' });
  });

  it('passes any other failure of the list of fleets through', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets', json(unavailable, 503));
    const err = await dm.listFleets().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 503, code: 'unavailable', requestId: 'req-9', message: 'audit is down' });
  });

  it('reads a page of a fleet with its cursor and limit', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets/fl-a/devices', json(fleetInventory));
    route(b, 'GET', '/fleets/fl-a/devices?cursor=dev-2&limit=200', json({ items: [], next_cursor: null }));
    await expect(dm.listFleetDevices('fl-a')).resolves.toEqual(fleetInventory);
    await expect(dm.listFleetDevices('fl-a', { cursor: 'dev-2', limit: 200 })).resolves.toEqual({ items: [], next_cursor: null });
    expect(b.calls.map((c) => c.path)).toEqual([`${DM_BASE}/fleets/fl-a/devices`, `${DM_BASE}/fleets/fl-a/devices?cursor=dev-2&limit=200`]);
  });

  it('encodes an opaque cursor', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets/fl-a/devices?cursor=a%2Fb%26c%3Dd', json({ items: [], next_cursor: null }));
    await dm.listFleetDevices('fl-a', { cursor: 'a/b&c=d' });
    expect(b.calls).toHaveLength(1);
  });

  it('a 403 or a 404 with the error body is the fleet\'s refusal; a 404 without one is not served', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets/fl-x/devices', json(errorForbidden, 403));
    route(b, 'GET', '/fleets/fl-y/devices', json(errorNotFound, 404));
    route(b, 'GET', '/fleets/fl-z/devices', text(404));
    await expect(dm.listFleetDevices('fl-x')).rejects.toMatchObject({ name: 'ApiError', status: 403 });
    await expect(dm.listFleetDevices('fl-y')).rejects.toMatchObject({ name: 'ApiError', status: 404 });
    await expect(dm.listFleetDevices('fl-z')).rejects.toBeInstanceOf(DmNotServedError);
  });

  it('refuses a bad fleet id, cursor or limit before anything is sent', async () => {
    const { b, dm } = setup();
    for (const bad of ['', '..', 'a/b', 'x'.repeat(65)]) await expect(dm.listFleetDevices(bad)).rejects.toBeInstanceOf(DmArgumentError);
    for (const limit of [0, 201, 1.5, Number.NaN]) await expect(dm.listFleetDevices('fl-a', { limit })).rejects.toBeInstanceOf(DmArgumentError);
    for (const cursor of ['', 'c'.repeat(513)]) await expect(dm.listFleetDevices('fl-a', { cursor })).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toEqual([]);
  });

  it('accepts the bounds of limit and cursor', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/fleets/fl-a/devices?limit=1', json({ items: [], next_cursor: null }));
    route(b, 'GET', `/fleets/fl-a/devices?cursor=${'c'.repeat(512)}`, json({ items: [], next_cursor: null }));
    await dm.listFleetDevices('fl-a', { limit: 1 });
    await dm.listFleetDevices('fl-a', { cursor: 'c'.repeat(512) });
    expect(b.calls).toHaveLength(2);
  });

  it('hands a 401 on a fleet read to the sign-out path', async () => {
    const { b, dm, onUnauthorized } = setup();
    route(b, 'GET', '/fleets', json({ code: 'unauthenticated', message: 'x', request_id: 'r', retryable: false }, 401));
    await expect(dm.listFleets()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('device management on the Reader API session', () => {
  it('uses the session CSRF token and its sign-out path', async () => {
    const b = createBackend();
    const onUnauthorized = vi.fn();
    b.on('GET /session', json(sessionWith({})));
    const api = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized });
    expect(api.csrfToken()).toBeNull();
    const session = await api.getSession();
    expect(api.csrfToken()).toBe(session.csrf_token);
    const dm = deviceManagementFor(api, b.fetchMock as unknown as typeof fetch);
    route(b, 'POST', '/devices/dev-1/reads', json(readAccepted, 202));
    await dm.startHealthRead('dev-1', KEY);
    expect(b.callsTo(`POST ${DM_BASE}/devices/dev-1/reads`)[0]!.headers.get('X-CSRF-Token')).toBe(session.csrf_token);
    route(b, 'GET', '/jobs', json({ code: 'unauthenticated', message: 'no', request_id: 'req-1', retryable: false }, 401));
    await expect(dm.listJobs()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    api.reset();
    expect(api.csrfToken()).toBeNull();
  });
});

describe('device management: changes', () => {
  const PREVIEW = { preview_id: 'prv-1', confirm_token: 'ct_' + 'a'.repeat(32) };
  it('lists the releases of a device', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/devices/dev-1/releases', json(releases));
    await expect(dm.listReleases('dev-1')).resolves.toEqual(releases);
    expect(b.calls[0]!.headers.get('X-CSRF-Token')).toBeNull();
  });

  it('previews with the CSRF token and exactly the contract\'s body, and no key', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/previews', json(previewAssign));
    await dm.previewOperation('dev-1', { operation: 'device.assign', user_id: 'u-user-1', extra: 1 } as never);
    await dm.previewOperation('dev-1', { operation: 'device.unassign', user_id: 'u-x' } as never);
    await dm.previewOperation('dev-1', { operation: 'firmware.update', release_id: 'rel-3' });
    await dm.previewOperation('dev-1', { operation: 'firmware.update', release_id: 'rel-3', method: 'serial_dfu' });
    const sent = b.callsTo(`POST ${DM_BASE}/devices/dev-1/previews`);
    expect(sent.map((c) => JSON.parse(c.body!))).toEqual([
      { operation: 'device.assign', user_id: 'u-user-1' },
      { operation: 'device.unassign' },
      { operation: 'firmware.update', release_id: 'rel-3' },
      { operation: 'firmware.update', release_id: 'rel-3', method: 'serial_dfu' },
    ]);
    expect(sent.every((c) => c.headers.get('X-CSRF-Token') === CSRF && c.headers.get('Idempotency-Key') === null)).toBe(true);
  });

  it('refuses a malformed preview before anything is sent', async () => {
    const { b, dm } = setup();
    await expect(dm.previewOperation('dev-1', { operation: 'device.assign', user_id: '..' })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.previewOperation('dev-1', { operation: 'firmware.update', release_id: 'rel 3' })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.previewOperation('dev-1', { operation: 'firmware.update', release_id: 'rel-3', method: 'usb' as never })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.previewOperation('dev-1', { operation: 'health.read' } as never)).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toHaveLength(0);
  });

  it('previews an offer to an address with the normalised address, and refuses an offer that names both targets, neither or a bad address', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/previews', json(previewOffer));
    await dm.previewOperation('dev-1', { operation: 'device.offer', address: ' New@Example.org ', expires_in_s: 3600 } as never);
    await dm.previewOperation('dev-1', { operation: 'device.offer', address: 'a@b' } as never);
    expect(b.callsTo(`POST ${DM_BASE}/devices/dev-1/previews`).map((c) => JSON.parse(c.body!))).toEqual([
      { operation: 'device.offer', address: 'new@example.org', expires_in_s: 3600 },
      { operation: 'device.offer', address: 'a@b' },
    ]);
    for (const bad of [{ address: 'a@b.c', account_id: 'u-user-1' }, {}, { address: 'plain' }, { address: 'a b@c' }, { address: 7 }]) {
      await expect(dm.previewOperation('dev-1', { operation: 'device.offer', ...bad } as never)).rejects.toBeInstanceOf(DmArgumentError);
    }
    expect(b.callsTo(`POST ${DM_BASE}/devices/dev-1/previews`)).toHaveLength(2);
  });

  it('previews an offer and its withdrawal with exactly the contract\'s body', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/devices/dev-1/previews', json(previewOffer));
    await dm.previewOperation('dev-1', { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 3600, extra: 1 } as never);
    await dm.previewOperation('dev-1', { operation: 'device.offer', account_id: 'u-user-1' } as never);
    await dm.previewOperation('dev-1', { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 300 });
    await dm.previewOperation('dev-1', { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 604800 });
    await dm.previewOperation('dev-1', { operation: 'device.offer_withdraw', offer_id: 'ofr-1', account_id: 'u-x' } as never);
    expect(b.callsTo(`POST ${DM_BASE}/devices/dev-1/previews`).map((c) => JSON.parse(c.body!))).toEqual([
      { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 3600 },
      { operation: 'device.offer', account_id: 'u-user-1' },
      { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 300 },
      { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 604800 },
      { operation: 'device.offer_withdraw', offer_id: 'ofr-1' },
    ]);
  });

  it('refuses an offer outside the contract\'s bounds before anything is sent', async () => {
    const { b, dm } = setup();
    for (const ttl of [299, 604801, 3600.5, '3600', 0, -1]) {
      await expect(dm.previewOperation('dev-1', { operation: 'device.offer', account_id: 'u-user-1', expires_in_s: ttl as never })).rejects.toBeInstanceOf(DmArgumentError);
    }
    await expect(dm.previewOperation('dev-1', { operation: 'device.offer', account_id: '..', expires_in_s: 3600 })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.previewOperation('dev-1', { operation: 'device.offer' } as never)).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.previewOperation('dev-1', { operation: 'device.offer_withdraw', offer_id: 'a/b' })).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.previewOperation('dev-1', { operation: 'device.offer_withdraw' } as never)).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toHaveLength(0);
  });

  it('reads a device\'s offers, uncached and without the CSRF token; a 404 with no body is not served', async () => {
    const { b, dm } = setup();
    route(b, 'GET', '/devices/dev-1/assignment-offers', json(assignmentOffers));
    await expect(dm.listDeviceOffers('dev-1')).resolves.toEqual(assignmentOffers);
    expect(b.calls[0]!.headers.get('X-CSRF-Token')).toBeNull();
    expect(b.fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'GET', cache: 'no-store' });
    const other = setup();
    route(other.b, 'GET', '/devices/dev-1/assignment-offers', text(404));
    await expect(other.dm.listDeviceOffers('dev-1')).rejects.toBeInstanceOf(DmNotServedError);
    await expect(dm.listDeviceOffers('..')).rejects.toBeInstanceOf(DmArgumentError);
  });

  it('applies once with the token and the key; the same key again is the first answer', async () => {
    const { b, dm } = setup();
    route(b, 'POST', '/previews/prv-1/apply', json(applyResult, 202), json(applyResult, 200));
    await expect(dm.applyPreview(PREVIEW.preview_id, PREVIEW.confirm_token, KEY)).resolves.toEqual({ replayed: false, result: applyResult });
    await expect(dm.applyPreview(PREVIEW.preview_id, PREVIEW.confirm_token, KEY)).resolves.toEqual({ replayed: true, result: applyResult });
    const sent = b.callsTo(`POST ${DM_BASE}/previews/prv-1/apply`);
    expect(sent.map((c) => JSON.parse(c.body!))).toEqual([{ confirm_token: PREVIEW.confirm_token }, { confirm_token: PREVIEW.confirm_token }]);
    expect(sent.map((c) => c.headers.get('Idempotency-Key'))).toEqual([KEY, KEY]);
  });

  it('refuses a malformed preview id, token or key, and never repeats an apply whose outcome is unknown', async () => {
    const { b, dm } = setup();
    await expect(dm.applyPreview('job-1', PREVIEW.confirm_token, KEY)).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.applyPreview(PREVIEW.preview_id, 'ct_short', KEY)).rejects.toBeInstanceOf(DmArgumentError);
    await expect(dm.applyPreview(PREVIEW.preview_id, PREVIEW.confirm_token, '')).rejects.toBeInstanceOf(DmArgumentError);
    expect(b.calls).toHaveLength(0);
    route(b, 'POST', '/previews/prv-1/apply', () => new Response('Bad Gateway', { status: 502 }));
    await expect(dm.applyPreview(PREVIEW.preview_id, PREVIEW.confirm_token, KEY)).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.calls).toHaveLength(1);
    route(b, 'POST', '/previews/prv-1/apply', json(errorStale, 409));
    await expect(dm.applyPreview(PREVIEW.preview_id, PREVIEW.confirm_token, KEY)).rejects.toMatchObject({ name: 'ApiError', status: 409, code: 'stale_preview' });
  });
});
