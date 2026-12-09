import { useCallback, useMemo, useState } from 'react';
import { Link, Outlet, Route, Routes, useLocation, useOutletContext, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { adminApiFor, type AdminApiClient } from '../api/adminApi';
import { deviceManagementFor, type DeviceManagementClient, type DmDevice } from '../api/deviceManagement';
import { ROLE_TEXT } from '../devices/ManagedDevices';
import { DeviceReads } from '../fleet/DeviceReads';
import { AddDevice } from '../fleet/AddDevice';
import { EnrolDriverProvider } from '../fleet/EnrolDriverProvider';
import { FleetActions } from '../fleet/FleetActions';
import { InfraGroup, InfraNodePage, InfraOverview, InfraRefused } from '../fleet/Infra';
import { useInfra, type Infra } from '../fleet/useInfra';
import type { DeviceOffers } from '../fleet/reads';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';
import { visibleTabs } from '../tabs';
import {
  cellText,
  COLUMNS,
  detailGap,
  displayName,
  factText,
  FILTERS,
  fleetIds,
  formatBackendTime,
  INVENTORY_PAGE_CAP,
  INVENTORY_PAGE_LIMIT,
  inventoryRow,
  NOT_REPORTED,
  queryRows,
  sortRows,
  viewOf,
  type ColumnId,
  type FilterId,
  type FleetRow,
  type SortDir,
} from '../fleet/inventory';
import { useFleetInventory, type FleetLoad, type Inventory } from '../fleet/useFleetInventory';

/*
 * The Fleet workspace, read-only: the devices of the fleets the caller owns, from the Device
 * Management API. The sidebar lists them beside the detail pane (the shared split-pane pattern, as
 * in Chats): with no device selected the detail pane is the overview table, and a device opens its
 * page there. On a phone the list is the overview and a device is a drill-down with Back.
 */

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

interface FleetCtx {
  dm: DeviceManagementClient;
  /** A device read again after a change on its page: its row everywhere takes the new view. */
  landDevice: (view: DmDevice) => void;
  inventory: Inventory;
  rows: FleetRow[];
  shown: FleetRow[];
  /** The one fleet the overview is of (chosen, or the only one), else null. */
  scopeFleet: string | null;
  /** Read the whole inventory again (a device was added). */
  reload: () => void;
  /** The Infrastructure group, apart from the devices: its client, its reads, and whether the session shows it. */
  admin: AdminApiClient;
  infra: Infra;
  adminOn: boolean;
}

type Ready = Extract<Inventory, { status: 'ready' }>;

/** A fleet in the selector: its id and what it is called there. */
interface FleetOption {
  id: string;
  label: string;
}

const devicesText = (n: number) => `${n} ${n === 1 ? 'device' : 'devices'}`;

/** The fleets to choose from: by name and device count when the list of fleets gave them, else by id. */
function fleetOptions(ready: Ready): FleetOption[] {
  if (ready.source === 'inventory') return ready.fleets.map(({ fleet }) => ({ id: fleet.fleet_id, label: `${fleet.name} (${devicesText(fleet.device_count)})` }));
  return fleetIds(ready.caps).map((id) => ({ id, label: id }));
}

/** Every row of the inventory, whichever read it came from. */
function rowsOf(ready: Ready): FleetRow[] {
  if (ready.source === 'inventory') {
    return ready.fleets.flatMap((load) => load.items.map((item) => inventoryRow(item, load.fleet, load.stale)));
  }
  return Object.entries(ready.details).map(([id, detail]) => ({ caps: ready.caps.devices.find((d) => d.device_id === id)!, detail }));
}

function NotServed() {
  return <Unavailable title="Not served" body="This Backend does not serve device management, so it has no fleet to show." />;
}

/** The inventory's own state, where it is not a list. Null when there is a list to show. */
function InventoryState({ inventory, reload }: { inventory: Inventory; reload: () => void }) {
  switch (inventory.status) {
    case 'loading':
      return <Loading label="Loading your fleet" />;
    case 'offline':
      return <Offline />;
    case 'not_served':
      return <NotServed />;
    case 'refused':
      return <Forbidden title="Refused" body={`The Backend refused to list your fleet: ${inventory.message}`} />;
    case 'error':
      return (
        <ErrorState title="Could not load your fleet" body={inventory.message} requestId={inventory.requestId}>
          <button type="button" className="btn btn-small btn-secondary" onClick={reload}>
            Try again
          </button>
        </ErrorState>
      );
    default:
      return null;
  }
}

/** An admin who owns no fleet, or an owner whose fleets are empty: said plainly, never as a failure. */
function NoDevices({ inventory }: { inventory: Ready }) {
  const { session } = useAuth();
  const ownsNone = inventory.source === 'inventory' ? inventory.fleets.length === 0 : inventory.caps.caller.owned_fleets.length === 0;
  const isAdmin = inventory.source === 'inventory' ? session?.capabilities?.admin === 'available' : inventory.caps.caller.is_admin;
  if (ownsNone) {
    return (
      <Empty
        title="You own no fleet"
        body={
          isAdmin
            ? 'As an Instance Admin you have no right over fleet devices. The Deployment\'s infrastructure is in the Infrastructure group.'
            : 'Devices appear here once you own a fleet.'
        }
      />
    );
  }
  return <Empty title="No devices in your fleets" body="Devices enrolled into a fleet you own appear here." />;
}

/** What a fleet's inventory read says beside its rows: still reading, refused, failed, or stopped at the page cap. */
function fleetNotice({ fleet, state, items, stale }: FleetLoad): string | null {
  switch (state.kind) {
    case 'loading':
      return `Reading ${fleet.name}…`;
    case 'capped':
      return `${fleet.name}: only the first ${devicesText(items.length)} are shown. The Backend offered more than ${INVENTORY_PAGE_CAP} pages of up to ${INVENTORY_PAGE_LIMIT}, and the Reader stopped there.`;
    case 'refused':
      return `${fleet.name}: the Backend refused to list its devices (${state.reason === 'forbidden' ? 'refused' : 'not found'}): ${state.message}`;
    case 'error':
      if (stale !== null) return `${fleet.name}: reading it again failed (${state.message}). Its devices are from the read before.`;
      return `${fleet.name}: could not read ${items.length ? 'all of ' : ''}its devices: ${state.message}${state.requestId ? ` (request ID ${state.requestId})` : ''}`;
    default:
      return null;
  }
}

function FleetNotices({ fleets }: { fleets: FleetLoad[] }) {
  const notices = fleets.flatMap((load) => {
    const text = fleetNotice(load);
    return text === null ? [] : [{ id: load.fleet.fleet_id, text, kind: load.state.kind }];
  });
  if (notices.length === 0) return null;
  return (
    <ul className="fleet-notices" aria-label="Fleet reads">
      {notices.map((n) => (
        <li key={n.id} className={n.kind === 'loading' ? 'state-body' : 'notice'}>
          {n.text}
        </li>
      ))}
    </ul>
  );
}

/**
 * On a phone the list stands in for the overview, so Add Device and Fleet actions, which render in
 * the overview, are reached from here as a drill-down with Back. Beside the list (900 px and wider)
 * the overview is already shown and the entry is hidden. Offered once one fleet is the scope.
 */
function OverviewEntry({ scopeFleet }: { scopeFleet: string | null }) {
  if (scopeFleet === null) return null;
  return (
    <p className="fleet-entry">
      <Link to="/fleet/overview" className="btn btn-small btn-secondary">
        Add device and fleet actions
      </Link>
    </p>
  );
}

/** The overview opened from the list on a phone: the same overview, under a Back link. */
function FleetOverviewDrill() {
  return (
    <>
      <p className="secondary-link back-link">
        <Link to="/fleet">Back to fleet</Link>
      </p>
      <FleetOverview />
    </>
  );
}

function FleetSidebar({
  inventory,
  reload,
  rows,
  shown,
  fleets,
  fleet,
  setFleet,
  search,
  setSearch,
  filter,
  setFilter,
  scopeFleet,
}: {
  inventory: Inventory;
  reload: () => void;
  rows: FleetRow[];
  shown: FleetRow[];
  fleets: FleetOption[];
  fleet: string | null;
  setFleet: (f: string | null) => void;
  search: string;
  setSearch: (s: string) => void;
  filter: FilterId;
  setFilter: (f: FilterId) => void;
  scopeFleet: string | null;
}) {
  const online = useOnline();
  const { pathname } = useLocation();
  const open = /^\/fleet\/d\/([^/]+)\/?$/.exec(pathname);
  const deviceId = open ? safeDecode(open[1]!) : null;
  const state = <InventoryState inventory={inventory} reload={reload} />;
  if (inventory.status !== 'ready') return state;
  const entry = <OverviewEntry scopeFleet={scopeFleet} />;
  const notices = inventory.source === 'inventory' ? <FleetNotices fleets={inventory.fleets} /> : null;
  if (rows.length === 0) {
    // Nothing to list: say why. A fleet that is still read, refused or failed says so, never "no devices".
    const pending = inventory.source === 'inventory' && inventory.fleets.some((l) => l.state.kind !== 'ready');
    return (
      <>
        {notices}
        {entry}
        {!pending && <NoDevices inventory={inventory} />}
        {pending && (
          <button type="button" className="btn btn-small btn-secondary" onClick={reload} disabled={!online}>
            Read again
          </button>
        )}
      </>
    );
  }
  const byName = sortRows(shown, 'name', 'ascending');
  const chosenEmpty = fleet !== null && !rows.some((r) => r.caps.fleet_id === fleet);
  return (
    <>
      {!online && <p className="notice">You are offline. What is shown is from the last read.</p>}
      {notices}
      <div className="fleet-controls">
        {fleets.length > 1 && (
          <label className="fleet-field">
            Fleet
            <select value={fleet ?? ''} onChange={(e) => setFleet(e.target.value === '' ? null : e.target.value)}>
              <option value="">All fleets</option>
              {fleets.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="fleet-field">
          Search
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Device, hardware or firmware" />
        </label>
      </div>
      {entry}
      <div className="chip-row" role="group" aria-label="Filter devices">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" className="chip" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
            {f.label}
          </button>
        ))}
      </div>
      <section className="list-region" aria-label="Devices">
        {byName.length === 0 ? (
          chosenEmpty ? (
            <Empty title="No devices in this fleet" body="This fleet has no device the Reader could read." />
          ) : (
            <Empty title="No matching devices" body="No device of the chosen fleet matches the search and filter." />
          )
        ) : (
          <ul className="conv-list">
            {byName.map((row) => (
              <li key={row.caps.device_id}>
                <Link
                  to={`/fleet/d/${encodeURIComponent(row.caps.device_id)}`}
                  className="conv"
                  aria-current={row.caps.device_id === deviceId ? 'page' : undefined}
                >
                  <span className="conv-title">{displayName(row)}</span>
                  {displayName(row) !== row.caps.device_id && <span className="conv-meta">{row.caps.device_id}</span>}
                  <span className="conv-meta">
                    {[cellText(row, 'role'), cellText(row, 'online'), `firmware ${cellText(row, 'firmware')}`, `update ${cellText(row, 'update')}`]
                      .join(' · ')}
                  </span>
                  {cellText(row, 'recovery') === 'Yes' && <span className="conv-meta fleet-flag">Needs recovery</span>}
                  {(row.detail.kind === 'refused' || row.detail.kind === 'error' || row.detail.kind === 'stale') && (
                    <span className="conv-meta fleet-flag">
                      {row.detail.kind === 'stale' ? 'Read again failed: ' : 'Could not read the device: '}
                      {row.detail.message}
                    </span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
      <button type="button" className="btn btn-small btn-secondary" onClick={reload} disabled={!online}>
        Read again
      </button>
    </>
  );
}

function FleetOverview() {
  const { dm, inventory, rows, shown, scopeFleet, landDevice, reload } = useOutletContext<FleetCtx>();
  const online = useOnline();
  const [sort, setSort] = useState<{ col: ColumnId; dir: SortDir }>({ col: 'name', dir: 'ascending' });
  const sorted = useMemo(() => sortRows(shown, sort.col, sort.dir), [shown, sort]);
  if (inventory.status === 'ready' && rows.length === 0 && scopeFleet !== null) {
    // An empty fleet is where a first device is added.
    return (
      <div className="fleet-overview">
        <AddDevice key={scopeFleet} dm={dm} fleetId={scopeFleet} capsSource={inventory.source === 'capabilities' ? inventory.caps : null} online={online} onAdded={reload} />
      </div>
    );
  }
  if (inventory.status !== 'ready' || rows.length === 0) return <p className="state-body">Nothing selected.</p>;
  const toggle = (col: ColumnId) =>
    setSort((s) => ({ col, dir: s.col === col && s.dir === 'ascending' ? 'descending' : 'ascending' }));
  return (
    <div className="fleet-overview">
      <h2 className="conv-heading">Overview</h2>
      <p className="state-body">
        The state is the Backend&apos;s last knowledge of each device, not its current connectivity. Last heard is when the Backend
        last observed the device, not proof that it is reachable now. Times are the Backend&apos;s clock, and each reported value
        shows when it was reported. A value the Backend does not report says {`"${NOT_REPORTED}"`}; nothing is estimated.
      </p>
      <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Fleet overview table">
        <table className="fleet-table">
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th key={c.id} scope="col" aria-sort={sort.col === c.id ? sort.dir : 'none'} className={c.id === 'name' ? 'pinned' : undefined}>
                  <button type="button" className="fleet-sort" onClick={() => toggle(c.id)}>
                    {c.label}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((row) => (
              <tr key={row.caps.device_id}>
                <th scope="row" className="pinned">
                  <Link to={`/fleet/d/${encodeURIComponent(row.caps.device_id)}`}>{displayName(row)}</Link>
                  {displayName(row) !== row.caps.device_id && <span className="fleet-device-id">{row.caps.device_id}</span>}
                </th>
                {COLUMNS.filter((c) => c.id !== 'name').map((c) => {
                  const text = cellText(row, c.id);
                  return (
                    <td key={c.id} className={text === NOT_REPORTED ? 'not-reported' : undefined}>
                      {text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sorted.length === 0 && <Empty title="No matching devices" body="No device of the chosen fleet matches the search and filter." />}
      {scopeFleet !== null && (
        <AddDevice key={`add-${scopeFleet}`} dm={dm} fleetId={scopeFleet} capsSource={inventory.source === 'capabilities' ? inventory.caps : null} online={online} onAdded={reload} />
      )}
      {scopeFleet === null ? (
        <section className="fleet-section" aria-labelledby="fleet-actions-h">
          <h3 id="fleet-actions-h">Fleet actions</h3>
          <p className="state-body">Choose one fleet above to act on its devices together.</p>
        </section>
      ) : (
        <FleetActions
          key={scopeFleet}
          dm={dm}
          rows={rows.filter((r) => r.caps.fleet_id === scopeFleet)}
          capsSource={inventory.source === 'capabilities' ? inventory.caps : null}
          online={online}
          landDevice={landDevice}
        />
      )}
    </div>
  );
}

/** A collapsed section of the device page that this version does not fill: it says why. */
function Later({ title, children }: { title: string; children: string }) {
  return (
    <details className="fleet-later">
      <summary>{title}</summary>
      <p className="state-body">{children}</p>
    </details>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <li>
      <span>{label}</span> <span>{value}</span>
    </li>
  );
}

/**
 * What the device last reported, each with its time, or "not reported". From an older Backend's
 * device read, which carries none of it, every fact is "not reported".
 */
function ReportedFacts({ row }: { row: FleetRow }) {
  const { facts } = row;
  const name = facts?.name ? `${facts.name.value} (reported ${formatBackendTime(facts.name.reported_at)})` : NOT_REPORTED;
  const heard = factText(facts, 'heard');
  return (
    <>
      {row.detail.kind === 'stale' && facts && <p className="state-body">These reported values are from the read before.</p>}
      <ul className="cap-list" aria-label="Reported by the device">
        <Field label="Reported name" value={name} />
        <Field label="Last heard by the Backend" value={heard === NOT_REPORTED ? heard : `${heard}; not proof that it is reachable now`} />
        <Field label="Battery" value={factText(facts, 'battery')} />
        <Field label="Uptime" value={factText(facts, 'uptime')} />
        <Field label="Packets (24 h / 7 d / total)" value={factText(facts, 'packets')} />
      </ul>
    </>
  );
}

/**
 * What the capabilities the inventory was read with say of this device, or null when it was read
 * from the fleet inventory, which carries no per-device operations: the device page then reads them.
 */
function offersOf(inventory: Ready, row: FleetRow): DeviceOffers | null {
  if (inventory.source !== 'capabilities') return null;
  return { status: 'ready', device: row.caps, features: inventory.caps.features, callerId: inventory.caps.caller.user_id };
}

function FleetDevicePage() {
  const { deviceId = '' } = useParams();
  const { dm, inventory, rows, landDevice } = useOutletContext<FleetCtx>();
  const online = useOnline();
  // After a change is applied, and when its job ends, the device is read again for the whole page.
  const readAgain = useCallback(() => {
    if (!deviceId) return;
    dm.getDevice(deviceId).then(landDevice, () => {});
  }, [dm, deviceId, landDevice]);
  const back = (
    <p className="secondary-link back-link">
      <Link to="/fleet">Back to fleet</Link>
    </p>
  );
  if (inventory.status !== 'ready') {
    return (
      <div className="fleet-device">
        {back}
        {inventory.status === 'loading' ? <Loading label="Loading the device" /> : <p className="state-body">The fleet could not be read.</p>}
      </div>
    );
  }
  const row = rows.find((r) => r.caps.device_id === deviceId);
  if (!row) {
    return (
      <div className="fleet-device">
        {back}
        <Unavailable title="Device not in your fleets" body="This device is not in a fleet you own, or is not visible to your account." />
      </div>
    );
  }
  const { caps, detail } = row;
  const view = viewOf(detail);
  const reported = new Set(view?.reported ?? []);
  const asReported = (field: 'hardware' | 'firmware_version', value: string) =>
    reported.has(field) ? `${value} (as the device reported it)` : value;
  return (
    <div className="fleet-device">
      {back}
      <h2 className="conv-heading">{caps.device_id}</h2>
      <p className="state-body">
        {ROLE_TEXT[caps.role]} in fleet {cellText(row, 'fleet')}
      </p>
      {cellText(row, 'recovery') === 'Yes' && (
        <p className="notice" role="alert">
          This device needs a recovery (a UF2 copy) before it can be updated.
        </p>
      )}
      {detail.kind === 'stale' && (
        <p className="notice" role="alert">
          Reading the device again failed ({detail.message}). The values below are from the read before.
        </p>
      )}
      {detail.kind === 'refused' && (
        <Forbidden title={detail.reason === 'forbidden' ? 'Refused' : 'Not found'} body={`The Backend refused the device read: ${detail.message}`} />
      )}
      {detail.kind === 'error' && <ErrorState title="Could not read the device" body={detail.message} requestId={detail.requestId} />}
      {detail.kind === 'loading' && <Loading label="Loading the device" />}
      {detail.kind === 'unsupported' && (
        <Unavailable title="Device read unsupported" body={detail.reason ?? 'This device does not support a device read.'} />
      )}
      {detail.kind === 'not_offered' && <Unavailable title="Device read not offered" body="A device read is not offered to you for this device." />}
      {view && (
        <ul className="cap-list" aria-label="Device">
          <Field label="Hardware" value={asReported('hardware', view.hardware)} />
          <Field label="Firmware" value={view.firmware_version === null ? 'Not reported' : asReported('firmware_version', view.firmware_version)} />
          <Field
            label="Last known state"
            value={`${view.online ? 'Online' : 'Offline'} when the Backend last knew it${row.facts ? '' : '; the time is not reported'}`}
          />
          <Field label="Assigned to" value={view.assigned_user_id ?? 'Nobody'} />
          <Field
            label="Update"
            value={view.update ? `In progress: ${view.update.phase} (release ${view.update.release_id}, job ${view.update.job_id})` : 'None open'}
          />
          <Field label="Identity on the device" value={view.identity_sync} />
          <Field label="Device revision" value={String(view.device_rev)} />
        </ul>
      )}
      {!view && <p className="state-body">Device fields: {detailGap(detail)}.</p>}
      <ReportedFacts row={row} />
      <DeviceReads key={caps.device_id} dm={dm} deviceId={caps.device_id} offers={offersOf(inventory, row)} view={view} online={online} onChanged={readAgain} />
      <Later title="Console">Not offered by this Backend: device management has no console operation.</Later>
      <Later title="Advanced">Not offered by this Backend: device management has no configuration read or write.</Later>
    </div>
  );
}

function FleetLayout() {
  const { api } = useAuth();
  const online = useOnline();
  const dm = useMemo(() => deviceManagementFor(api), [api]);
  const { inventory, reload, landDevice } = useFleetInventory(dm, online);
  const [fleet, setFleet] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterId>('all');
  const { pathname } = useLocation();
  const hasDetail = /^\/fleet\/(d\/[^/]+|overview)\/?$/.test(pathname) || /^\/fleet\/infra(\/[^/]+)?\/?$/.test(pathname);
  const { session } = useAuth();
  const adminOn = session?.capabilities?.admin === 'available';
  const admin = useMemo(() => adminApiFor(api), [api]);
  const onInfra = /^\/fleet\/infra(\/|$)/.test(pathname);
  const infra = useInfra(admin, adminOn, online, onInfra);
  const openNode = /^\/fleet\/infra\/([^/]+)\/?$/.exec(pathname);
  const currentNode = onInfra ? (openNode ? safeDecode(openNode[1]!) : '') : null;

  const ready = inventory.status === 'ready' ? inventory : null;
  const fleets = useMemo(() => (ready ? fleetOptions(ready) : []), [ready]);
  const rows = useMemo<FleetRow[]>(() => (ready ? rowsOf(ready) : []), [ready]);
  // A fleet chosen before a reload that no longer lists it shows every fleet.
  const chosen = fleet !== null && fleets.length > 1 && fleets.some((f) => f.id === fleet) ? fleet : null;
  const shown = useMemo(() => queryRows(rows, { fleet: chosen, search, filter }), [rows, chosen, search, filter]);
  const scopeFleet = chosen ?? (fleets.length === 1 ? fleets[0]!.id : null);
  const ctx: FleetCtx = { dm, landDevice, inventory, rows, shown, scopeFleet, reload, admin, infra, adminOn };

  return (
    <section className={hasDetail ? 'split fleet has-detail' : 'split fleet'} aria-labelledby="h-fleet">
      <div className="pane pane-list" data-testid="fleet-list-pane">
        <h1 id="h-fleet">Fleet</h1>
        <FleetSidebar
          inventory={inventory}
          reload={reload}
          rows={rows}
          shown={shown}
          fleets={fleets}
          fleet={chosen}
          setFleet={setFleet}
          search={search}
          setSearch={setSearch}
          filter={filter}
          setFilter={setFilter}
          scopeFleet={scopeFleet}
        />
        {adminOn && <InfraGroup infra={infra} online={online} current={currentNode} />}
      </div>
      <section className="pane pane-detail" aria-label="Fleet detail">
        <Outlet context={ctx} />
      </section>
    </section>
  );
}

/** The overview of the Infrastructure group; refused, with no request made, for a session that is not an admin. */
function InfraOverviewRoute() {
  const { adminOn, infra } = useOutletContext<FleetCtx>();
  const online = useOnline();
  return adminOn ? <InfraOverview infra={infra} online={online} /> : <InfraRefused />;
}

function InfraNodeRoute() {
  const { nodeId = '' } = useParams();
  const { adminOn, admin, infra } = useOutletContext<FleetCtx>();
  const online = useOnline();
  return adminOn ? <InfraNodePage key={nodeId} nodeId={nodeId} admin={admin} infra={infra} online={online} /> : <InfraRefused />;
}

/** A direct link to Fleet from a session that does not show it: refused, never an empty workspace. */
function FleetRefused() {
  return (
    <section className="pane" aria-labelledby="h-fleet">
      <h1 id="h-fleet">Fleet</h1>
      <Forbidden
        title="Fleet is not available to your account"
        body="The Fleet workspace is for Fleet Owners and Instance Admins, and your session names neither role."
      >
        <p className="secondary-link">
          <Link to="/chats">Go to Chats</Link>
        </p>
      </Forbidden>
    </section>
  );
}

/** Routed only when the session shows the Fleet tab; the Backend still authorizes every read. */
export function FleetRoutes() {
  const { session } = useAuth();
  if (!visibleTabs(session?.capabilities).some((t) => t.id === 'fleet')) return <FleetRefused />;
  return (
    <EnrolDriverProvider>
      <Routes>
        <Route element={<FleetLayout />}>
          <Route index element={<FleetOverview />} />
          <Route path="overview" element={<FleetOverviewDrill />} />
          <Route path="d/:deviceId" element={<FleetDevicePage />} />
          <Route path="infra" element={<InfraOverviewRoute />} />
          <Route path="infra/:nodeId" element={<InfraNodeRoute />} />
          <Route path="*" element={<p className="state-body">Nothing selected.</p>} />
        </Route>
      </Routes>
    </EnrolDriverProvider>
  );
}
