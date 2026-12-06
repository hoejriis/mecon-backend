import { ApiError } from '../api/client';
import {
  DmNotServedError,
  type DeviceManagementClient,
  type DmCapabilities,
  type DmDevice,
  type DmDeviceCapabilities,
  type DmFleetSummary,
  type DmInventoryItem,
} from '../api/deviceManagement';
import { can, errorText, ROLE_TEXT } from '../devices/ManagedDevices';

/**
 * The Fleet workspace's inventory, read-only: the devices of the fleets the caller owns. A Backend
 * that serves the fleet reads gives the fleets (`listFleets`) and each fleet's devices with what
 * each last reported (`listFleetDevices`, paged). An older Backend that does not is read as before:
 * its capabilities, each device joined with its own device read. Pure functions, and the paging of
 * one fleet; the loading lives in useFleetInventory.
 *
 * Truthful UI: a fact that is not reported (null in the inventory, or absent from the device view of
 * an older Backend) is "not reported" and never estimated; every reported fact is shown with the time
 * the Backend has for it; a device whose read failed, was refused, is unsupported or is not offered
 * to the caller says which; `online` is the Backend's last knowledge, and `last_heard_at` its last
 * observation, never current connectivity.
 */

/** Device reads run at most this many at a time: the inventory is one read per device. */
export const GET_DEVICE_CONCURRENCY = 4;

/** A value the contract does not report. */
export const NOT_REPORTED = 'not reported';

/** A page of a fleet's inventory: the contract's largest. */
export const INVENTORY_PAGE_LIMIT = 200;
/**
 * The most pages read of one fleet. A Backend whose cursor never ends is stopped here, and the
 * fleet says it was not read to the end.
 */
export const INVENTORY_PAGE_CAP = 20;

/** What a device last reported, each with its time; null is "not reported". */
export type ReportedFacts = Pick<DmInventoryItem, 'name' | 'last_heard_at' | 'battery' | 'uptime' | 'packets'>;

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
  /** From the inventory read: what the device reported. Absent for an older Backend's device read, which carries none. */
  facts?: ReportedFacts;
  /** The fleet's display name, when the list of fleets gave one. */
  fleetName?: string;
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

/** How the read of one fleet's inventory ended, with every device read up to there. */
export type FleetRead =
  | { outcome: 'complete' | 'capped'; items: DmInventoryItem[] }
  | { outcome: 'failed'; items: DmInventoryItem[]; error: unknown };

/**
 * Reads one fleet's inventory page by page, following `next_cursor` until it is null, and at most
 * INVENTORY_PAGE_CAP pages. A device that a page repeats is kept once. Never throws.
 */
export async function readFleet(dm: DeviceManagementClient, fleetId: string): Promise<FleetRead> {
  const items: DmInventoryItem[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < INVENTORY_PAGE_CAP; page++) {
    let answer;
    try {
      answer = await dm.listFleetDevices(fleetId, { cursor, limit: INVENTORY_PAGE_LIMIT });
    } catch (error) {
      return { outcome: 'failed', items, error };
    }
    for (const item of answer.items) {
      if (seen.has(item.device_id)) continue;
      seen.add(item.device_id);
      items.push(item);
    }
    if (answer.next_cursor === null) return { outcome: 'complete', items };
    cursor = answer.next_cursor;
  }
  return { outcome: 'capped', items };
}

/** A refusal of one fleet's inventory (403 or 404 with the contract's body), or null for any other failure. */
export function fleetRefusal(e: unknown): 'forbidden' | 'not_found' | null {
  if (e instanceof ApiError && e.status === 403) return 'forbidden';
  if (e instanceof ApiError && e.status === 404) return 'not_found';
  return null;
}

