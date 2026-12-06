import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import type { CapabilityState } from '../api/types';
import { BUILD_COMMIT } from '../buildInfo';
import type { TabDef } from '../tabs';
import { OfflineSettings } from '../offline/OfflineSettings';
import { PushSettings } from '../push/PushSettings';
import { MapView } from '../map/MapView';
import { ManagedDevices } from '../devices/ManagedDevices';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';

function CapState({ state }: { state: Exclude<CapabilityState, 'available'> }) {
  return state === 'forbidden' ? <Forbidden /> : <Unavailable />;
}

/**
 * Device Settings: the account's own devices in one list (formerly the Nodes tab). The Reader API's
 * assigned devices are the entries; the Device Management API's detail joins them inside ManagedDevices.
 */
function DevicesBody({ state }: { state: CapabilityState }) {
  const { devices, loadDevices } = useAuth();
  const online = useOnline();
  useEffect(() => {
    if (state === 'available') void loadDevices();
  }, [state, loadDevices]);
  if (state !== 'available') {
    return (
      <>
        <CapState state={state} />
        <ManagedDevices />
      </>
    );
  }
  if (devices.status === 'error') {
    return (
      <>
        {online ? <ErrorState title="Could not load your devices" body={devices.message} /> : <Offline />}
        <ManagedDevices />
      </>
    );
  }
  if (devices.status !== 'ready') return online ? <Loading label="Loading your devices" /> : <Offline />;
  return <ManagedDevices assigned={devices.items} />;
}

function SettingsBody() {
  const { session, signOut, signOutError } = useAuth();
  if (!session) return null;
  const caps = Object.entries(session.capabilities);
  return (
    <div className="settings">
      <p>
        Signed in as <strong>{session.user.display_name}</strong>
      </p>
      <h2>Capabilities</h2>
      <ul className="cap-list">
        {caps.map(([name, state]) => (
          <li key={name}>
            <span>{name}</span> <span className={`cap cap-${state}`}>{state}</span>
          </li>
        ))}
      </ul>
      <section aria-labelledby="h-your-devices">
        <h2 id="h-your-devices">Your devices</h2>
        {/* Gated by the session's `devices` capability, which outlived the Nodes tab. */}
        <DevicesBody state={session.capabilities.devices ?? 'unavailable'} />
      </section>
      {signOutError && (
        <p className="notice" role="alert">
          {signOutError}
        </p>
      )}
      <OfflineSettings />
      <PushSettings />
      <button type="button" className="btn" onClick={() => void signOut()}>
        Sign out
      </button>
      <p>
        <Link to="/probe/ble">Bluetooth diagnostics</Link>
      </p>
      <p>
        <Link to="/probe/usb">USB diagnostics</Link>
      </p>
      <p className="state-body build-stamp">
        Build: {BUILD_COMMIT ? BUILD_COMMIT.slice(0, 12) : 'local'}
      </p>
    </div>
  );
}

/** Nothing of the Fleet workspace is built yet: it says so, and points an owner to what the Reader has. */
function FleetBody({ owner }: { owner: boolean }) {
  return (
    <Empty
      title="The Fleet workspace is not built yet"
      body={
        owner
          ? 'The devices of the fleets you own are listed in Settings, under Your devices.'
          : 'The Deployment view for an Instance Admin is not in this Reader yet.'
      }
    />
  );
}

export function TabPage({ tab }: { tab: TabDef }) {
  const { session } = useAuth();
  const state: CapabilityState | null =
    tab.capability && session ? session.capabilities[tab.capability] ?? 'unavailable' : null;

  const online = useOnline();
  let body;
  if (tab.id === 'settings') body = <SettingsBody />;
  else if (tab.id === 'fleet') body = <FleetBody owner={session?.capabilities.fleet === 'available'} />;
  else if (state && state !== 'available') body = <CapState state={state} />;
  else if (state === 'available' && !online) body = <Offline />;
  else if (state === 'available') {
    body = (
      <Empty
        title={`${tab.label} is not built yet`}
        body="The Backend offers this, but the Reader does not show it yet."
      />
    );
  } else body = <Empty title={tab.emptyTitle} body={tab.emptyBody} />;

  // The Map is one column: the pins and the list must both show on a phone, where the detail pane is hidden.
  if (tab.id === 'map' && state === 'available' && online) {
    return (
      <section className="pane map-page" aria-labelledby="h-map">
        <h1 id="h-map">{tab.listTitle}</h1>
        <MapView />
      </section>
    );
  }

  return (
    <section className="split" aria-labelledby={`h-${tab.id}`}>
      <div className="pane pane-list">
        <h1 id={`h-${tab.id}`}>{tab.listTitle}</h1>
        {body}
      </div>
      <section className="pane pane-detail" aria-label={`${tab.label} detail`}>
        <p className="state-body">Nothing selected.</p>
      </section>
    </section>
  );
}
