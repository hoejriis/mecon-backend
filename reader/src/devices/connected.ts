/**
 * Which of the account's listed devices is the one connected to this browser over USB or Bluetooth.
 *
 * Pure, no I/O. A connected device says only its own public key (its self-info). The Reader API ties a
 * key to a device through an identity: the identity's `public_key_prefix` starts the key, and the
 * identity's `device_id` names the device. A device is marked connected only when that chain gives
 * exactly one device id. A device that has not given its key, that no identity owns, or whose owners
 * name no device or more than one, is connected but not identified, and nothing in the list is marked
 * for it: the Reader never guesses which device it is.
 */
import type { Identity } from '../api/types';
import type { LocalPath } from '../messaging/attemptStatus';
import { ownsIdentity, type LocalDeviceHandle } from '../messaging/localPath';

export const PATHS: readonly LocalPath[] = ['usb', 'ble'];

export interface ConnectedDevices {
  /** Device id to the paths it is connected over, for each device identified. */
  byId: ReadonlyMap<string, readonly LocalPath[]>;
  /** Paths with a connected device that is not identified as any one device. */
  unidentified: readonly LocalPath[];
}

/** One connected path: the device's own key, or null until it gave one. */
export interface ConnectedLink {
  path: LocalPath;
  ownKey: string | null;
}

/** The links that are up and whose device finished identifying itself. */
export function connectedLinks(handles: Partial<Record<LocalPath, LocalDeviceHandle>>): ConnectedLink[] {
  const out: ConnectedLink[] = [];
  for (const path of PATHS) {
    const h = handles[path];
    if (!h) continue;
    const s = h.getSnapshot();
    if (s.link !== 'connected' || s.phase !== 'ready') continue;
    out.push({ path, ownKey: s.companion?.selfInfo?.publicKey ?? null });
  }
  return out;
}

export function connectedDevices(links: readonly ConnectedLink[], identities: readonly Identity[]): ConnectedDevices {
  const byId = new Map<string, LocalPath[]>();
  const unidentified: LocalPath[] = [];
  for (const link of links) {
    const ids = new Set(identities.filter((i) => ownsIdentity(link, i)).map((i) => i.device_id));
    const [only] = [...ids];
    if (ids.size !== 1 || only == null) {
      unidentified.push(link.path);
      continue;
    }
    byId.set(only, [...(byId.get(only) ?? []), link.path]);
  }
  return { byId, unidentified };
}

const NAME: Record<LocalPath, string> = { usb: 'USB', ble: 'Bluetooth' };

/** "USB", "Bluetooth", or "USB and Bluetooth". */
export function pathsText(paths: readonly LocalPath[]): string {
  return PATHS.filter((p) => paths.includes(p)).map((p) => NAME[p]).join(' and ');
}
