/**
 * Send paths: which of Backend, Bluetooth and USB a message can go through right now.
 *
 * Pure decisions, no I/O. Only type imports from the device layer, so the main bundle carries
 * no Bluetooth or serial code (the device layer is a lazy chunk, device/factory.ts).
 *
 * A path is offered only when it can actually carry this send:
 *  - Backend: the session's `send` capability is available and the Reader is online.
 *  - Bluetooth / USB: a DeviceSession is connected and ready, its detected capabilities include
 *    the send operation for the target kind, and the device is the sending identity's own
 *    (its public key starts with the identity's `public_key_prefix`).
 * A local path is offered only when the device mapping (device/destinations.ts) finds this Backend
 * target on the device: exactly one device contact for a DM (or several, when the user must pick
 * among those and only those), exactly one device channel for a channel. A target that is not on the
 * device, or not unambiguous, gets no local path and the reason is shown (`localUnavailable`).
 * Whether the offline rules permit a local send is a separate, later decision (the guard); a path
 * the guard blocks is still offered, with the reason, so the user is told why.
 *
 * Nothing here ever changes a path after a send. The caller passes the user's explicit choice.
 */
import type { Identity, Target } from '../api/types';
import type { AttemptFacts } from '../ble/adapter';
import type { Capability } from '../device/detect';
import type { BackendDest, MapOutcome } from '../device/destinations';
import type { DeviceSession, LocalSendAuth, SessionResult, SessionSnapshot } from '../device/session';
import { PATH_LABEL, type LocalPath, type SendPath } from './attemptStatus';

export { PATH_LABEL };
export type { LocalPath, SendPath };

/** The slice of a DeviceSession the messaging layer uses. A DeviceSession satisfies it. */
export type LocalDeviceHandle = Pick<DeviceSession, 'path' | 'subscribe' | 'getSnapshot' | 'can' | 'mapDestination' | 'sendDirect' | 'sendChannel' | 'connect' | 'reconnect' | 'disconnect'>;
export type { AttemptFacts, LocalSendAuth, SessionResult, SessionSnapshot };

export const sendCapability = (kind: Target['kind']): Capability => (kind === 'contact' ? 'message.send.direct' : 'message.send.channel');

/** What the path decision needs to know about one device. */
export interface DeviceView {
  path: LocalPath;
  /** The link is up and the device finished identifying itself. */
  connected: boolean;
  /** Capabilities the device can use right now (detected, and its messaging driver is up). */
  capabilities: readonly Capability[];
  /** The device's own public key (hex), from its self-info; null until known. */
  ownKey: string | null;
  /** What the device mapping says about the Backend target of this send; null when no mapping was asked or the device is not ready. */
  destination: MapOutcome | null;
}

const SEND_CAPS: readonly Capability[] = ['message.send.direct', 'message.send.channel'];

export function deviceView(h: LocalDeviceHandle, dest: BackendDest | null = null, pick?: string): DeviceView {
  const s = h.getSnapshot();
  const connected = s.link === 'connected' && s.phase === 'ready';
  const need: Capability | null = dest ? (dest.kind === 'contact' ? 'message.send.direct' : 'message.send.channel') : null;
  return {
    destination: dest && need && connected && h.can(need) ? h.mapDestination(dest, pick) : null,
    path: h.path,
    connected,
    capabilities: connected ? [...(s.detected?.capabilities ?? []).filter((c) => !SEND_CAPS.includes(c)), ...SEND_CAPS.filter((c) => h.can(c))] : [],
    ownKey: s.companion?.selfInfo?.publicKey ?? null,
  };
}

/** Whether this device is the one the identity belongs to: its own key starts with the identity's prefix. */
export function ownsIdentity(d: Pick<DeviceView, 'ownKey'>, identity: Pick<Identity, 'public_key_prefix'> | null): boolean {
  if (!identity || !d.ownKey || identity.public_key_prefix === '') return false;
  return d.ownKey.toLowerCase().startsWith(identity.public_key_prefix.toLowerCase());
}

export interface PathInput {
  sendState: 'available' | 'unavailable' | 'forbidden';
  online: boolean;
  devices: readonly DeviceView[];
  target: Target;
  identity: Identity | null;
}

