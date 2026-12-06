import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import { DmNotServedError, type DeviceManagementClient, type DmCapabilities } from '../api/deviceManagement';
import { errorText } from '../devices/ManagedDevices';
import { failedDetail, fleetDevices, GET_DEVICE_CONCURRENCY, initialDetail, mapBounded, type Detail } from './inventory';

export type Inventory =
  | { status: 'loading' }
  | { status: 'offline' }
  | { status: 'not_served' }
  | { status: 'refused'; message: string; requestId: string | null }
  | { status: 'error'; message: string; requestId: string | null }
  | { status: 'ready'; caps: DmCapabilities; details: Record<string, Detail> };

/**
 * Loads the inventory: the capabilities once, then one device read per readable device of the
 * caller's fleets, at most GET_DEVICE_CONCURRENCY at a time. Each read lands on its own row as it
 * answers, and one device's failure is that row's alone. `reload` reads everything again; a device
 * whose new read fails keeps its earlier view, marked stale.
 *
 * The session's `fleet` and `admin` capabilities only show the tab: every read here is still the
 * Backend's to authorize, and its refusal is shown as a refusal.
 */
export function useFleetInventory(dm: DeviceManagementClient, online: boolean): { inventory: Inventory; reload: () => void } {
  const [inventory, setInventory] = useState<Inventory>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // The details of the last load, for a reload whose device read fails.
  const last = useRef<Record<string, Detail>>({});

  useEffect(() => {
    // Offline: nothing is read; what was read stays on screen.
    if (!online) return;
    let live = true;
    (async () => {
      let caps: DmCapabilities;
      try {
        caps = await dm.getCapabilities();
      } catch (e) {
        if (!live) return;
        if (e instanceof DmNotServedError) setInventory({ status: 'not_served' });
        else if (e instanceof ApiError && e.status === 403) setInventory({ status: 'refused', ...errorText(e) });
        else setInventory({ status: 'error', ...errorText(e) });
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
      setInventory({ status: 'ready', caps, details: { ...details } });
      const readable = devices.filter((d) => initialDetail(d).kind === 'loading').map((d) => d.device_id);
      const land = (id: string, detail: Detail) => {
        if (!live) return;
        last.current = { ...last.current, [id]: detail };
        setInventory((cur) => (cur.status === 'ready' ? { ...cur, details: { ...cur.details, [id]: detail } } : cur));
      };
      await mapBounded(readable, GET_DEVICE_CONCURRENCY, async (id) => {
        if (!live) return;
        try {
          land(id, { kind: 'ready', view: await dm.getDevice(id) });
        } catch (e) {
          land(id, failedDetail(e, last.current[id]));
        }
      });
    })();
    return () => {
      live = false;
    };
  }, [dm, online, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { inventory: !online && inventory.status !== 'ready' ? { status: 'offline' } : inventory, reload };
}
