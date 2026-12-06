import { ApiError } from '../api/client';
import { DmNotServedError, type DmCapabilities, type DmDevice, type DmDeviceCapabilities } from '../api/deviceManagement';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import { failedDetail, fleetDevices, fleetIds, initialDetail, mapBounded, queryRows, sortRows, type FleetRow } from './inventory';

const dev = (device_id: string, fleet_id: string, over: Partial<DmDeviceCapabilities> = {}): DmDeviceCapabilities =>
  ({ device_id, fleet_id, role: 'companion', principals: ['fleet_owner'], needs_recovery: false, operations: [], ...over }) as DmDeviceCapabilities;
const caps = (devices: DmDeviceCapabilities[], owned: string[]): DmCapabilities =>
  ({ contract: 'mecon-device-management/1.0.0-draft.4', caller: { user_id: 'u', is_admin: false, owned_fleets: owned }, features: [], devices }) as DmCapabilities;
const VIEW = device as unknown as DmDevice;

describe('mapBounded', () => {
  it.each([1, 2, 4])('never runs more than %i at a time, and runs every item once', async (limit) => {
    let running = 0;
    let peak = 0;
    const seen: number[] = [];
    await mapBounded([1, 2, 3, 4, 5, 6, 7], limit, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 1));
      seen.push(n);
      running--;
    });
    expect(peak).toBe(limit);
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('runs nothing for no items', async () => {
    const fn = vi.fn(async () => {});
    await mapBounded([], 4, fn);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('the fleet', () => {
  it('lists only devices of fleets the caller owns, and every owned fleet, empty ones too', () => {
    const c = caps([dev('a', 'fl-a'), dev('x', 'fl-z', { principals: ['assigned_user'] }), dev('b', 'fl-b', { principals: ['fleet_owner', 'assigned_user'] })], ['fl-a', 'fl-c']);
    expect(fleetDevices(c).map((d) => d.device_id)).toEqual(['a', 'b']);
    expect(fleetIds(c)).toEqual(['fl-a', 'fl-b', 'fl-c']);
  });

  it('reads a device only when the capabilities allow and support it', () => {
    expect(initialDetail(dev('a', 'f', { operations: [{ operation: 'device.read', allowed: true, availability: 'available' }] })).kind).toBe('loading');
    expect(initialDetail(dev('a', 'f', { operations: [{ operation: 'device.read', allowed: true, availability: 'unsupported' }] })).kind).toBe('unsupported');
    expect(initialDetail(dev('a', 'f', { operations: [{ operation: 'device.read', allowed: false, availability: 'available' }] })).kind).toBe('not_offered');
    expect(initialDetail(dev('a', 'f')).kind).toBe('not_offered');
  });

  it('tells a refusal, a stale view and an unknown device apart', () => {
    const forbidden = new ApiError(403, { code: 'forbidden', message: 'no', request_id: 'r', retryable: false }, 'x');
    const notFound = new ApiError(404, { code: 'not_found', message: 'no', request_id: 'r', retryable: false }, 'x');
    const busy = new ApiError(503, { code: 'unavailable', message: 'busy', request_id: 'r', retryable: true }, 'x');
    const ready = { kind: 'ready', view: VIEW } as const;
    expect(failedDetail(forbidden, ready)).toMatchObject({ kind: 'refused', reason: 'forbidden' });
    expect(failedDetail(notFound, undefined)).toMatchObject({ kind: 'refused', reason: 'not_found' });
    expect(failedDetail(busy, ready)).toMatchObject({ kind: 'stale', view: VIEW, message: 'busy' });
    expect(failedDetail(busy, { kind: 'loading' })).toMatchObject({ kind: 'error', message: 'busy', requestId: 'r' });
    expect(failedDetail(new DmNotServedError('no_route', 'x'), undefined)).toMatchObject({ kind: 'error' });
  });

  it('sorts with a device-id tie-break, and filters by fleet', () => {
    const rows: FleetRow[] = [
      { caps: dev('c', 'fl-b'), detail: { kind: 'ready', view: { ...VIEW, firmware_version: '1.10.0' } } },
      { caps: dev('a', 'fl-a'), detail: { kind: 'ready', view: { ...VIEW, firmware_version: '1.9.0' } } },
      { caps: dev('b', 'fl-a'), detail: { kind: 'ready', view: { ...VIEW, firmware_version: '1.9.0' } } },
    ];
    expect(sortRows(rows, 'firmware', 'ascending').map((r) => r.caps.device_id)).toEqual(['a', 'b', 'c']);
    expect(sortRows(rows, 'firmware', 'descending').map((r) => r.caps.device_id)).toEqual(['c', 'a', 'b']);
    expect(queryRows(rows, { fleet: 'fl-a', search: '', filter: 'all' }).map((r) => r.caps.device_id)).toEqual(['a', 'b']);
    expect(queryRows(rows, { fleet: null, search: '', filter: 'all' })).toHaveLength(3);
  });
});