/** The paths that can carry this send, in display order (Backend first). */
export function availablePaths(i: PathInput): SendPath[] {
  const out: SendPath[] = [];
  if (i.sendState === 'available' && i.online) out.push('backend');
  const need = sendCapability(i.target.kind);
  for (const path of ['ble', 'usb'] as const) {
    const d = i.devices.find((x) => x.path === path);
    if (!d || !d.connected || !d.capabilities.includes(need) || !ownsIdentity(d, i.identity)) continue;
    // Only a target the device mapping found is offered. For a contact, several matches are offered so
    // the user can choose among exactly those; nothing else (zero, unknown, a channel that is not
    // unique) has a local path.
    const m = d.destination;
    if (m && (m.ok || (i.target.kind === 'contact' && m.code === 'ambiguous'))) out.push(path);
  }
  return out;
}

/** For each local path that could carry this send but for the mapping: the truthful reason it is not offered. */
export function localUnavailable(i: PathInput): Array<{ path: LocalPath; reason: string }> {
  const need = sendCapability(i.target.kind);
  const out: Array<{ path: LocalPath; reason: string }> = [];
  for (const path of ['ble', 'usb'] as const) {
    const d = i.devices.find((x) => x.path === path);
    if (!d || !d.connected || !d.capabilities.includes(need) || !ownsIdentity(d, i.identity)) continue;
    const m = d.destination;
    if (m && !m.ok && !(i.target.kind === 'contact' && m.code === 'ambiguous')) out.push({ path, reason: m.reason });
  }
  return out;
}

/** A connected device that cannot send as the chosen sender, and why. */
export interface IdentityMismatch {
  path: LocalPath;
  /** The one identity the user may send as that owns the device, or null when none or several do. */
  deviceIdentity: Identity | null;
  /** The device has not given its own key yet, so whose it is cannot be told. */
  unidentified: boolean;
}

/**
 * Connected devices that could carry this kind of send but are not the sending identity's own device.
 * Such a device is never used to send as another identity, and the Reader never switches the sender for
 * the user: it says why the device is not offered, and names the identity the device does send as, but
 * only when exactly one identity the user may send as is that device's own (a key prefix shared by two is
 * no answer). A device that has not yet given its own key is reported as unidentified, with no identity.
 */
export function identityMismatch(i: PathInput, offered: readonly Identity[]): IdentityMismatch[] {
  const chosen = i.identity;
  if (!chosen) return [];
  const need = sendCapability(i.target.kind);
  const out: IdentityMismatch[] = [];
  for (const path of ['ble', 'usb'] as const) {
    const d = i.devices.find((x) => x.path === path);
    if (!d || !d.connected || !d.capabilities.includes(need)) continue;
    if (!d.ownKey) {
      out.push({ path, deviceIdentity: null, unidentified: true });
      continue;
    }
    if (ownsIdentity(d, chosen)) continue;
    // The chosen sender cannot be among the owners: a device it owns was skipped above.
    const owners = offered.filter((x) => ownsIdentity(d, x));
    out.push({ path, deviceIdentity: owners.length === 1 ? owners[0]! : null, unidentified: false });
  }
  return out;
}

/**
 * The starting choice, nothing more: after it only the user changes the path, and an attempt keeps the
 * path it started on. A connected device that can send as the chosen identity is preferred over the
 * Backend, but only one that is `ready`: it found the target outright (a contact with several matches on
 * the device is offered, not chosen, because the user must pick one first). Otherwise the Backend while
 * online and offered, else the first local path.
 */
export function defaultPath(avail: readonly SendPath[], online: boolean, ready: readonly LocalPath[] = []): SendPath | null {
  const direct = avail.find((p): p is LocalPath => p !== 'backend' && ready.includes(p));
  if (direct) return direct;
  if (online && avail.includes('backend')) return 'backend';
  return avail.find((p) => p !== 'backend') ?? avail[0] ?? null;
}

/** The lease operation for a target kind. */
export const leaseOp = (kind: Target['kind']): 'send.direct' | 'send.channel' => (kind === 'contact' ? 'send.direct' : 'send.channel');
