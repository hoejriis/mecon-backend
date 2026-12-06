import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import {
  DmNotServedError,
  type DeviceManagementClient,
  type DmCapabilities,
  type DmDevice,
  type DmFleetList,
  type DmFleetSummary,
  type DmInventoryItem,
} from '../api/deviceManagement';
import { errorText } from '../devices/ManagedDevices';
import { failedDetail, fleetDevices, fleetRefusal, GET_DEVICE_CONCURRENCY, initialDetail, mapBounded, readFleet, type Detail } from './inventory';

/** Fleets are read at most this many at a time; each fleet's pages one after another. */
export const FLEET_READ_CONCURRENCY = 2;

/** Where one fleet's inventory read stands. */
export type FleetState =
  | { kind: 'loading' }
  | { kind: 'ready' }
  /** Read up to INVENTORY_PAGE_CAP pages and stopped: the fleet may hold more devices. */
  | { kind: 'capped' }
  | { kind: 'refused'; reason: 'forbidden' | 'not_found'; message: string; requestId: string | null }
  | { kind: 'error'; message: string; requestId: string | null };

export interface FleetLoad {
  fleet: DmFleetSummary;
  state: FleetState;
  items: DmInventoryItem[];
  /** The items are from the read before, because this read failed; the message says why. */
  stale: string | null;
}

export type Inventory =
  | { status: 'loading' }
  | { status: 'offline' }
  | { status: 'not_served' }
  | { status: 'refused'; message: string; requestId: string | null }
  | { status: 'error'; message: string; requestId: string | null }
  /** A Backend that serves the fleet reads: the fleets the caller owns, each with its inventory. */
  | { status: 'ready'; source: 'inventory'; fleets: FleetLoad[] }
  /** An older Backend: the capabilities, and one device read per device. */
  | { status: 'ready'; source: 'capabilities'; caps: DmCapabilities; details: Record<string, Detail> };

/**
 * Loads the inventory. First the list of fleets: when the Backend serves it, each fleet's devices
 * come from its inventory read, paged (readFleet), and a refusal or failure of one fleet is that
 * fleet's alone. When it does not (DmNotServedError), the inventory is read as an older Backend
 * allows: the capabilities once, then one device read per readable device of the caller's fleets,
 * at most GET_DEVICE_CONCURRENCY at a time, each landing on its own row.
 *
 * `reload` reads everything again; what was read stays on screen meanwhile, and a fleet or a device
 * whose new read fails keeps its earlier values, marked stale. A refusal drops them.
 *
 * The session's `fleet` and `admin` capabilities only show the tab: every read here is still the
 * Backend's to authorize, and its refusal is shown as a refusal.
 */
