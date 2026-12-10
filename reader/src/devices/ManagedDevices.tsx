import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { AmbiguousSendError } from '../api/client';
import { errorText } from './errorText';
import { AddDevice } from '../fleet/AddDevice';
import { EnrolDriverProvider } from '../fleet/EnrolDriverProvider';
import type { PublicEnrolment } from '../fleet/enrol';
import {
  DmNotServedError,
  deviceManagementFor,
  newIdempotencyKey,
  type DeviceManagementClient,
  type DmCapabilities,
  type DmDevice,
  type DmDeviceCapabilities,
  type DmJob,
} from '../api/deviceManagement';
import type { Device } from '../api/types';
import type { LocalPath } from '../messaging/attemptStatus';
import { pathsText, type ConnectedDevices } from './connected';
import { Empty, ErrorState, Loading, Offline, Unavailable, useOnline } from '../components/States';

/**
 * Device Settings' one list of the account's devices. Its entries are the devices the Reader API
 * assigns to the account (`assigned`, when the parent has them), each with the Device Management
 * API's detail (contracts/device-management/v1) on the same entry where that API is served and
 * lists a device of the same id, followed by any other device the account holds a principal toward
 * there: what the Backend knows of each, and a health read where the contract allows it and the
 * device advertises it. Read-only apart from that read. No second list and no second heading.
 *
 * Truthful UI: a Backend that does not serve the API is shown as unavailable; a control is shown
 * only for an operation the capabilities list as allowed and available (dm-capabilities); nothing
 * a device did not report is shown, and the health result is shown as the device reported it.
 */

export const HEALTH_POLL_MS = 3000;
/** Stop polling a read after this long; the person can look again. The contract's read lifetime is 600 s. */
export const HEALTH_POLL_LIMIT_MS = 120_000;

const TERMINAL = new Set<DmJob['state']>(['succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown']);

type Load =
  | { status: 'loading' }
  | { status: 'not_served' }
  | { status: 'error'; message: string; requestId: string | null }
  | { status: 'ready'; caps: DmCapabilities; pendingEnrolments: DmJob[] };

export { errorText };

export function can(d: DmDeviceCapabilities, op: string): 'available' | 'unsupported' | null {
  const o = d.operations.find((x) => x.operation === op);
  if (!o || !o.allowed) return null;
  return o.availability;
}

export const ROLE_TEXT: Record<DmDevice['role'], string> = { companion: 'Companion', repeater: 'Repeater' };

function relation(d: DmDeviceCapabilities): string {
  const p = new Set(d.principals);
  if (p.has('assigned_user') && p.has('fleet_owner')) return 'assigned to you, in a fleet you own';
  if (p.has('assigned_user')) return 'assigned to you';
  if (p.has('fleet_owner')) return 'in a fleet you own';
  return 'visible to you';
}

