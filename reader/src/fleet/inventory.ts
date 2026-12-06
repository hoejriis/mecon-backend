import { ApiError } from '../api/client';
import { DmNotServedError, type DmCapabilities, type DmDevice, type DmDeviceCapabilities } from '../api/deviceManagement';
import { can, errorText, ROLE_TEXT } from '../devices/ManagedDevices';

/**
 * The Fleet workspace's inventory, read-only: the devices of the fleets the caller owns, from the
 * Device Management API's capabilities, each joined with its own device read. Pure functions only;
 * the loading lives in useFleetInventory.
 *
 * Truthful UI: a value the contract does not carry is "not reported" and never estimated; a device
 * whose read failed, was refused, is unsupported or is not offered to the caller says which; and
 * `online` is the Backend's last knowledge, never current connectivity.
 */

/** Device reads run at most this many at a time: the inventory is one read per device. */
export const GET_DEVICE_CONCURRENCY = 4;

/** A value the contract does not report. */
export const NOT_REPORTED = 'not reported';

/** Columns the contract's device view does not carry; each cell says so. */
export const UNREPORTED_COLUMNS = ['Last heard', 'Battery', 'Uptime', 'Packets'] as const;

/** What is known of one device beyond its capabilities. */
export type Detail =
  | { kind: 'loading' }
  | { kind: 'ready'; view: DmDevice }
  /** A later read failed: the view is from the read before, and is shown as such. */
  | { kind: 'stale'; view: DmDevice; message: string }
  | { kind: 'refused'; reason: 'forbidden' | 'not_found'; message: string; requestId: string | null }
  | { kind: 'error'; message: string; requestId: string | null }
  /** The device does not support a device read (the capabilities say `unsupported`). */
  | { kind: 'unsupported'; reason: string | null }
  /** The capabilities do not allow this caller a device read. */
  | { kind: 'not_offered' };

export interface FleetRow {
  caps: DmDeviceCapabilities;
  detail: Detail;
}

/** The devices of the fleets the caller owns. A device merely assigned to the caller in another fleet is not in its fleet. */
export function fleetDevices(caps: DmCapabilities): DmDeviceCapabilities[] {
  const owned = new Set(caps.caller.owned_fleets);
  return caps.devices.filter((d) => owned.has(d.fleet_id) || d.principals.includes('fleet_owner'));
}

/** Every fleet the caller owns (an empty one too), and the fleet of every listed device, in order. */
export function fleetIds(caps: DmCapabilities): string[] {
  return [...new Set([...caps.caller.owned_fleets, ...fleetDevices(caps).map((d) => d.fleet_id)])].sort();
}

/** What a device read can give before it is made: from the capabilities alone. */
export function initialDetail(d: DmDeviceCapabilities): Detail {
  const read = can(d, 'device.read');
  if (read === 'available') return { kind: 'loading' };
  if (read === 'unsupported') {
    const reason = d.operations.find((o) => o.operation === 'device.read')?.reason ?? null;
    return { kind: 'unsupported', reason };
  }
  return { kind: 'not_offered' };
}

/** A failed device read: a refusal is a refusal, anything else leaves the device unknown. */
export function failedDetail(e: unknown, previous: Detail | undefined): Detail {
  if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
    return { kind: 'refused', reason: e.status === 403 ? 'forbidden' : 'not_found', ...errorText(e) };
  }
  const { message, requestId } = errorText(e);
  if (previous && (previous.kind === 'ready' || previous.kind === 'stale')) return { kind: 'stale', view: previous.view, message };
  return { kind: 'error', message: e instanceof DmNotServedError ? 'The device read is not served by this Backend.' : message, requestId };
}

/**
 * Runs `fn` over `items`, at most `limit` at a time, in order of start. `fn` must not throw: each
 * item's failure is its own, and the others go on.
 */
export async function mapBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function viewOf(detail: Detail): DmDevice | null {
  return detail.kind === 'ready' || detail.kind === 'stale' ? detail.view : null;
}