export function useFleetInventory(
  dm: DeviceManagementClient,
  online: boolean,
): { inventory: Inventory; reload: () => void; landDevice: (view: DmDevice) => void } {
  const [inventory, setInventory] = useState<Inventory>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // The device details of the last capabilities load, for a reload whose device read fails.
  const last = useRef<Record<string, Detail>>({});
  // The items of each fleet from the last inventory load, for a reload whose fleet read fails.
  const lastItems = useRef<Record<string, DmInventoryItem[]>>({});

  useEffect(() => {
    // Offline: nothing is read; what was read stays on screen.
    if (!online) return;
    let live = true;

    const failed = (e: unknown) => {
      if (!live) return;
      if (e instanceof DmNotServedError) setInventory({ status: 'not_served' });
      else if (e instanceof ApiError && e.status === 403) setInventory({ status: 'refused', ...errorText(e) });
      else setInventory({ status: 'error', ...errorText(e) });
    };

    const fromInventory = async (list: DmFleetList) => {
      const previous = lastItems.current;
      const loads: FleetLoad[] = list.items.map((fleet) => ({ fleet, state: { kind: 'loading' }, items: previous[fleet.fleet_id] ?? [], stale: null }));
      lastItems.current = Object.fromEntries(loads.map((l) => [l.fleet.fleet_id, l.items]));
      setInventory({ status: 'ready', source: 'inventory', fleets: loads });
      const land = (load: FleetLoad) => {
        if (!live) return;
        lastItems.current = { ...lastItems.current, [load.fleet.fleet_id]: load.items };
        setInventory((cur) =>
          cur.status === 'ready' && cur.source === 'inventory'
            ? { ...cur, fleets: cur.fleets.map((l) => (l.fleet.fleet_id === load.fleet.fleet_id ? load : l)) }
            : cur,
        );
      };
      await mapBounded(loads, FLEET_READ_CONCURRENCY, async ({ fleet, items: before }) => {
        if (!live) return;
        const read = await readFleet(dm, fleet.fleet_id);
        if (read.outcome !== 'failed') {
          land({ fleet, state: { kind: read.outcome === 'capped' ? 'capped' : 'ready' }, items: read.items, stale: null });
          return;
        }
        const reason = fleetRefusal(read.error);
        const { message, requestId } = errorText(read.error);
        if (reason) {
          land({ fleet, state: { kind: 'refused', reason, message, requestId }, items: [], stale: null });
          return;
        }
        // A failure part-way keeps the pages it read; one before any page keeps the read before, marked stale.
        const keepBefore = read.items.length === 0 && before.length > 0;
        land({ fleet, state: { kind: 'error', message, requestId }, items: keepBefore ? before : read.items, stale: keepBefore ? message : null });
      });
    };

    const fromCapabilities = async () => {
      let caps: DmCapabilities;
      try {
        caps = await dm.getCapabilities();
      } catch (e) {
        failed(e);
        return;
      }
      if (!live) return;
      const devices = fleetDevices(caps);
      const previous = last.current;
      const details: Record<string, Detail> = {};
      for (const d of devices) {
        const init = initialDetail(d);
        // While a reload reads a device again, its earlier view stays on screen.
        const before = previous[d.device_id];
        details[d.device_id] = init.kind === 'loading' && before && (before.kind === 'ready' || before.kind === 'stale') ? before : init;
      }
      last.current = details;
      setInventory({ status: 'ready', source: 'capabilities', caps, details: { ...details } });
      const readable = devices.filter((d) => initialDetail(d).kind === 'loading').map((d) => d.device_id);
      const land = (id: string, detail: Detail) => {
        if (!live) return;
        last.current = { ...last.current, [id]: detail };
        setInventory((cur) => (cur.status === 'ready' && cur.source === 'capabilities' ? { ...cur, details: { ...cur.details, [id]: detail } } : cur));
      };
      await mapBounded(readable, GET_DEVICE_CONCURRENCY, async (id) => {
        if (!live) return;
        try {
          land(id, { kind: 'ready', view: await dm.getDevice(id) });
        } catch (e) {
          land(id, failedDetail(e, last.current[id]));
        }
      });
    };

    (async () => {
      let list: DmFleetList;
      try {
        list = await dm.listFleets();
      } catch (e) {
        if (!live) return;
        // An older Backend without the fleet reads: the capabilities path, unchanged.
        if (e instanceof DmNotServedError) await fromCapabilities();
        else failed(e);
        return;
      }
      if (!live) return;
      await fromInventory(list);
    })();
    return () => {
      live = false;
    };
  }, [dm, online, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  /**
   * A device read again (after a change on its page): its row takes the new view, unless the row
   * already holds a newer revision. The list, the overview and the device page all show it.
   */
  const landDevice = useCallback((view: DmDevice) => {
    const older = (rev: number) => view.device_rev >= rev;
    const patchItems = (items: DmInventoryItem[]) =>
      items.map((it) => (it.device_id === view.device_id && older(it.device_rev) ? { ...it, ...view } : it));
    lastItems.current = Object.fromEntries(Object.entries(lastItems.current).map(([id, items]) => [id, patchItems(items)]));
    const before = last.current[view.device_id];
    const keep = before && (before.kind === 'ready' || before.kind === 'stale') && !older(before.view.device_rev);
    if (before && !keep) last.current = { ...last.current, [view.device_id]: { kind: 'ready', view } };
    setInventory((cur) => {
      if (cur.status !== 'ready') return cur;
      if (cur.source === 'inventory') return { ...cur, fleets: cur.fleets.map((l) => ({ ...l, items: patchItems(l.items) })) };
      const d = cur.details[view.device_id];
      if (!d) return cur;
      if ((d.kind === 'ready' || d.kind === 'stale') && !older(d.view.device_rev)) return cur;
      return { ...cur, details: { ...cur.details, [view.device_id]: { kind: 'ready', view } } };
    });
  }, []);
  return { inventory: !online && inventory.status !== 'ready' ? { status: 'offline' } : inventory, reload, landDevice };
}
