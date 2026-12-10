import { ApiError } from '../api/client';
import {
  DmNotServedError,
  type DeviceManagementClient,
  type DmCapabilities,
  type DmDevice,
  type DmDeviceCapabilities,
  type DmInventoryItem,
} from '../api/deviceManagement';
import device from '../../../contracts/device-management/v1/fixtures/device.json';
import fleetInventory from '../../../contracts/device-management/v1/fixtures/fleet-inventory.json';
import {
  cellText,
  displayName,
  factText,
  failedDetail,
  fleetDevices,
  fleetIds,
  fleetRefusal,
  formatBackendTime,
  formatDuration,
  initialDetail,
  INVENTORY_PAGE_CAP,
  INVENTORY_PAGE_LIMIT,
  inventoryRow,
  mapBounded,
  NOT_REPORTED,
  queryRows,
  readFleet,
  sortRows,
  type FleetRow,
} from './inventory';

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

const INV = fleetInventory.items as unknown as DmInventoryItem[];
const FLEET = { fleet_id: 'fl-a', name: 'North fleet', device_count: 2, owner_count: 1, health_policy: { every_s: 86400 } };
const bare = (device_id: string, over: Partial<DmInventoryItem> = {}): DmInventoryItem =>
  ({ ...INV[1]!, device_id, name: null, last_heard_at: null, battery: null, uptime: null, packets: null, ...over }) as DmInventoryItem;

