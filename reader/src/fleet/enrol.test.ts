import type { DmCapabilities, DmEnrolmentResult, DmJob } from '../api/deviceManagement';
import { confirmVerdict, createBody, detectTransports, enrolOffer, jobVerdict, offeredTransports, SecretBox, type EnrolDriver } from './enrol';

const feature = (state: string, reason?: string) => ({ name: 'enrolment', state, ...(reason ? { reason } : {}) });
const capsWith = (features: unknown[], owned = ['fl-a']) =>
  ({ contract: 'mecon-device-management/1.0.0-draft.6', caller: { user_id: 'u', is_admin: false, owned_fleets: owned }, features, devices: [] }) as unknown as DmCapabilities;

describe('enrolOffer', () => {
  it('is available only for an owned fleet with the feature available and the Fleet Owner role in the session', () => {
    expect(enrolOffer({ sessionFleet: true, caps: capsWith([feature('available')]), fleetId: 'fl-a' })).toEqual({ kind: 'available' });
    expect(enrolOffer({ sessionFleet: false, caps: capsWith([feature('available')]), fleetId: 'fl-a' }).kind).toBe('not_offered');
    expect(enrolOffer({ sessionFleet: true, caps: null, fleetId: 'fl-a' }).kind).toBe('loading');
    expect(enrolOffer({ sessionFleet: true, caps: capsWith([feature('available')], ['fl-b']), fleetId: 'fl-a' }).kind).toBe('not_offered');
    expect(enrolOffer({ sessionFleet: true, caps: capsWith([]), fleetId: 'fl-a' }).kind).toBe('not_offered');
  });
  it('carries the Backend\'s reason for a feature that is not enabled or not supported', () => {
    expect(enrolOffer({ sessionFleet: true, caps: capsWith([feature('not_enabled', 'off')]), fleetId: 'fl-a' })).toEqual({
      kind: 'not_offered',
      reason: 'Enrolment is not enabled by this Backend: off',
    });
    expect(enrolOffer({ sessionFleet: true, caps: capsWith([feature('unsupported')]), fleetId: 'fl-a' })).toEqual({
      kind: 'not_offered',
      reason: 'Enrolment is not supported by this Backend.',
    });
  });
});

describe('createBody', () => {
  it('assigns a Companion to the typed account or, blank, to nobody named; a Repeater to nobody', () => {
    expect(createBody('companion', '  ')).toEqual({ role: 'companion' });
    expect(createBody('companion', ' u-1 ')).toEqual({ role: 'companion', assign_to: 'u-1' });
    expect(createBody('repeater', 'u-1')).toEqual({ role: 'repeater' });
    expect(createBody('companion', 'a b')).toBeNull();
  });
});

describe('offeredTransports', () => {
  const drv = (transports?: EnrolDriver['transports']): EnrolDriver => ({ transports, open: async () => { throw new Error('unused'); } });
  const ids = (nav: object, d: EnrolDriver | null) => offeredTransports(detectTransports(nav), d).map((t) => t.id);
  it('offers nothing without a driver', () => expect(ids({ serial: {}, bluetooth: {} }, null)).toEqual([]));
  it('offers a transport only when the browser has it and the driver supports it', () => {
    expect(ids({ serial: {}, bluetooth: {} }, drv(['usb']))).toEqual(['usb']);
    expect(ids({ bluetooth: {} }, drv(['usb']))).toEqual([]);
    expect(ids({ serial: {} }, drv(['ble']))).toEqual([]);
    expect(ids({ serial: {}, bluetooth: {} }, drv(['usb', 'ble']))).toEqual(['usb', 'ble']);
    expect(ids({ serial: {}, bluetooth: {} }, drv(undefined))).toEqual(['usb', 'ble']);
    expect(ids({ serial: {}, bluetooth: {} }, drv([]))).toEqual([]);
  });
});

describe('detectTransports', () => {
  it('lists each transport with whether the browser has it, from the browser\'s own objects', () => {
    expect(detectTransports({}).map((t) => t.available)).toEqual([false, false]);
    expect(detectTransports({ serial: {} }).map((t) => t.available)).toEqual([true, false]);
    expect(detectTransports({ bluetooth: {} }).map((t) => t.available)).toEqual([false, true]);
    expect(detectTransports({ serial: {}, bluetooth: {} }).map((t) => t.id)).toEqual(['usb', 'ble']);
    expect(detectTransports(undefined).every((t) => !t.available)).toBe(true);
  });
});

describe('verdicts', () => {
  const res = (state: string, job: string, refusal: string | null = null) =>
    ({ state, device_refusal: refusal, job: { state: job } }) as unknown as DmEnrolmentResult;
  it('counts a device as added only for a completed enrolment with a succeeded job', () => {
    expect(confirmVerdict(res('completed', 'succeeded')).kind).toBe('added');
    expect(confirmVerdict(res('completed', 'dispatched')).kind).toBe('not_added');
    expect(confirmVerdict(res('bound', 'dispatched')).kind).toBe('not_added');
    expect(confirmVerdict(res('bound', 'dispatched', 'bad_broker_roles'))).toEqual({ kind: 'device_refused', code: 'bad_broker_roles' });
    expect(confirmVerdict(res('failed', 'failed')).kind).toBe('failed');
  });
  it('reads a job\'s state', () => {
    const v = (state: string) => jobVerdict({ state } as unknown as DmJob);
    expect([v('accepted'), v('dispatched'), v('succeeded'), v('expired'), v('cancelled'), v('failed'), v('refused'), v('unknown')]).toEqual([
      'open', 'bound', 'completed', 'expired', 'cancelled', 'failed', 'failed', 'unknown',
    ]);
  });
});

describe('SecretBox', () => {
  it('empties everything and closes its connection', () => {
    const close = vi.fn(async () => {});
    const box = new SecretBox();
    box.hold({ nonce: 'n', session: { hello: vi.fn(), provision: vi.fn(), close } });
    expect(box.empty).toBe(false);
    box.clear();
    expect(box.empty).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
