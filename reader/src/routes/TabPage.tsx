import { useAuth } from '../auth/AuthContext';
import type { CapabilityState } from '../api/types';
import type { TabDef } from '../tabs';
import { MapView } from '../map/MapView';
import { Empty, Forbidden, Offline, Unavailable, useOnline } from '../components/States';

function CapState({ state }: { state: Exclude<CapabilityState, 'available'> }) {
  return state === 'forbidden' ? <Forbidden /> : <Unavailable />;
}

export function TabPage({ tab }: { tab: TabDef }) {
  const { session } = useAuth();
  const state: CapabilityState | null =
    tab.capability && session ? session.capabilities[tab.capability] ?? 'unavailable' : null;

  const online = useOnline();
  let body;
  if (state && state !== 'available') body = <CapState state={state} />;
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
