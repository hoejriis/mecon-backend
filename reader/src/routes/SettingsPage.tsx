import { useEffect } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import type { CapabilityState } from '../api/types';
import { BUILD_COMMIT } from '../buildInfo';
import { hasRole } from '../tabs';
import { OfflineSettings } from '../offline/OfflineSettings';
import { PushSettings } from '../push/PushSettings';
import { AssignmentOffers } from '../devices/AssignmentOffers';
import { ManagedDevices } from '../devices/ManagedDevices';
import { connectedDevices, connectedLinks, type ConnectedDevices } from '../devices/connected';
import { useDevices } from '../device/DeviceContext';
import { useMessaging } from '../messaging/MessagingContext';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';

/*
 * The Settings workspace: a role-aware left menu beside the chosen section (the shared split-pane
 * pattern). On a phone the menu is the page at /settings and a section is a drill-down with Back.
 * A role gate is advisory, as everywhere in the Reader: it only decides what is shown, and the
 * server authorizes every operation.
 */

interface Section {
  id: 'user' | 'app' | 'devices' | 'fleet' | 'users' | 'system';
  label: string;
  /** Shown only when one of these session capabilities is `available`. */
  roles?: readonly ('fleet' | 'admin')[];
}

const SECTIONS: readonly Section[] = [
  { id: 'user', label: 'User Settings' },
  { id: 'app', label: 'App Settings' },
  { id: 'devices', label: 'Device Settings' },
  { id: 'fleet', label: 'Fleet Settings', roles: ['fleet'] },
  { id: 'users', label: 'User Admin', roles: ['admin'] },
  { id: 'system', label: 'System Settings', roles: ['admin'] },
];

function CapState({ state }: { state: Exclude<CapabilityState, 'available'> }) {
  return state === 'forbidden' ? <Forbidden /> : <Unavailable />;
}

/**
 * Device Settings: the account's own devices in one list (formerly the Nodes tab). The Reader API's
 * assigned devices are the entries; the Device Management API's detail joins them inside ManagedDevices.
 */
/**
 * The device connected to this browser over USB or Bluetooth, matched to a listed device through the
 * account's identities (devices/connected.ts). Undefined while no device is connected or the identities
 * are not loaded: then nothing is marked and nothing is claimed.
 */
function useConnected(): ConnectedDevices | undefined {
  const { handles } = useDevices();
  const { identities, loadIdentities } = useMessaging();
  const links = connectedLinks(handles);
  const up = links.length > 0;
  useEffect(() => {
    if (up && identities.status === 'idle') loadIdentities();
  }, [up, identities.status, loadIdentities]);
  return up && identities.status === 'ready' ? connectedDevices(links, identities.items) : undefined;
}

function DevicesBody({ state }: { state: CapabilityState }) {
  const { devices, loadDevices } = useAuth();
  const online = useOnline();
  const connected = useConnected();
  useEffect(() => {
    if (state === 'available') void loadDevices();
  }, [state, loadDevices]);
  if (state !== 'available') {
    return (
      <>
        <CapState state={state} />
        <ManagedDevices connected={connected} />
      </>
    );
  }
  if (devices.status === 'error') {
    return (
      <>
        {online ? <ErrorState title="Could not load your devices" body={devices.message} /> : <Offline />}
        <ManagedDevices connected={connected} />
      </>
    );
  }
  if (devices.status !== 'ready') return online ? <Loading label="Loading your devices" /> : <Offline />;
  return <ManagedDevices assigned={devices.items} connected={connected} />;
}

function UserSettings() {
  const { session, signOut, signOutError } = useAuth();
  if (!session) return null;
  const caps = Object.entries(session.capabilities);
  return (
    <div className="settings">
      <h2>User Settings</h2>
      <p>
        Signed in as <strong>{session.user.display_name}</strong>
      </p>
      {signOutError && (
        <p className="notice" role="alert">
          {signOutError}
        </p>
      )}
      <button type="button" className="btn" onClick={() => void signOut()}>
        Sign out
      </button>
      <h3>Capabilities of this session</h3>
      <ul className="cap-list">
        {caps.map(([name, state]) => (
          <li key={name}>
            <span>{name}</span> <span className={`cap cap-${state}`}>{state}</span>
          </li>
        ))}
      </ul>
      <p className="state-body build-stamp">Build: {BUILD_COMMIT ? BUILD_COMMIT.slice(0, 12) : 'local'}</p>
    </div>
  );
}

function AppSettings() {
  return (
    <div className="settings">
      <h2>App Settings</h2>
      <OfflineSettings />
      <PushSettings />
      <p>
        <Link to="/probe/ble">Bluetooth diagnostics</Link>
      </p>
      <p>
        <Link to="/probe/usb">USB diagnostics</Link>
      </p>
    </div>
  );
}

function DeviceSettings() {
  const { session } = useAuth();
  if (!session) return null;
  return (
    <section aria-labelledby="h-your-devices">
      <h2 id="h-your-devices">Your devices</h2>
      {/* Offers made to this account; shown only with the `assignment_offers` capability and an open offer. */}
      <AssignmentOffers />
      {/* Gated by the session's `devices` capability, which outlived the Nodes tab. */}
      <DevicesBody state={session.capabilities.devices ?? 'unavailable'} />
    </section>
  );
}

function FleetSettings() {
  return (
    <div className="settings">
      <h2>Fleet Settings</h2>
      <p>Fleet devices and their details are in the Fleet workspace.</p>
      <p>
        <Link to="/fleet">Open Fleet</Link>
      </p>
    </div>
  );
}

function NotOffered({ title }: { title: string }) {
  return (
    <div className="settings">
      <h2>{title}</h2>
      <Empty title="Not available yet" body="This Backend does not offer it." />
    </div>
  );
}

function SectionBody({ id }: { id: Section['id'] }) {
  switch (id) {
    case 'user':
      return <UserSettings />;
    case 'app':
      return <AppSettings />;
    case 'devices':
      return <DeviceSettings />;
    case 'fleet':
      return <FleetSettings />;
    case 'users':
      return <NotOffered title="User Admin" />;
    case 'system':
      return <NotOffered title="System Settings" />;
  }
}

function SettingsLayout({ current }: { current: Section['id'] | null }) {
  const { session } = useAuth();
  const sections = SECTIONS.filter((s) => !s.roles || hasRole(session?.capabilities, s.roles));
  const shown = current ?? 'user';
  return (
    <section className={`split settings-page${current ? ' has-detail' : ''}`} aria-labelledby="h-settings">
      <div className="pane pane-list">
        <h1 id="h-settings">Settings</h1>
        <nav aria-label="Settings" className="settings-menu">
          {sections.map((s) => (
            <Link
              key={s.id}
              to={`/settings/${s.id}`}
              className="settings-menu-item"
              aria-current={shown === s.id ? 'page' : undefined}
            >
              {s.label}
            </Link>
          ))}
        </nav>
      </div>
      <section className="pane pane-detail" aria-label="Settings detail">
        {current && (
          <Link to="/settings" className="back-link">
            Back to settings
          </Link>
        )}
        <SectionBody id={shown} />
      </section>
    </section>
  );
}

export function SettingsRoutes() {
  const { session } = useAuth();
  const { pathname } = useLocation();
  const rest = pathname.replace(/^\/settings\/?/, '').replace(/\/$/, '');
  if (rest === '') return <SettingsLayout current={null} />;
  const section = SECTIONS.find((s) => s.id === rest);
  if (!section || (section.roles && !hasRole(session?.capabilities, section.roles))) return <Navigate to="/settings" replace />;
  return <SettingsLayout current={section.id} />;
}