/** One inventory item as a row: its identity as the capabilities would give it, its view, and its facts. */
export function inventoryRow(item: DmInventoryItem, fleet: DmFleetSummary, stale: string | null): FleetRow {
  const { name, last_heard_at, battery, uptime, packets } = item;
  return {
    // The inventory is a Fleet Owner's read; it carries no per-device operations.
    caps: { device_id: item.device_id, fleet_id: fleet.fleet_id, role: item.role, principals: ['fleet_owner'], needs_recovery: item.needs_recovery, operations: [] },
    detail: stale === null ? { kind: 'ready', view: item } : { kind: 'stale', view: item, message: stale },
    facts: { name, last_heard_at, battery, uptime, packets },
    fleetName: fleet.name,
  };
}

/** A time of the contract (Unix epoch seconds on the Backend's clock), as the Reader shows times. */
export function formatBackendTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

/** A reported uptime: days and hours, hours and minutes, or seconds. */
export function formatDuration(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  if (m > 0) return `${m} min`;
  return `${seconds} s`;
}

const count = new Intl.NumberFormat();

/** The value of a battery report, or null when it holds neither a percentage nor a voltage. */
export function batteryValue(b: NonNullable<ReportedFacts['battery']>): string | null {
  const parts = [b.percent === null ? null : `${b.percent}%`, b.millivolts === null ? null : `${count.format(b.millivolts)} mV`].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

export type FactId = 'heard' | 'battery' | 'uptime' | 'packets';

/** One reported fact as shown: its value and its time, or "not reported". Never an estimate. */
export function factText(facts: ReportedFacts | undefined, fact: FactId): string {
  if (!facts) return NOT_REPORTED;
  switch (fact) {
    case 'heard':
      return facts.last_heard_at === null ? NOT_REPORTED : formatBackendTime(facts.last_heard_at);
    case 'battery': {
      const value = facts.battery ? batteryValue(facts.battery) : null;
      return value === null ? NOT_REPORTED : `${value} (reported ${formatBackendTime(facts.battery!.reported_at)})`;
    }
    case 'uptime':
      return facts.uptime === null ? NOT_REPORTED : `${formatDuration(facts.uptime.seconds)} (reported ${formatBackendTime(facts.uptime.reported_at)})`;
    case 'packets': {
      const p = facts.packets;
      if (p === null) return NOT_REPORTED;
      return `${count.format(p.last_24h)} / ${count.format(p.last_7d)} / ${count.format(p.total)} (counted ${formatBackendTime(p.counted_at)})`;
    }
  }
}

/** The name shown for a device: the name it reported, else its id. */
export function displayName(row: FleetRow): string {
  return row.facts?.name?.value ? row.facts.name.value : row.caps.device_id;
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

export type ColumnId = 'name' | 'fleet' | 'role' | 'online' | 'firmware' | 'update' | 'recovery' | FactId;

export const COLUMNS: ReadonlyArray<{ id: ColumnId; label: string }> = [
  { id: 'name', label: 'Device' },
  { id: 'fleet', label: 'Fleet' },
  { id: 'role', label: 'Role' },
  { id: 'online', label: 'Last known state' },
  { id: 'firmware', label: 'Firmware' },
  { id: 'update', label: 'Update' },
  { id: 'recovery', label: 'Needs recovery' },
  { id: 'heard', label: 'Last heard by the Backend' },
  { id: 'battery', label: 'Battery' },
  { id: 'uptime', label: 'Uptime' },
  { id: 'packets', label: 'Packets (24 h / 7 d / total)' },
];

const FACTS: ReadonlySet<ColumnId> = new Set<FactId>(['heard', 'battery', 'uptime', 'packets']);
const isFact = (col: ColumnId): col is FactId => FACTS.has(col);

/** The text of one cell, as shown. A value from a stale read says so. */
export function cellText(row: FleetRow, col: ColumnId): string {
  const { caps, detail } = row;
  switch (col) {
    case 'name':
      return displayName(row);
    case 'fleet':
      return row.fleetName ?? caps.fleet_id;
    case 'role':
      return ROLE_TEXT[caps.role];
    case 'recovery': {
      const view = viewOf(detail);
      return (view ? view.needs_recovery : caps.needs_recovery) ? 'Yes' : 'No';
    }
    case 'heard':
    case 'battery':
    case 'uptime':
    case 'packets': {
      const text = factText(row.facts, col);
      return detail.kind === 'stale' && text !== NOT_REPORTED ? `${text} (stale)` : text;
    }
    default: {
      const view = viewOf(detail);
      if (!view) return detailGap(detail);
      const stale = detail.kind === 'stale' ? ' (stale)' : '';
      if (col === 'online') return `${view.online ? 'Online' : 'Offline'} when last known${stale}`;
      // a version never reported is not a stale value: it has no age to show
      if (col === 'firmware') return view.firmware_version === null ? 'Not reported' : `${view.firmware_version}${stale}`;
      return `${view.update ? `In progress: ${view.update.phase}` : 'None open'}${stale}`;
    }
  }
}

export type SortDir = 'ascending' | 'descending';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/**
 * The numeric sort key of a reported fact, or null when it is not reported. Battery sorts by its
 * percentage; a report with only a voltage sorts after every percentage, by its voltage. Packets sort
 * by the last 24 hours, then the last 7 days, then the total.
 */
export function factKey(facts: ReportedFacts | undefined, fact: FactId): { group: number; values: number[] } | null {
  if (!facts) return null;
  switch (fact) {
    case 'heard':
      return facts.last_heard_at === null ? null : { group: 0, values: [facts.last_heard_at] };
    case 'battery': {
      const b = facts.battery;
      if (b?.percent != null) return { group: 0, values: [b.percent] };
      if (b?.millivolts != null) return { group: 1, values: [b.millivolts] };
      return null;
    }
    case 'uptime':
      return facts.uptime === null ? null : { group: 0, values: [facts.uptime.seconds] };
    case 'packets':
      return facts.packets === null ? null : { group: 0, values: [facts.packets.last_24h, facts.packets.last_7d, facts.packets.total] };
  }
}

/** Compares two fact keys. "Not reported" sorts last in both directions. */
function compareFacts(a: ReturnType<typeof factKey>, b: ReturnType<typeof factKey>, sign: number): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  if (a.group !== b.group) return a.group - b.group;
  for (let i = 0; i < a.values.length; i++) {
    const d = a.values[i]! - b.values[i]!;
    if (d !== 0) return sign * d;
  }
  return 0;
}

/**
 * Sorted by one column, then by device id; a new array. A reported fact sorts by its number, with
 * "not reported" last whichever the direction; any other column by its text.
 */
export function sortRows(rows: readonly FleetRow[], col: ColumnId, dir: SortDir): FleetRow[] {
  const sign = dir === 'ascending' ? 1 : -1;
  const primary = isFact(col)
    ? (a: FleetRow, b: FleetRow) => compareFacts(factKey(a.facts, col), factKey(b.facts, col), sign)
    : (a: FleetRow, b: FleetRow) => sign * collator.compare(cellText(a, col), cellText(b, col));
  return [...rows].sort((a, b) => primary(a, b) || collator.compare(a.caps.device_id, b.caps.device_id));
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

/** The rows of the chosen fleet that match the search (device id, reported name, hardware, firmware, role) and the filter. */
export function queryRows(rows: readonly FleetRow[], q: RowQuery): FleetRow[] {
  const needle = q.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (q.fleet !== null && row.caps.fleet_id !== q.fleet) return false;
    if (!matchesFilter(row, q.filter)) return false;
    if (!needle) return true;
    const view = viewOf(row.detail);
    const hay = [row.caps.device_id, row.facts?.name?.value ?? '', ROLE_TEXT[row.caps.role], view?.hardware ?? '', view?.firmware_version ?? ''];
    return hay.some((h) => h.toLowerCase().includes(needle));
  });
}
