import { useState } from 'react';
import { useDevices } from '../device/DeviceContext';
import type { LocalPath } from '../messaging/attemptStatus';
import { useOnline } from './States';

/**
 * The top bar's connectivity (decided 29 November 2026): the Backend, and the device the person carries over USB
 * or Bluetooth, with the controls to connect it.
 *
 * Truthful states. A browser without the API says so ("not supported here"), which differs from a
 * device that is not connected, from a refusal and from a live link. Only a link that is connected
 * and identified is "connected". Showing or connecting a device here never changes a send path:
 * each send still chooses its own path, explicitly (ADR-012).
 */

const NAME: Record<LocalPath, string> = { usb: 'USB', ble: 'Bluetooth' };

type Shown = { text: string; tone: 'ok' | 'busy' | 'off' | 'bad'; action: 'connect' | 'disconnect' | null };

/** What one local path shows. Exported for its tests. */
export function linkShown(hasApi: boolean, snap: { link: string; phase: string } | undefined): Shown {
  if (!snap) return hasApi ? { text: 'not connected', tone: 'off', action: 'connect' } : { text: 'not supported here', tone: 'off', action: null };
  switch (snap.link) {
    case 'unsupported':
      return { text: 'not supported here', tone: 'off', action: null };
    case 'requesting':
      return { text: 'connecting…', tone: 'busy', action: null };
    case 'connected':
      // Only a ready link is connected. One that opened but could not be identified (not a MeshCore
      // device, an unsupported role) says so for good, never "identifying…"; a closed one is not connected.
      if (snap.phase === 'ready') return { text: 'connected', tone: 'ok', action: 'disconnect' };
      if (snap.phase === 'failed') return { text: 'not identified', tone: 'bad', action: 'disconnect' };
      if (snap.phase === 'closed') return { text: 'not connected', tone: 'off', action: 'connect' };
      return { text: 'identifying…', tone: 'busy', action: 'disconnect' };
    case 'denied':
      return { text: 'access refused', tone: 'bad', action: 'connect' };
    case 'busy':
      return { text: 'in use elsewhere', tone: 'bad', action: 'connect' };
    case 'unplugged':
      return { text: 'unplugged', tone: 'bad', action: 'connect' };
    default:
      return { text: 'not connected', tone: 'off', action: 'connect' };
  }
}

export function Connectivity() {
  const online = useOnline();
  const devices = useDevices();
  const [message, setMessage] = useState<string | null>(null);
  return (
    <div className="connectivity" role="group" aria-label="Connectivity">
      {/* This is the browser's own network flag, not the Backend: a Backend that is down or behind a
          captive portal still reads "online" here, so the words claim no more than that. */}
      <span className={`conn conn-${online ? 'ok' : 'off'}`} data-testid="conn-backend">
        Backend: {online ? 'online' : 'offline (this device)'}
      </span>
      {(['usb', 'ble'] as const).map((p) => {
        const s = linkShown(devices.hasApi(p), devices.handles[p]?.getSnapshot());
        return (
          <span key={p} className={`conn conn-${s.tone}`} data-testid={`conn-${p}`}>
            {NAME[p]}: {s.text}
            {s.action === 'connect' && (
              <button
                type="button"
                className="conn-btn"
                onClick={() => {
                  setMessage(null);
                  void devices.connect(p).then(setMessage);
                }}
              >
                Connect {NAME[p]}
              </button>
            )}
            {s.action === 'disconnect' && (
              <button type="button" className="conn-btn" onClick={() => void devices.disconnect(p)}>
                Disconnect {NAME[p]}
              </button>
            )}
          </span>
        );
      })}
      {message && (
        <span className="conn-msg" role="status">
          {message}
        </span>
      )}
    </div>
  );
}