/** The scalar fields of a health result, as the device reported them (the contract leaves them open). */
function reportedFields(result: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(result)
    .filter(([k, v]) => k !== 'kind' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'))
    .map(([k, v]) => [k, String(v)]);
}

type Read =
  | { status: 'idle' }
  | { status: 'sending'; key: string }
  | { status: 'unknown'; key: string }
  | { status: 'refused'; message: string; requestId: string | null }
  | { status: 'job'; job: DmJob; stale: boolean };

function HealthRead({ dm, deviceId }: { dm: DeviceManagementClient; deviceId: string }) {
  const [read, setRead] = useState<Read>({ status: 'idle' });
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    // Set on every mount: StrictMode mounts, cleans up and mounts again, and a flag only ever
    // cleared would drop every answer after that replay.
    alive.current = true;
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  /** One loop per read; a newer read or an unmount ends the older loop. */
  const gen = useRef(0);
  const follow = useCallback(
    async (first: DmJob) => {
      const mine = ++gen.current;
      const current = () => alive.current && gen.current === mine;
      const startedAt = Date.now();
      let job = first;
      while (!TERMINAL.has(job.state)) {
        if (Date.now() - startedAt >= HEALTH_POLL_LIMIT_MS) {
          setRead({ status: 'job', job, stale: true });
          return;
        }
        await new Promise<void>((resolve) => {
          timer.current = setTimeout(resolve, HEALTH_POLL_MS);
        });
        if (!current()) return;
        try {
          job = await dm.getJob(job.id);
        } catch {
          if (current()) setRead({ status: 'job', job, stale: true });
          return;
        }
        if (!current()) return;
        setRead({ status: 'job', job, stale: false });
      }
    },
    [dm],
  );

  /** Sends the read with this key. The same key is the same job: "check again" never makes a second read. */
  const send = useCallback(
    (key: string) => {
      setRead({ status: 'sending', key });
      dm.startHealthRead(deviceId, key).then(
        ({ result }) => {
          if (!alive.current) return;
          setRead({ status: 'job', job: result.job, stale: false });
          void follow(result.job);
        },
        (e: unknown) => {
          if (!alive.current) return;
          if (e instanceof AmbiguousSendError) setRead({ status: 'unknown', key });
          else setRead({ status: 'refused', ...errorText(e) });
        },
      );
    },
    [dm, deviceId, follow],
  );

  const lookAgain = (job: DmJob) => {
    setRead({ status: 'job', job, stale: false });
    void follow(job);
  };

  if (read.status === 'sending') return <p className="state-body" role="status">Asking the device for its health…</p>;
  if (read.status === 'unknown') {
    return (
      <div className="notice" role="alert">
        <p>It is not known whether the Backend received the health read.</p>
        <button type="button" className="btn btn-small btn-secondary" onClick={() => send(read.key)}>
          Check again
        </button>
      </div>
    );
  }
  const start = (
    <button type="button" className="btn btn-small btn-secondary" onClick={() => send(newIdempotencyKey())}>
      Read health
    </button>
  );
  if (read.status === 'refused') {
    return (
      <>
        <ErrorState title="Health read refused" body={read.message} requestId={read.requestId} />
        {start}
      </>
    );
  }
  if (read.status === 'job') {
    const { job } = read;
    const done = TERMINAL.has(job.state);
    const result = job.result && job.result.kind === 'health' ? (job.result as Record<string, unknown>) : null;
    return (
      <div className="health-read">
        <p className="state-body" role="status">
          Health read: {job.state}
          {job.outcome?.reason ? ` (${job.outcome.reason})` : ''}
        </p>
        {job.result_withheld && <p className="state-body">The result is withheld: you no longer have access to this device.</p>}
        {result && (
          <>
            <p className="state-body">As the device reported it:</p>
            <ul className="cap-list">
              {reportedFields(result).map(([k, v]) => (
                <li key={k}>
                  <span>{k}</span> <span>{v}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {!done && read.stale && (
          <button type="button" className="btn btn-small btn-secondary" onClick={() => lookAgain(job)}>
            Look again
          </button>
        )}
        {done && start}
      </div>
    );
  }
  return start;
}

function batteryText(pct: number | null | undefined): string {
  return pct === null || pct === undefined ? 'unknown' : `${pct}%`;
}

/** The Device Management detail of one device, shown inside its entry. */
function ManagedFacts({ dm, d }: { dm: DeviceManagementClient; d: DmDeviceCapabilities }) {
  const readable = can(d, 'device.read') === 'available';
  const health = can(d, 'health.read');
  const [view, setView] = useState<{ status: 'loading' } | { status: 'ready'; device: DmDevice } | { status: 'error'; message: string }>({
    status: 'loading',
  });
  useEffect(() => {
    if (!readable) return;
    let live = true;
    dm.getDevice(d.device_id).then(
      (device) => live && setView({ status: 'ready', device }),
      (e: unknown) => live && setView({ status: 'error', message: errorText(e).message }),
    );
    return () => {
      live = false;
    };
  }, [dm, d.device_id, readable]);

  // The secondary facts, each its own element, on one muted line (truncated when it does not fit; the text stays whole).
  const facts: Array<[string, string]> = [['relation', relation(d)]];
  if (readable && view.status === 'loading') facts.push(['loading', 'Loading the device…']);
  if (readable && view.status === 'error') facts.push(['error', `Could not load the device: ${view.message}`]);
  if (readable && view.status === 'ready') {
    const v = view.device;
    facts.push(['firmware', `Firmware ${v.firmware_version ?? 'not reported'} · ${v.online ? 'online' : 'offline'} (as the Backend last knew it)`]);
    if (v.identity_sync === 'pending') facts.push(['identity', 'Its identity change has not reached the device yet.']);
    if (v.identity_sync === 'failed') facts.push(['identity', 'Its identity change failed on the device.']);
    if (v.update) facts.push(['update', `A firmware update is open: ${v.update.phase}.`]);
  }
  return (
    <>
      <p className="row-sub">
        {facts.map(([key, text], i) => (
          <Fragment key={key}>
            {i > 0 && ' · '}
            <span>{text}</span>
          </Fragment>
        ))}
      </p>
      {d.needs_recovery && (
        <p className="notice" role="alert">
          This device needs a recovery (a UF2 copy) before it can be updated.
        </p>
      )}
      {health === 'available' && <HealthRead dm={dm} deviceId={d.device_id} />}
      {health === 'unsupported' && <p className="state-body">This device does not support a health read.</p>}
    </>
  );
}

/** The mark on the device connected to this browser (devices/connected.ts says which one it is). */
function ConnectedMark({ paths }: { paths: readonly LocalPath[] | undefined }) {
  if (!paths?.length) return null;
  return (
    <>
      {' '}
      <span className="device-connected">Connected over {pathsText(paths)}</span>
    </>
  );
}

/** A device the Device Management API lists and the Reader API does not assign to the account. */
function ManagedOnly({ dm, d, connected }: { dm: DeviceManagementClient; d: DmDeviceCapabilities; connected: readonly LocalPath[] | undefined }) {
  return (
    <li className="node device-row">
      <p className="row-line">
        <span className="node-label row-title">
          {ROLE_TEXT[d.role]} {d.device_id}
        </span>
        <ConnectedMark paths={connected} />
      </p>
      <ManagedFacts dm={dm} d={d} />
    </li>
  );
}

/** A device the Reader API assigns to the account, with its Device Management detail where there is one. */
function AssignedDevice({ dm, d, managed, connected }: { dm: DeviceManagementClient; d: Device; managed: DmDeviceCapabilities | undefined; connected: readonly LocalPath[] | undefined }) {
  return (
    <li className="node device-row">
      <p className="row-line">
        {/* Not drawn between flex items; keeps the name and its facts apart when read out. */}
        <span className="node-label row-title">{d.label}</span>{' '}
        <span className="row-meta">
          {d.role} · {d.reachability} · battery {batteryText(d.battery_pct)}
        </span>
        <ConnectedMark paths={connected} />
      </p>
      {managed && <ManagedFacts dm={dm} d={managed} />}
    </li>
  );
}

/**
 * An enrolment that names this account, as its job shows it: what the enrolee's side of Add Device needs to
 * start, and no secret (the nonce is read when the person connects). Null for a job that is not open, does
 * not say which enrolment it is, or of which role.
 */
export function ownEnrolmentOf(job: DmJob, me: string): PublicEnrolment | null {
  const role = job.args.role;
  if (job.operation !== 'device.enrol' || job.state !== 'accepted' || job.args.enrolee_id !== me || !job.enrolment_id) return null;
  if (role !== 'companion' && role !== 'repeater') return null;
  return { enrolment_id: job.enrolment_id, fleet_id: job.fleet_id, role, enrolee_id: me, expires_at: job.expires_at, job_id: job.id, device_id: null };
}

/**
 * The enrolments a Fleet Owner opened for this account. Each open one can be completed from this Reader
 * over the USB cable (Add Device's enrolee side); one that is bound and not confirmed is only shown, since
 * its provisioning lived in the page that bound it.
 */
function OwnEnrolments({ jobs, me, online, onStart }: { jobs: DmJob[]; me: string; online: boolean; onStart: (e: PublicEnrolment) => void }) {
  return (
    <div className="notice">
      <p>{jobs.length === 1 ? 'An enrolment is' : `${jobs.length} enrolments are`} waiting for you.</p>
      <ul aria-label="Enrolments for you">
        {jobs.map((j) => {
          const own = ownEnrolmentOf(j, me);
          return (
            <li key={j.id}>
              {own ? (
                <>
                  Enrolment {own.enrolment_id}: a {ROLE_TEXT[own.role]} in fleet {own.fleet_id}, open until {new Date(own.expires_at * 1000).toUTCString()}.{' '}
                  <button type="button" className="btn btn-small" onClick={() => onStart(own)} disabled={!online}>
                    Enrol a device for {own.enrolment_id}
                  </button>
                </>
              ) : (
                <>Enrolment job {j.id} is {j.state}; it cannot be continued from here.</>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * `connected`: which listed device this browser is connected to over USB or Bluetooth, when known.
 * Absent: nothing is marked.
 */
export function ManagedDevices({ assigned, connected }: { assigned?: Device[]; connected?: ConnectedDevices } = {}) {
  const { api } = useAuth();
  const online = useOnline();
  const dm = useMemo(() => deviceManagementFor(api), [api]);
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  /** The enrolment this account is completing here: kept while the list is read again after it is added. */
  const [enrolling, setEnrolling] = useState<PublicEnrolment | null>(null);

  useEffect(() => {
    if (!online) return;
    let live = true;
    (async () => {
      try {
        const caps = await dm.getCapabilities();
        // An enrolment that names this account is readable by it (dm-job-scope).
        const jobs = await dm.listJobs();
        const pendingEnrolments = jobs.jobs.filter(
          (j) => j.operation === 'device.enrol' && !TERMINAL.has(j.state) && j.args.enrolee_id === caps.caller.user_id,
        );
        if (live) setLoad({ status: 'ready', caps, pendingEnrolments });
      } catch (e) {
        if (!live) return;
        if (e instanceof DmNotServedError) setLoad({ status: 'not_served' });
        else setLoad({ status: 'error', ...errorText(e) });
      }
    })();
    return () => {
      live = false;
    };
  }, [dm, online, attempt]);

  // Device Management's own state, shown above the list; the assigned devices are listed whatever it is.
  let note = null;
  if (!online) note = assigned ? null : <Offline />;
  else if (load.status === 'loading') note = <Loading label="Loading device management" />;
  else if (load.status === 'not_served') note = <Unavailable body="This Backend does not offer device management yet." />;
  else if (load.status === 'error') {
    note = (
      <ErrorState title="Could not load device management" body={load.message} requestId={load.requestId}>
        <button type="button" className="btn btn-small btn-secondary" onClick={() => {
            setLoad({ status: 'loading' });
            setAttempt((n) => n + 1);
          }}>
          Try again
        </button>
      </ErrorState>
    );
  }
  const ready = online && load.status === 'ready' ? load : null;
  const managed = ready?.caps.devices ?? [];
  const byId = new Map(managed.map((d) => [d.device_id, d]));
  const assignedIds = new Set((assigned ?? []).map((d) => d.id));
  const others = managed.filter((d) => !assignedIds.has(d.device_id));
  const count = (assigned?.length ?? 0) + others.length;
  const settled = !online || load.status !== 'loading';
  return (
    <>
      {enrolling ? (
        <EnrolDriverProvider>
          <AddDevice key={enrolling.enrolment_id} dm={dm} fleetId={enrolling.fleet_id} capsSource={null} online={online} onAdded={() => setAttempt((n) => n + 1)} enrolee={enrolling} />
        </EnrolDriverProvider>
      ) : (
        ready &&
        ready.pendingEnrolments.length > 0 && <OwnEnrolments jobs={ready.pendingEnrolments} me={ready.caps.caller.user_id} online={online} onStart={setEnrolling} />
      )}
      {note}
      {count > 0 && (
        <ul className="node-list">
          {(assigned ?? []).map((d) => (
            <AssignedDevice key={d.id} dm={dm} d={d} managed={byId.get(d.id)} connected={connected?.byId.get(d.id)} />
          ))}
          {others.map((d) => (
            <ManagedOnly key={d.device_id} dm={dm} d={d} connected={connected?.byId.get(d.device_id)} />
          ))}
        </ul>
      )}
      {connected && connected.unidentified.length > 0 && (
        <p className="notice">
          A device is connected over {pathsText(connected.unidentified)}. Which of your devices it is cannot be told, so none is
          marked.
        </p>
      )}
      {count === 0 && settled && (assigned || ready) && (
        <Empty title="No devices" body="No device is assigned to you or in a fleet you own." />
      )}
    </>
  );
}
