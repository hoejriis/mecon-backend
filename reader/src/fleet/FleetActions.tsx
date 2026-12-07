import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AmbiguousSendError } from '../api/client';
import {
  DmNotServedError,
  newIdempotencyKey,
  type DeviceManagementClient,
  type DmCapabilities,
  type DmDevice,
  type DmJob,
  type DmPreview,
  type DmRelease,
} from '../api/deviceManagement';
import { useAuth } from '../auth/AuthContext';
import { Unavailable } from '../components/States';
import {
  applicable,
  BULK_CONCURRENCY,
  factsOf,
  ineligibleReason,
  previewIsNotUpgrade,
  REASON_TEXT,
  rowBusy,
  rowWord,
  upgradeTarget,
  type BulkAction,
  type BulkRow,
  type DeviceCaps,
  type Reason,
} from './bulk';
import { changeFailure, phaseOf, previewIsStale, updateOutcome, type ChangeFailure } from './changes';
import { useJobPoller } from './DeviceReads';
import { displayName, GET_DEVICE_CONCURRENCY, mapBounded, viewOf, type FleetRow } from './inventory';
import { at, canCancel, isTerminal, shownResult, stateText } from './reads';
import { errorText } from '../devices/ManagedDevices';

/*
 * Fleet-wide actions on the fleet overview: Upgrade All and Health Ping. The contract has no bulk
 * operation, so each is one operation per device, a few at a time, and each device's outcome is its
 * own row: a partial failure never hides the others. Upgrade All previews every eligible device
 * (nothing is written), shows one combined confirmation, and applies each successful preview once
 * under its own Idempotency-Key. A preview that went stale is shown as stale and never applied.
 * Health Ping has no preview: its confirmation says it starts one read per device.
 */

type Rows = Record<string, BulkRow>;
interface Store {
  upgrade: Rows;
  ping: Rows;
}

const NAME: Record<BulkAction, string> = { upgrade: 'Upgrade All', ping: 'Health Ping' };

function failureText(f: ChangeFailure, what: string): string {
  switch (f.kind) {
    case 'refused':
      return `Refused (${f.code}): ${f.message}${f.requestId ? ` (request ID ${f.requestId})` : ''}. Nothing was changed.`;
    case 'stale':
      return `Stale (${f.code}): ${f.message}${f.requestId ? ` (request ID ${f.requestId})` : ''}. Nothing was applied.`;
    case 'not_served':
      return `Not served: this Backend does not serve ${what}.`;
    case 'ambiguous':
      return `It is not known whether the Backend answered ${what}.`;
    case 'failed':
      return `Could not do ${what}: ${f.message}${f.requestId ? ` (request ID ${f.requestId})` : ''}.`;
  }
}

/** One device's caps: the capabilities the inventory was read with, or one read per device (an inventory read carries none). */
function useDeviceCaps(dm: DeviceManagementClient, ids: string[], source: DmCapabilities | null, online: boolean, enabled: boolean) {
  const [fetched, setFetched] = useState<Record<string, DeviceCaps>>({});
  const [callerId, setCallerId] = useState<string | null>(null);
  const asked = useRef(new Set<string>());
  const key = ids.join('\n');
  useEffect(() => {
    if (source || !online || !enabled) return;
    let live = true;
    const todo = key === '' ? [] : key.split('\n').filter((id) => !asked.current.has(id));
    for (const id of todo) asked.current.add(id);
    void mapBounded(todo, GET_DEVICE_CONCURRENCY, async (id) => {
      let next: DeviceCaps;
      try {
        const caps = await dm.getCapabilities(id);
        if (live) setCallerId(caps.caller.user_id);
        next = { s: 'ready', device: caps.devices.find((d) => d.device_id === id) ?? null, features: caps.features };
      } catch (e) {
        asked.current.delete(id);
        next = e instanceof DmNotServedError ? { s: 'not_served' } : { s: 'failed', message: errorText(e).message };
      }
      if (live) setFetched((f) => ({ ...f, [id]: next }));
    });
    return () => {
      live = false;
    };
  }, [dm, key, source, online, enabled]);
  const capsFor = (id: string): DeviceCaps =>
    source ? { s: 'ready', device: source.devices.find((d) => d.device_id === id) ?? null, features: source.features } : (fetched[id] ?? { s: 'loading' });
  return { capsFor, callerId: source ? source.caller.user_id : callerId };
}