/** A client whose inventory pages come from `pages`, keyed by cursor ('' for the first). */
function pager(pages: Record<string, { items: DmInventoryItem[]; next_cursor: string | null } | Error>) {
  const calls: Array<{ fleet: string; cursor?: string; limit?: number }> = [];
  const dm = {
    listFleetDevices: async (fleet: string, p: { cursor?: string; limit?: number } = {}) => {
      calls.push({ fleet, ...p });
      const answer = pages[p.cursor ?? ''];
      if (!answer) throw new Error(`no page for ${p.cursor}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as DeviceManagementClient;
  return { dm, calls };
}

describe('reading one fleet', () => {
  it('follows next_cursor to the last page, with the largest page', async () => {
    const { dm, calls } = pager({ '': { items: [INV[0]!], next_cursor: 'c1' }, c1: { items: [INV[1]!], next_cursor: null } });
    const r = await readFleet(dm, 'fl-a');
    expect(r).toEqual({ outcome: 'complete', items: [INV[0], INV[1]] });
    expect(INVENTORY_PAGE_LIMIT).toBe(200);
    expect(calls).toEqual([{ fleet: 'fl-a', cursor: undefined, limit: 200 }, { fleet: 'fl-a', cursor: 'c1', limit: 200 }]);
  });

  it('stops at the page cap when the cursor never ends, and keeps each device once', async () => {
    const { dm, calls } = pager({ '': { items: [INV[0]!], next_cursor: 'loop' }, loop: { items: [INV[0]!, INV[1]!], next_cursor: 'loop' } });
    const r = await readFleet(dm, 'fl-a');
    expect(r.outcome).toBe('capped');
    expect(r.items.map((i) => i.device_id)).toEqual(['dev-1', 'dev-2']);
    expect(INVENTORY_PAGE_CAP).toBe(20);
    expect(calls).toHaveLength(20);
  });

  it('a failure part-way returns what it read, and never throws', async () => {
    const busy = new ApiError(503, { code: 'unavailable', message: 'busy', request_id: 'r', retryable: true }, 'x');
    const { dm } = pager({ '': { items: [INV[0]!], next_cursor: 'c1' }, c1: busy });
    expect(await readFleet(dm, 'fl-a')).toEqual({ outcome: 'failed', items: [INV[0]], error: busy });
  });

  it('a 403 or a 404 is a refusal; anything else is not', () => {
    const e = (status: number, code: string) => new ApiError(status, { code, message: 'm', request_id: 'r', retryable: false }, 'x');
    expect(fleetRefusal(e(403, 'forbidden'))).toBe('forbidden');
    expect(fleetRefusal(e(404, 'not_found'))).toBe('not_found');
    expect(fleetRefusal(e(503, 'unavailable'))).toBeNull();
    expect(fleetRefusal(new DmNotServedError('no_route', 'x'))).toBeNull();
  });
});

describe('reported facts', () => {
  it('shows each value with its time, and "not reported" for every null', () => {
    const facts = inventoryRow(INV[0]!, FLEET, null).facts;
    expect(factText(facts, 'heard')).toBe(formatBackendTime(999900));
    expect(factText(facts, 'uptime')).toBe(`1 d 0 h (reported ${formatBackendTime(999800)})`);
    const none = inventoryRow(bare('d'), FLEET, null).facts;
    for (const f of ['heard', 'battery', 'uptime', 'packets'] as const) {
      expect(factText(none, f)).toBe(NOT_REPORTED);
      // An older Backend's device read carries no facts at all.
      expect(factText(undefined, f)).toBe(NOT_REPORTED);
    }
    const noValue = inventoryRow(bare('d', { battery: { percent: null, millivolts: null, reported_at: 1 } }), FLEET, null).facts;
    expect(factText(noValue, 'battery')).toBe(NOT_REPORTED);
    const percentOnly = inventoryRow(bare('d', { battery: { percent: 0, millivolts: null, reported_at: 1 } }), FLEET, null).facts;
    expect(factText(percentOnly, 'battery')).toBe(`0% (reported ${formatBackendTime(1)})`);
    const zeroUptime = inventoryRow(bare('d', { uptime: { seconds: 0, reported_at: 1 } }), FLEET, null).facts;
    expect(factText(zeroUptime, 'uptime')).toBe(`0 s (reported ${formatBackendTime(1)})`);
  });

  it('formats an uptime as days and hours, hours and minutes, minutes or seconds', () => {
    expect(formatDuration(59)).toBe('59 s');
    expect(formatDuration(60)).toBe('1 min');
    expect(formatDuration(3661)).toBe('1 h 1 min');
    expect(formatDuration(90061)).toBe('1 d 1 h');
  });

  it('formats a time as Unix epoch seconds on the Backend clock', () => {
    expect(formatBackendTime(86400)).toBe(new Date(86400 * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }));
  });

  it('names a device by the name it reported, else by its id', () => {
    expect(displayName(inventoryRow(INV[0]!, FLEET, null))).toBe('Synthetic node one');
    expect(displayName(inventoryRow(INV[1]!, FLEET, null))).toBe('dev-2');
    expect(displayName(inventoryRow(bare('dev-9', { name: { value: '', reported_at: 1 } }), FLEET, null))).toBe('dev-9');
    expect(displayName({ caps: dev('dev-7', 'fl-a'), detail: { kind: 'loading' } })).toBe('dev-7');
  });

  it('an inventory row is in the fleet asked for, under its name, and a stale one says so', () => {
    const row = inventoryRow(INV[0]!, FLEET, 'busy');
    expect(cellText(row, 'fleet')).toBe('North fleet');
    expect(row.caps.fleet_id).toBe('fl-a');
    expect(cellText(row, 'heard')).toBe(`${formatBackendTime(999900)} (stale)`);
    expect(cellText(inventoryRow(bare('d'), FLEET, 'busy'), 'heard')).toBe(NOT_REPORTED);
  });

  it('sorts a reported fact by number, with "not reported" last in both directions', () => {
    const rows = [
      inventoryRow(bare('n'), FLEET, null),
      inventoryRow(bare('b', { last_heard_at: 1000 }), FLEET, null),
      inventoryRow(bare('a', { last_heard_at: 99 }), FLEET, null),
      inventoryRow(bare('m'), FLEET, null),
    ];
    expect(sortRows(rows, 'heard', 'ascending').map((r) => r.caps.device_id)).toEqual(['a', 'b', 'm', 'n']);
    expect(sortRows(rows, 'heard', 'descending').map((r) => r.caps.device_id)).toEqual(['b', 'a', 'm', 'n']);
  });
});