/** What a cell that needs the device read says when there is none. */
export function detailGap(detail: Detail): string {
  switch (detail.kind) {
    case 'loading':
      return 'Loading…';
    case 'refused':
      return detail.reason === 'forbidden' ? 'Refused' : 'Not found';
    case 'error':
      return 'Unknown';
    case 'unsupported':
      return 'Unsupported';
    case 'not_offered':
      return 'Not offered';
    default:
      return '';
  }
}

export type ColumnId = 'name' | 'fleet' | 'role' | 'online' | 'firmware' | 'update' | 'recovery';

export const COLUMNS: ReadonlyArray<{ id: ColumnId; label: string }> = [
  { id: 'name', label: 'Device' },
  { id: 'fleet', label: 'Fleet' },
  { id: 'role', label: 'Role' },
  { id: 'online', label: 'Last known state' },
  { id: 'firmware', label: 'Firmware' },
  { id: 'update', label: 'Update' },
  { id: 'recovery', label: 'Needs recovery' },
];

/** The text of one cell, as shown. A value from a stale read says so. */
export function cellText(row: FleetRow, col: ColumnId): string {
  const { caps, detail } = row;
  switch (col) {
    case 'name':
      return caps.device_id;
    case 'fleet':
      return caps.fleet_id;
    case 'role':
      return ROLE_TEXT[caps.role];
    case 'recovery': {
      const view = viewOf(detail);
      return (view ? view.needs_recovery : caps.needs_recovery) ? 'Yes' : 'No';
    }
    default: {
      const view = viewOf(detail);
      if (!view) return detailGap(detail);
      const stale = detail.kind === 'stale' ? ' (stale)' : '';
      if (col === 'online') return `${view.online ? 'Online' : 'Offline'} when last known${stale}`;
      if (col === 'firmware') return `${view.firmware_version}${stale}`;
      return `${view.update ? `In progress: ${view.update.phase}` : 'None open'}${stale}`;
    }
  }
}

export type SortDir = 'ascending' | 'descending';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Sorted by one column's text, then by device id; a new array. */
export function sortRows(rows: readonly FleetRow[], col: ColumnId, dir: SortDir): FleetRow[] {
  const sign = dir === 'ascending' ? 1 : -1;
  return [...rows].sort(
    (a, b) => sign * collator.compare(cellText(a, col), cellText(b, col)) || collator.compare(a.caps.device_id, b.caps.device_id),
  );
}

export const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'online', label: 'Online when last known' },
  { id: 'offline', label: 'Offline when last known' },
  { id: 'recovery', label: 'Needs recovery' },
  { id: 'unknown', label: 'Not read' },
] as const;
export type FilterId = (typeof FILTERS)[number]['id'];

export interface RowQuery {
  /** A fleet id, or null for every fleet. */
  fleet: string | null;
  search: string;
  filter: FilterId;
}

function matchesFilter(row: FleetRow, filter: FilterId): boolean {
  const view = viewOf(row.detail);
  switch (filter) {
    case 'online':
      return view?.online === true;
    case 'offline':
      return view?.online === false;
    case 'recovery':
      return cellText(row, 'recovery') === 'Yes';
    case 'unknown':
      return !view;
    default:
      return true;
  }
}

/** The rows of the chosen fleet that match the search (device id, hardware, firmware, role) and the filter. */
export function queryRows(rows: readonly FleetRow[], q: RowQuery): FleetRow[] {
  const needle = q.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (q.fleet !== null && row.caps.fleet_id !== q.fleet) return false;
    if (!matchesFilter(row, q.filter)) return false;
    if (!needle) return true;
    const view = viewOf(row.detail);
    const hay = [row.caps.device_id, ROLE_TEXT[row.caps.role], view?.hardware ?? '', view?.firmware_version ?? ''];
    return hay.some((h) => h.toLowerCase().includes(needle));
  });
}