export function FleetActions({
  dm,
  rows,
  capsSource,
  online,
  landDevice,
}: {
  dm: DeviceManagementClient;
  /** Every row of this fleet. */
  rows: FleetRow[];
  /** The capabilities the inventory was read with (an older Backend), else null. */
  capsSource: DmCapabilities | null;
  online: boolean;
  landDevice: (view: DmDevice) => void;
}) {
  const follow = useJobPoller(dm);
  const { session } = useAuth();
  const fleetCap = session?.capabilities.fleet === 'available';
  const ids = useMemo(() => rows.map((r) => r.caps.device_id), [rows]);
  // An inventory read carries no per-device operations: they are read, one request per device, when asked for.
  const [checked, setChecked] = useState(false);
  const { capsFor, callerId } = useDeviceCaps(dm, ids, capsSource, online, checked);

  const [store, setStore] = useState<Store>({ upgrade: {}, ping: {} });
  const storeRef = useRef(store);
  const put = useCallback((action: BulkAction, id: string, next: BulkRow | ((r: BulkRow | undefined) => BulkRow | undefined)) => {
    const cur = storeRef.current;
    const value = typeof next === 'function' ? next(cur[action][id]) : next;
    if (value === undefined) return;
    storeRef.current = { ...cur, [action]: { ...cur[action], [id]: value } };
    setStore(storeRef.current);
  }, []);
  const clear = (action: BulkAction) => {
    storeRef.current = { ...storeRef.current, [action]: {} };
    setStore(storeRef.current);
  };

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  // The revision an apply answered with: a preview older than it is stale before the device is read again.
  const [appliedRev, setAppliedRev] = useState<Record<string, number>>({});
  const latestRev = (id: string): number | null => {
    const view = viewOf(rows.find((r) => r.caps.device_id === id)?.detail ?? { kind: 'loading' });
    const n = Math.max(view?.device_rev ?? -1, appliedRev[id] ?? -1);
    return n < 0 ? null : n;
  };
  const isStale = (id: string, p: DmPreview) => previewIsStale(p, latestRev(id));

  const readAgain = useCallback(
    (id: string) => {
      dm.getDevice(id).then(landDevice, () => {});
    },
    [dm, landDevice],
  );

  // Eligibility, per action.
  const eligibility = (() => {
    const out: Record<BulkAction, { eligible: FleetRow[]; left: Array<{ row: FleetRow; reason: Reason }> }> = {
      upgrade: { eligible: [], left: [] },
      ping: { eligible: [], left: [] },
    };
    for (const action of ['upgrade', 'ping'] as const) {
      for (const row of rows) {
        const reason = ineligibleReason(action, capsFor(row.caps.device_id), factsOf(row.caps, viewOf(row.detail)));
        if (reason === null) out[action].eligible.push(row);
        else out[action].left.push({ row, reason });
      }
    }
    return out;
  })();

  const track = (action: BulkAction, id: string, job: DmJob, replayed: boolean, release: DmRelease | null) => {
    put(action, id, { k: 'job', job, stale: false, replayed, note: null, release });
    void follow(`bulk:${action}:${id}`, job, (j, stale) => {
      put(action, id, (r) => (r && r.k === 'job' && r.job.id === j.id ? { ...r, job: j, stale } : r));
      if (isTerminal(j)) readAgain(id);
    });
  };

  // ---- Upgrade All ----
  const previewOne = async (id: string, release: DmRelease) => {
    put('upgrade', id, { k: 'working', what: 'Asking for a preview' });
    try {
      const preview = await dm.previewOperation(id, { operation: 'firmware.update', release_id: release.release_id });
      if (previewIsNotUpgrade(preview)) {
        put('upgrade', id, {
          k: 'failed',
          step: 'preview',
          release,
          failure: { kind: 'failed', message: 'the preview does not take the device to a newer version, so it is left out', requestId: null },
        });
        return;
      }
      put('upgrade', id, { k: 'previewed', release, preview });
    } catch (e) {
      put('upgrade', id, { k: 'failed', step: 'preview', failure: changeFailure(e), release });
    }
  };
  const planOne = async (id: string) => {
    put('upgrade', id, { k: 'working', what: 'Reading the releases' });
    let target: DmRelease | null;
    try {
      target = upgradeTarget(await dm.listReleases(id));
    } catch (e) {
      put('upgrade', id, { k: 'failed', step: 'releases', failure: changeFailure(e), release: null });
      return;
    }
    if (!target) {
      put('upgrade', id, { k: 'left_out', reason: 'no_newer_release' });
      return;
    }
    await previewOne(id, target);
  };
  const planning = useRef(false);
  const planUpgrade = () => {
    if (planning.current) return;
    planning.current = true;
    const todo = eligibility.upgrade.eligible.map((r) => r.caps.device_id);
    clear('upgrade');
    for (const id of todo) put('upgrade', id, { k: 'working', what: 'Reading the releases' });
    void mapBounded(todo, BULK_CONCURRENCY, planOne).finally(() => {
      planning.current = false;
    });
  };

  const applyOne = async (id: string, preview: DmPreview, release: DmRelease, key: string) => {
    put('upgrade', id, { k: 'working', what: 'Applying' });
    try {
      const { replayed, result } = await dm.applyPreview(preview.preview_id, preview.confirm_token, key);
      setAppliedRev((m) => ({ ...m, [id]: Math.max(m[id] ?? -1, result.device_rev) }));
      readAgain(id);
      // An update always makes a job; an answer without one is the Backend's fault, and nothing is followed.
      if (result.job) track('upgrade', id, result.job, replayed, release);
      else put('upgrade', id, { k: 'applied_no_job', release, replayed });
    } catch (e) {
      const failure = changeFailure(e);
      if (failure.kind === 'ambiguous') put('upgrade', id, { k: 'unknown_send', step: 'apply', key, release, preview });
      else if (failure.kind === 'stale') put('upgrade', id, { k: 'stale', release, failure });
      else put('upgrade', id, { k: 'failed', step: 'apply', failure, release });
    }
  };
  /** One confirmation: each previewed device that is not stale is applied once, each under its own key. */
  const confirmUpgrade = () => {
    const current = storeRef.current.upgrade;
    const todo = applicable(current, isStale);
    // A previewed row that went stale is shown as stale, and never applied.
    for (const [id, r] of Object.entries(current)) if (r.k === 'previewed' && !todo.includes(id)) put('upgrade', id, { k: 'stale', release: r.release, failure: null });
    const jobs = todo.map((id) => {
      const r = current[id] as Extract<BulkRow, { k: 'previewed' }>;
      return { id, r, key: newIdempotencyKey() };
    });
    // Every row leaves "previewed" before the first request, so a second press finds nothing to apply.
    for (const { id } of jobs) put('upgrade', id, { k: 'working', what: 'Applying' });
    void mapBounded(jobs, BULK_CONCURRENCY, ({ id, r, key }) => applyOne(id, r.preview, r.release, key));
  };

  // ---- Health Ping ----
  const [pingAsk, setPingAsk] = useState<string[] | null>(null);
  const pingAskRef = useRef<string[] | null>(null);
  const askPing = () => {
    pingAskRef.current = eligibility.ping.eligible.map((r) => r.caps.device_id);
    setPingAsk(pingAskRef.current);
  };
  const dropPingAsk = () => {
    pingAskRef.current = null;
    setPingAsk(null);
  };
  const startOne = async (id: string, key: string) => {
    put('ping', id, { k: 'working', what: 'Starting the health read' });
    try {
      const { replayed, result } = await dm.startRead(id, 'health.read', key);
      track('ping', id, result.job, replayed, null);
    } catch (e) {
      if (e instanceof AmbiguousSendError) put('ping', id, { k: 'unknown_send', step: 'start', key, release: null, preview: null });
      else put('ping', id, { k: 'failed', step: 'start', failure: changeFailure(e), release: null });
    }
  };
  const confirmPing = () => {
    const todo = pingAskRef.current;
    if (!todo) return;
    dropPingAsk();
    clear('ping');
    const jobs = todo.map((id) => ({ id, key: newIdempotencyKey() }));
    for (const { id } of jobs) put('ping', id, { k: 'working', what: 'Starting the health read' });
    void mapBounded(jobs, BULK_CONCURRENCY, ({ id, key }) => startOne(id, key));
  };

  // ---- Cancel ----
  const cancelling = useRef(new Set<string>());
  const cancel = async (action: BulkAction, id: string, job: DmJob) => {
    if (cancelling.current.has(job.id)) return;
    cancelling.current.add(job.id);
    const note = (text: string | null, j: DmJob = job) =>
      put(action, id, (r) => (r && r.k === 'job' && r.job.id === job.id ? { ...r, job: j, note: text } : r));
    note('Asking the Backend to cancel…');
    try {
      const { answer, job: after } = await dm.cancelJob(job.id);
      if (answer === 'at_once') note('Cancelled.', after);
      else {
        track(action, id, after, false, null);
        put(action, id, (r) => (r && r.k === 'job' ? { ...r, note: 'Cancel requested: the job is not cancelled until the device confirms.' } : r));
      }
    } catch (e) {
      const f = changeFailure(e);
      note(
        f.kind === 'refused' && f.code === 'not_cancellable'
          ? `Not cancellable (${f.code}): ${f.message}${f.requestId ? ` (request ID ${f.requestId})` : ''}.`
          : failureText(f, 'the cancel'),
      );
    } finally {
      cancelling.current.delete(job.id);
    }
  };

  // ---- rendering ----
  const allNotServed = rows.length > 0 && rows.every((r) => capsFor(r.caps.device_id).s === 'not_served');
  if (allNotServed) {
    return (
      <section className="fleet-section" aria-labelledby="fleet-actions-h">
        <h3 id="fleet-actions-h">Fleet actions</h3>
        <Unavailable title="Not served" body="This Backend does not serve device management, so no fleet action is offered." />
      </section>
    );
  }

  const stateOf = (action: BulkAction, id: string): BulkRow | undefined => {
    const r = store[action][id];
    // A preview the page learned to be stale is shown as stale, whatever it was when it was made.
    if (r && r.k === 'previewed' && isStale(id, r.preview)) return { k: 'stale', release: r.release, failure: null };
    return r;
  };

  const upRows = Object.entries(store.upgrade).filter(([, r]) => r.k !== 'left_out');
  const upLeft = [
    ...eligibility.upgrade.left.filter(({ row }) => !(row.caps.device_id in store.upgrade)),
    ...Object.entries(store.upgrade).flatMap(([id, r]) => {
      const row = rows.find((x) => x.caps.device_id === id);
      return row && r.k === 'left_out' ? [{ row, reason: r.reason }] : [];
    }),
  ];
  const upReady = applicable(store.upgrade, isStale);
  const upBusy = Object.values(store.upgrade).some(rowBusy);
  const pingRows = Object.entries(store.ping);
  const pingBusy = Object.values(store.ping).some(rowBusy);

  const nameOf = (id: string) => {
    const r = rows.find((x) => x.caps.device_id === id);
    return r ? displayName(r) : id;
  };

  const summary = (action: BulkAction): string => {
    const rs = Object.values(store[action]).filter((r) => r.k !== 'left_out');
    if (rs.length === 0) return '';
    const n = (w: string) => rs.filter((r) => rowWord(r) === w).length;
    const parts = [`${rs.length} devices`, `${n('Succeeded')} succeeded`, `${n('Refused') + n('Failed') + n('Not served')} refused or failed`, `${n('Unknown')} unknown`];
    const open = rs.filter((r) => rowBusy(r)).length;
    return `${NAME[action]}: ${parts.join(', ')}${open ? `, ${open} still working` : ''}.`;
  };

  const table = (action: BulkAction, entries: Array<[string, BulkRow]>) => (
    <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label={`${NAME[action]} results`}>
      <table className="fleet-table">
        <thead>
          <tr>
            <th scope="col">Device</th>
            {action === 'upgrade' && <th scope="col">Target version</th>}
            <th scope="col">State</th>
            <th scope="col">Details</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(([id]) => {
            const row = stateOf(action, id) ?? store[action][id]!;
            return (
              <tr key={id}>
                <th scope="row">
                  <Link to={`/fleet/d/${encodeURIComponent(id)}`}>{nameOf(id)}</Link>
                </th>
                {action === 'upgrade' && <td>{targetOf(row)}</td>}
                <td>{rowWord(row)}</td>
                <td className="fleet-bulk-detail">{detail(action, id, row)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const targetOf = (row: BulkRow): string => {
    const release = 'release' in row ? row.release : null;
    return release ? `${release.version} (${release.release_id})` : '';
  };

  const detail = (action: BulkAction, id: string, row: BulkRow): ReactNode => {
    const what = action === 'upgrade' ? 'the update' : 'the health read';
    const fresh = (release: DmRelease | null) =>
      release && (
        <button type="button" className="btn btn-small btn-secondary" onClick={() => void previewOne(id, release)} disabled={!online}>
          Make a fresh preview
        </button>
      );
    switch (row.k) {
      case 'working':
        return <span>{row.what}…</span>;
      case 'left_out':
        return <span>{REASON_TEXT[row.reason]}</span>;
      case 'previewed': {
        const c = row.preview.change;
        return (
          <span>
            {c.current_version ?? 'unknown'} to {c.target_version ?? row.release.version}, release {c.release_id ?? row.release.release_id}, method{' '}
            {c.method ?? 'chosen by the Backend'}, route {c.route === 'hold' ? 'a held connection' : c.route === 'broker' ? 'the broker' : 'not named'}. Preview{' '}
            {row.preview.preview_id} for device revision {row.preview.device_rev} lapses at {at(row.preview.expires_at)}; it changes nothing.
          </span>
        );
      }
      case 'failed':
        return (
          <span>
            {row.step === 'releases' ? 'Could not read the releases. ' : row.step === 'preview' ? 'No preview. ' : ''}
            {failureText(row.failure, row.step === 'releases' ? 'the releases' : row.step === 'preview' ? 'the preview' : what)}{' '}
            {action === 'upgrade' && row.step !== 'apply' && row.release && fresh(row.release)}
            {action === 'upgrade' && row.step === 'releases' && (
              <button type="button" className="btn btn-small btn-secondary" onClick={() => void planOne(id)} disabled={!online}>
                Read the releases again
              </button>
            )}
          </span>
        );
      case 'stale':
        return (
          <span>
            The preview is stale: the device changed since it was made.{row.failure ? ` ${failureText(row.failure, 'the update')}` : ' Nothing was applied.'}{' '}
            {fresh(row.release)}
          </span>
        );
      case 'unknown_send':
        return (
          <span>
            It is not known whether the Backend {row.step === 'apply' ? 'applied the update' : 'started the read'}. Checking again sends the same request, which
            the Backend answers once.{' '}
            <button
              type="button"
              className="btn btn-small btn-secondary"
              onClick={() => {
                if (row.step === 'start') void startOne(id, row.key);
                else if (row.preview && row.release) void applyOne(id, row.preview, row.release, row.key);
              }}
              disabled={!online}
            >
              Check again
            </button>
          </span>
        );
      case 'applied_no_job':
        return (
          <span>
            {row.replayed && 'The Backend had this already; this is its first answer. '}
            The Backend accepted the update to {row.release.version} but named no job, so there is nothing to follow. The device is read again; open it to
            see where it stands.
          </span>
        );
      case 'job': {
        const { job } = row;
        const phase = action === 'upgrade' ? phaseOf(job) : null;
        const result = action === 'ping' && job.state === 'succeeded' ? shownResult(job, 'health') : null;
        return (
          <span>
            {row.replayed && 'The Backend had this already; this is its first answer. '}
            {job.id}: {stateText(job)} {phase ? `Phase: ${phase}. ` : ''}
            {action === 'upgrade' ? updateOutcome(job) : ''}
            {result?.kind === 'result' ? ` The device's health answer arrived at ${at(result.at)}; open the device for it.` : ''}
            {!isTerminal(job) && row.stale && ' No answer came while the Reader waited, so the outcome is not known yet. '}
            {row.note ? ` ${row.note} ` : ' '}
            {!isTerminal(job) && row.stale && (
              <button type="button" className="btn btn-small btn-secondary" onClick={() => track(action, id, job, row.replayed, row.release)} disabled={!online}>
                Look again
              </button>
            )}
            {canCancel(job, callerId) && (
              <button type="button" className="btn btn-small btn-secondary" onClick={() => void cancel(action, id, job)} disabled={!online}>
                Cancel
              </button>
            )}
          </span>
        );
      }
    }
  };

  const leftOut = (action: BulkAction, left: Array<{ row: FleetRow; reason: Reason }>) =>
    left.length > 0 && (
      <>
        <p className="state-body">Not eligible for {NAME[action]} ({left.length}):</p>
        <ul className="cap-list" aria-label={`Not eligible for ${NAME[action]}`}>
          {left.map(({ row, reason }) => (
            <li key={row.caps.device_id}>
              <span>{displayName(row) === row.caps.device_id ? row.caps.device_id : `${displayName(row)} (${row.caps.device_id})`}</span> <span>{REASON_TEXT[reason]}</span>
            </li>
          ))}
        </ul>
      </>
    );

  const total = rows.length;
  const upEligible = eligibility.upgrade.eligible.length;
  const pingEligible = eligibility.ping.eligible.length;
  const pingList = pingAsk ?? [];

  return (
    <section className="fleet-section fleet-actions" aria-labelledby="fleet-actions-h">
      <h3 id="fleet-actions-h">Fleet actions</h3>
      <p className="state-body">
        Each action runs one operation per device of this fleet, a few at a time; the Backend has no bulk operation. A device that fails or is refused
        does not stop the others. Leaving this page stops the Reader following the jobs; they go on at the Backend and show in each device&apos;s job
        history.
      </p>
      {fleetCap && (
        <p className="state-body">
          <Link to="/settings/fleet">Fleet settings</Link>
        </p>
      )}
      {capsSource === null && !checked && (
        <>
          <p className="state-body">
            What each device offers is not known yet: it is read one device at a time, so it is read when you ask.
          </p>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => setChecked(true)} disabled={!online}>
            Check what the devices offer ({total})
          </button>
        </>
      )}
      <p className="state-body" role="status" aria-live="polite">
        {[summary('upgrade'), summary('ping')].filter(Boolean).join(' ')}
      </p>

      <h4>Upgrade All</h4>
      <p className="state-body">
        {upEligible} of {total} {total === 1 ? 'device is' : 'devices are'} eligible. Each is taken to the newest published release newer than the
        one it runs; never an older one.
      </p>
      {leftOut('upgrade', upLeft)}
      {upEligible > 0 && Object.keys(store.upgrade).length === 0 && (
        <button type="button" className="btn btn-small" onClick={planUpgrade} disabled={!online}>
          Preview Upgrade All ({upEligible})
        </button>
      )}
      {upRows.length > 0 && table('upgrade', upRows)}
      {upReady.length > 0 && (
        <div className="confirm" role="group" aria-label="Confirm Upgrade All">
          <p>
            Apply {upReady.length} {upReady.length === 1 ? 'update' : 'updates'}, one per device, each exactly as its preview shows? Devices whose preview
            failed or went stale are not applied.
          </p>
          <button type="button" className="btn btn-small" onClick={confirmUpgrade} disabled={!online}>
            Confirm Upgrade All ({upReady.length})
          </button>
        </div>
      )}
      {Object.keys(store.upgrade).length > 0 && !upBusy && (
        <button type="button" className="btn btn-small btn-secondary" onClick={() => clear('upgrade')}>
          Clear Upgrade All
        </button>
      )}

      <h4>Health Ping</h4>
      <p className="state-body">
        {pingEligible} of {total} {total === 1 ? 'device is' : 'devices are'} eligible.
      </p>
      {leftOut('ping', eligibility.ping.left)}
      {pingEligible > 0 && pingAsk === null && pingRows.length === 0 && (
        <button type="button" className="btn btn-small" onClick={askPing} disabled={!online}>
          Ping health ({pingEligible})
        </button>
      )}
      {pingAsk !== null && (
        <div className="confirm" role="group" aria-label="Confirm Health Ping">
          <p>
            Start one health read on each of these {pingList.length} {pingList.length === 1 ? 'device' : 'devices'}? There is no preview: this starts{' '}
            {pingList.length === 1 ? 'a read' : `${pingList.length} reads`}, one per device.
          </p>
          <ul className="cap-list" aria-label="Devices to ping">
            {pingList.map((id) => (
              <li key={id}>{nameOf(id)}</li>
            ))}
          </ul>
          <button type="button" className="btn btn-small" onClick={confirmPing} disabled={!online}>
            Confirm Health Ping ({pingList.length})
          </button>
          <button type="button" className="btn btn-small btn-secondary" onClick={dropPingAsk}>
            Discard
          </button>
        </div>
      )}
      {pingRows.length > 0 && table('ping', pingRows)}
      {pingRows.length > 0 && !pingBusy && (
        <button type="button" className="btn btn-small btn-secondary" onClick={() => clear('ping')}>
          Clear Health Ping
        </button>
      )}
    </section>
  );
}
