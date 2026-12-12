import { useCallback, useEffect, useRef, useState } from 'react';
import { AmbiguousSendError } from '../api/client';
import { newIdempotencyKey, type DeviceManagementClient, type DmAuditEntry, type DmDevice, type DmJob } from '../api/deviceManagement';
import { errorText } from '../devices/ManagedDevices';
import { ErrorState, Forbidden, Loading, Unavailable } from '../components/States';
import { DeviceChanges } from './DeviceChanges';
import { OfferText, Section } from './parts';
import {
  at,
  AUDIT_ACTION_TEXT,
  auditIds,
  canCancel,
  isNotServed,
  isTerminal,
  isUnsupported,
  jobPollDelayMs,
  jobPollLimitMs,
  lastOf,
  newestFirst,
  offerOf,
  OPERATION_LABEL,
  READS,
  refusalOf,
  shownResult,
  STATE_LABEL,
  stateText,
  type DeviceOffers,
  type Offer,
  type ReadKind,
  type ReadSpec,
} from './reads';

/*
 * The device page's reads: Health, Diagnostics and Log (each a read job, followed until it ends),
 * the device's job history with a cancel where the contract still allows one, and its audit. Each
 * section is its own: a refusal, a not-served answer or a failure of one is shown in that section
 * alone, and the others go on.
 */

export type OnJob = (job: DmJob, stale: boolean) => void;
export type Follow = (key: string, first: DmJob, onJob: OnJob) => Promise<void>;

/**
 * Follows jobs by polling getJob every JOB_POLL_MS, for at most JOB_POLL_LIMIT_MS each, until each
 * ends; a long job (a firmware update) is followed longer and more slowly (jobPollLimitMs, jobPollDelayMs). One loop per key: a newer loop for the same key ends the older one. Leaving the page stops
 * every loop and clears every timer.
 */
export function useJobPoller(dm: DeviceManagementClient): Follow {
  const alive = useRef(true);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const gens = useRef(new Map<string, number>());
  /** Follows that gave up with the job still open; read again when the page is shown (Issue #526). */
  const spent = useRef(new Map<string, { job: DmJob; onJob: OnJob }>());
  useEffect(() => {
    // Set on every mount: StrictMode mounts, cleans up and mounts again.
    alive.current = true;
    const pending = timers.current;
    const given = spent.current;
    return () => {
      alive.current = false;
      for (const t of pending) clearTimeout(t);
      pending.clear();
      given.clear();
    };
  }, []);
  const run = useCallback(
    async (key: string, first: DmJob, onJob: OnJob, readNow: boolean) => {
      const mine = (gens.current.get(key) ?? 0) + 1;
      gens.current.set(key, mine);
      spent.current.delete(key);
      const current = () => alive.current && gens.current.get(key) === mine;
      const giveUp = (job: DmJob) => {
        spent.current.set(key, { job, onJob });
        onJob(job, true);
      };
      const startedAt = Date.now();
      const limitMs = jobPollLimitMs(first, startedAt);
      let job = first;
      let wait = !readNow;
      while (!isTerminal(job)) {
        if (wait) {
          if (Date.now() - startedAt >= limitMs) {
            giveUp(job);
            return;
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              timers.current.delete(t);
              resolve();
            }, jobPollDelayMs(job, Date.now() - startedAt));
            timers.current.add(t);
          });
          if (!current()) return;
        }
        wait = true;
        try {
          job = await dm.getJob(job.id);
        } catch {
          if (current()) giveUp(job);
          return;
        }
        if (!current()) return;
        onJob(job, false);
      }
    },
    [dm],
  );
  // A page shown again reads each job whose follow gave up, and follows it on if it is still open.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const given = [...spent.current.entries()];
      spent.current.clear();
      for (const [key, { job, onJob }] of given) void run(key, job, onJob, true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [run]);
  return useCallback((key, first, onJob) => run(key, first, onJob, false), [run]);
}

/** A job's result: only what the contract types, never an untyped member or a raw blob. */
function Result({ job, spec }: { job: DmJob; spec: ReadSpec }) {
  const r = shownResult(job, spec.kind);
  if (r.kind === 'withheld') return <p className="state-body">The result is withheld: you no longer hold the right to this device.</p>;
  if (r.kind === 'other_kind') return <p className="state-body">The job carries a result of another kind; it is not shown.</p>;
  if (r.kind === 'none') return job.state === 'succeeded' ? <p className="state-body">The job succeeded and carries no result.</p> : null;
  return (
    <div className="fleet-result">
      <p className="state-body">Result of {at(r.at)}, as the device reported it.</p>
      {r.lines !== null && r.lines.length > 0 && (
        <ol className="fleet-log" aria-label={`${spec.title} lines`}>
          {r.lines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ol>
      )}
      {r.lines !== null && r.lines.length === 0 && r.dropped === 0 && <p className="state-body">The device sent no lines.</p>}
      {r.dropped > 0 && (
        <p className="state-body">
          {r.dropped} {r.dropped === 1 ? 'line does' : 'lines do'} not fit the contract and {r.dropped === 1 ? 'is' : 'are'} not shown.
        </p>
      )}
      {r.untyped > 0 && (
        <p className="state-body">
          The result holds {r.untyped} more {r.untyped === 1 ? 'field' : 'fields'} that the contract does not define; the Reader does not show
          {r.untyped === 1 ? ' it' : ' them'}.
        </p>
      )}
      {r.lines === null && r.untyped === 0 && <p className="state-body">The result holds nothing beyond its kind.</p>}
    </div>
  );
}

type ReadState =
  | { status: 'idle' }
  | { status: 'sending'; key: string }
  /** The POST's outcome is not known: the same key again is the same job. */
  | { status: 'ambiguous'; key: string }
  | { status: 'refused'; title: string; message: string; requestId: string | null }
  | { status: 'unsupported'; message: string }
  | { status: 'not_served' }
  | { status: 'failed'; message: string; requestId: string | null }
  | { status: 'job'; job: DmJob; stale: boolean };

/** One read (health, diagnostics or log): offered or not, started once per press, followed as a job. */
function ReadPanel({
  spec,
  offer,
  dm,
  deviceId,
  seed,
  follow,
  onStarted,
  onJob,
  online,
}: {
  spec: ReadSpec;
  offer: Offer;
  dm: DeviceManagementClient;
  deviceId: string;
  /** The newest job of this read in the device's history, shown until a new read starts. */
  seed: DmJob | null;
  follow: Follow;
  onStarted: () => void;
  /** Every state this panel learns of a job, so that the job history shows it too. */
  onJob: (job: DmJob) => void;
  online: boolean;
}) {
  const [read, setRead] = useState<ReadState>({ status: 'idle' });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const track = useCallback(
    (job: DmJob) => {
      setRead({ status: 'job', job, stale: false });
      void follow(spec.kind, job, (j, stale) => {
        onJob(j);
        if (alive.current) setRead({ status: 'job', job: j, stale });
      });
    },
    [follow, spec.kind, onJob],
  );

  // The last read of the history, once, while nothing newer was started here.
  const seeded = useRef(false);
  const idle = read.status === 'idle';
  useEffect(() => {
    if (seeded.current || !seed || !idle || offer.kind !== 'available') return;
    seeded.current = true;
    const same = (j: DmJob, stale: boolean) => (now: ReadState): ReadState =>
      now.status === 'job' && now.job.id === seed.id ? { status: 'job', job: j, stale } : now;
    setRead({ status: 'job', job: seed, stale: false });
    if (!isTerminal(seed)) {
      void follow(spec.kind, seed, (j, stale) => {
        onJob(j);
        if (alive.current) setRead(same(j, stale));
      });
    } else if (seed.result === undefined && !seed.result_withheld) {
      // A listed job that ended with no result in the list: its result is read with the job.
      dm.getJob(seed.id).then(
        (j) => {
          onJob(j);
          if (alive.current) setRead(same(j, false));
        },
        () => {},
      );
    }
  }, [seed, idle, offer.kind, dm, follow, spec.kind, onJob]);

  const send = useCallback(
    (key: string) => {
      seeded.current = true;
      setRead({ status: 'sending', key });
      dm.startRead(deviceId, spec.operation, key).then(
        ({ result }) => {
          if (!alive.current) return;
          onJob(result.job);
          track(result.job);
          onStarted();
        },
        (e: unknown) => {
          if (!alive.current) return;
          if (e instanceof AmbiguousSendError) setRead({ status: 'ambiguous', key });
          else if (isNotServed(e)) setRead({ status: 'not_served' });
          else if (isUnsupported(e)) setRead({ status: 'unsupported', message: errorText(e).message });
          else {
            const refusal = refusalOf(e);
            if (refusal) setRead({ status: 'refused', ...refusal });
            else setRead({ status: 'failed', ...errorText(e) });
          }
        },
      );
    },
    [dm, deviceId, spec.operation, track, onStarted, onJob],
  );

  if (offer.kind !== 'available') return <OfferText offer={offer} noun={spec.noun} />;

  const start = (
    <button type="button" className="btn btn-small btn-secondary" onClick={() => send(newIdempotencyKey())} disabled={!online}>
      {spec.button}
    </button>
  );
  switch (read.status) {
    case 'idle':
      return start;
    case 'sending':
      return (
        <p className="state-body" role="status">
          Asking the device for its {spec.kind === 'logs' ? 'log' : spec.kind}…
        </p>
      );
    case 'ambiguous':
      return (
        <div className="notice" role="alert">
          <p>It is not known whether the Backend received the {spec.noun}.</p>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => send(read.key)} disabled={!online}>
            Check again
          </button>
        </div>
      );
    case 'refused':
      return <Forbidden title={read.title} body={`The Backend refused the ${spec.noun}: ${read.message}`} />;
    case 'unsupported':
      return <p className="state-body">The Backend answered that this device does not support a {spec.noun} ({read.message}). No job was made.</p>;
    case 'not_served':
      return <Unavailable title="Not served" body={`This Backend does not serve the ${spec.noun}.`} />;
    case 'failed':
      return (
        <ErrorState title={`Could not start the ${spec.noun}`} body={read.message} requestId={read.requestId}>
          {start}
        </ErrorState>
      );
    case 'job': {
      const { job, stale } = read;
      const done = isTerminal(job);
      return (
        <div className="fleet-read">
          <p className="state-body" role="status">
            {OPERATION_LABEL[job.operation]} {job.id}: {stateText(job)}
          </p>
          {!done && job.cancel_requested_at !== null && (
            <p className="state-body">A cancel was asked at {at(job.cancel_requested_at)}; the job moves only when the device confirms.</p>
          )}
          {!done && stale && (
            <>
              <p className="state-body">No answer came while the Reader waited. The outcome is not known yet.</p>
              <button type="button" className="btn btn-small btn-secondary" onClick={() => track(job)} disabled={!online}>
                Look again
              </button>
            </>
          )}
          <Result job={job} spec={spec} />
          {done && start}
        </div>
      );
    }
  }
}

type JobsLoad =
  | { status: 'loading' }
  | { status: 'ready'; jobs: DmJob[] }
  | { status: 'refused'; title: string; message: string; requestId: string | null }
  | { status: 'not_served' }
  | { status: 'error'; message: string; requestId: string | null };

type CancelState =
  | { phase: 'confirm' }
  | { phase: 'sending' }
  | { phase: 'done'; answer: 'at_once' | 'requested' }
  /** A 409 (or other refusal): the job is read again, and its state shown with the refusal. */
  | { phase: 'refused'; message: string; requestId: string | null; reread: 'pending' | 'done' | { message: string } }
  /** A 404: the Backend knows no such job of the caller's. Not a 409, and nothing to offer again. */
  | { phase: 'not_found'; message: string; requestId: string | null }
  | { phase: 'ambiguous'; lookFailed: string | null };

/** One job of the history, with its cancel while the contract still allows one. */
function JobItem({
  job,
  callerId,
  dm,
  follow,
  onJob,
  online,
}: {
  job: DmJob;
  callerId: string | null;
  dm: DeviceManagementClient;
  follow: Follow;
  onJob: (job: DmJob) => void;
  online: boolean;
}) {
  const [cancel, setCancel] = useState<CancelState | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // One POST per confirmation, however often the button is pressed before it goes away.
  const inFlight = useRef(false);
  const reread = (onFail: (message: string) => void, onDone: () => void) => {
    dm.getJob(job.id).then(
      (j) => {
        if (!alive.current) return;
        onJob(j);
        onDone();
      },
      (e: unknown) => alive.current && onFail(errorText(e).message),
    );
  };
  const doCancel = () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setCancel({ phase: 'sending' });
    dm.cancelJob(job.id).then(
      ({ answer, job: answered }) => {
        inFlight.current = false;
        if (!alive.current) return;
        setCancel({ phase: 'done', answer });
        onJob(answered);
        // A recorded cancel is not a cancelled job: follow it until the device confirms, or not.
        if (answer === 'requested') void follow(`cancel:${job.id}`, answered, (j) => alive.current && onJob(j));
      },
      (e: unknown) => {
        inFlight.current = false;
        if (!alive.current) return;
        if (e instanceof AmbiguousSendError) {
          setCancel({ phase: 'ambiguous', lookFailed: null });
          return;
        }
        const refusal = refusalOf(e);
        if (refusal?.reason === 'not_found') {
          setCancel({ phase: 'not_found', message: refusal.message, requestId: refusal.requestId });
          return;
        }
        // A refused cancel usually means the job moved on: read it again and show where it is.
        const { message, requestId } = errorText(e);
        setCancel({ phase: 'refused', message, requestId, reread: 'pending' });
        const set = (r: 'done' | { message: string }) =>
          setCancel((c) => (c?.phase === 'refused' ? { ...c, reread: r } : c));
        reread((m) => set({ message: m }), () => set('done'));
      },
    );
  };
  const lookAgain = () => {
    reread(
      (m) => setCancel({ phase: 'ambiguous', lookFailed: m }),
      () => setCancel(null),
    );
  };

  const offered = canCancel(job, callerId);
  const label = `${OPERATION_LABEL[job.operation]} ${job.id}`;
  return (
    <li>
      <span>
        <strong>{label}</strong> · {STATE_LABEL[job.state]}
      </span>
      <span className="fleet-meta">
        Asked {at(job.created_at)} · last changed {at(job.updated_at)}
        {!isTerminal(job) && ` · lapses ${at(job.expires_at)} if never sent`}
        {job.outcome && ` · ${job.outcome.reason}`}
      </span>
      {job.cancel_requested_at !== null && !isTerminal(job) && (
        <span className="state-body">Cancel asked at {at(job.cancel_requested_at)}; not cancelled until the device confirms.</span>
      )}
      {cancel?.phase === 'done' && cancel.answer === 'at_once' && <span className="state-body">The Backend answered: {stateText(job)}</span>}
      {cancel?.phase === 'done' && cancel.answer === 'requested' && (
        <span className="state-body">The Backend recorded the cancel; the device is to confirm. Now: {stateText(job)}</span>
      )}
      {cancel?.phase === 'refused' && (
        <span className="notice" role="alert">
          Cancel refused: {cancel.message}
          {cancel.requestId ? ` (request ID ${cancel.requestId})` : ''}
          {cancel.reread === 'pending' && '. Reading the job again…'}
          {cancel.reread === 'done' && `. The job now: ${stateText(job)}`}
          {typeof cancel.reread === 'object' && `. Could not read the job again (${cancel.reread.message}); its state above may be old.`}
        </span>
      )}
      {cancel?.phase === 'not_found' && (
        <span className="notice" role="alert">
          Cancel not found: the Backend knows no such job of yours ({cancel.message}
          {cancel.requestId ? `, request ID ${cancel.requestId}` : ''}).
        </span>
      )}
      {cancel?.phase === 'ambiguous' && (
        <span className="notice" role="alert">
          It is not known whether the cancel reached the Backend.{' '}
          {cancel.lookFailed && `Could not read the job: ${cancel.lookFailed}. `}
          <button type="button" className="btn btn-small btn-secondary" onClick={lookAgain} disabled={!online}>
            Look at the job
          </button>
        </span>
      )}
      {cancel?.phase === 'sending' && <span className="state-body">Asking the Backend to cancel…</span>}
      {offered && cancel?.phase === 'confirm' && (
        <div className="confirm" role="group" aria-label={`Confirm cancelling ${label}`}>
          <p>Cancel {label}? The Backend cancels it at once if it was not sent yet; an update already sent stops only when the device confirms.</p>
          <button type="button" className="btn btn-small btn-secondary" onClick={doCancel} disabled={!online}>
            Cancel the job
          </button>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => setCancel(null)}>
            Keep it
          </button>
        </div>
      )}
      {offered && (cancel === null || (cancel.phase === 'refused' && cancel.reread !== 'pending')) && (
        <button type="button" className="btn btn-small btn-secondary" onClick={() => setCancel({ phase: 'confirm' })} disabled={!online}>
          Cancel {job.id}
        </button>
      )}
    </li>
  );
}

function JobHistory({
  load,
  reload,
  callerId,
  dm,
  follow,
  onJob,
  online,
}: {
  load: JobsLoad;
  reload: () => void;
  callerId: string | null;
  dm: DeviceManagementClient;
  follow: Follow;
  onJob: (job: DmJob) => void;
  online: boolean;
}) {
  const again = (
    <button type="button" className="btn btn-small btn-secondary" onClick={reload} disabled={!online}>
      Read jobs again
    </button>
  );
  switch (load.status) {
    case 'loading':
      return online ? <Loading label="Loading the jobs" /> : <p className="state-body">You are offline. The jobs are read when you reconnect.</p>;
    case 'not_served':
      return <Unavailable title="Not served" body="This Backend does not serve the job history." />;
    case 'refused':
      return <Forbidden title={load.title} body={`The Backend refused the job history: ${load.message}`} />;
    case 'error':
      return (
        <ErrorState title="Could not read the jobs" body={load.message} requestId={load.requestId}>
          {again}
        </ErrorState>
      );
    case 'ready': {
      const jobs = newestFirst(load.jobs);
      return (
        <>
          <p className="state-body">The jobs you asked of this device, newest first. Another person&apos;s jobs are not listed.</p>
          {jobs.length === 0 ? (
            <p className="state-body">You have asked no job of this device.</p>
          ) : (
            <ul className="fleet-jobs" aria-label="Jobs">
              {jobs.map((j) => (
                <JobItem key={j.id} job={j} callerId={callerId} dm={dm} follow={follow} onJob={onJob} online={online} />
              ))}
            </ul>
          )}
          {again}
        </>
      );
    }
  }
}

type AuditLoad =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; entries: DmAuditEntry[]; more: 'idle' | 'loading' | 'end' | { message: string } }
  | { status: 'refused'; title: string; message: string; requestId: string | null }
  | { status: 'not_served' }
  | { status: 'error'; message: string; requestId: string | null };

function auditFailure(e: unknown): AuditLoad {
  if (isNotServed(e)) return { status: 'not_served' };
  const refusal = refusalOf(e);
  if (refusal) return { status: 'refused', ...refusal };
  return { status: 'error', ...errorText(e) };
}

/** The device's audit: ids only, read after a cursor (the last entry's id), in the Backend's order. */
function Audit({
  dm,
  deviceId,
  offer,
  online,
  refresh,
}: {
  dm: DeviceManagementClient;
  deviceId: string;
  offer: Offer;
  online: boolean;
  /** Changes on this page: each one reads the audit again, so that its entry shows. */
  refresh: number;
}) {
  const [load, setLoad] = useState<AuditLoad>({ status: 'idle' });
  const [attempt, setAttempt] = useState(0);
  const offered = offer.kind === 'available';
  // Read once (and again on Try again, or after a change on this page): a reconnect keeps the entries already read.
  const loaded = useRef(false);
  const readFor = useRef(refresh);
  useEffect(() => {
    if (readFor.current !== refresh) {
      readFor.current = refresh;
      loaded.current = false;
    }
    if (!offered || !online || loaded.current) return;
    let live = true;
    dm.readAudit({ deviceId }).then(
      (page) => {
        if (!live) return;
        loaded.current = true;
        setLoad({ status: 'ready', entries: page.entries, more: 'idle' });
      },
      (e: unknown) => live && setLoad(auditFailure(e)),
    );
    return () => {
      live = false;
    };
  }, [dm, deviceId, offered, online, attempt, refresh]);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const later = (entries: DmAuditEntry[]) => {
    const last = entries[entries.length - 1];
    setLoad({ status: 'ready', entries, more: 'loading' });
    dm.readAudit({ deviceId }, last?.id).then(
      (page) => {
        if (!alive.current) return;
        const seen = new Set(entries.map((e) => e.id));
        const fresh = page.entries.filter((e) => !seen.has(e.id));
        setLoad({ status: 'ready', entries: [...entries, ...fresh], more: fresh.length === 0 ? 'end' : 'idle' });
      },
      (e: unknown) => alive.current && setLoad({ status: 'ready', entries, more: { message: errorText(e).message } }),
    );
  };

  if (!offered) return <OfferText offer={offer} noun="audit read" />;
  switch (load.status) {
    case 'idle':
      return online ? <Loading label="Loading the audit" /> : <p className="state-body">You are offline. The audit is read when you reconnect.</p>;
    case 'loading':
      return <Loading label="Loading the audit" />;
    case 'not_served':
      return <Unavailable title="Not served" body="This Backend does not serve the audit." />;
    case 'refused':
      return <Forbidden title={load.title} body={`The Backend refused the audit: ${load.message}`} />;
    case 'error':
      return (
        <ErrorState title="Could not read the audit" body={load.message} requestId={load.requestId}>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => {
              setLoad({ status: 'loading' });
              setAttempt((n) => n + 1);
            }}
            disabled={!online}
          >
            Try again
          </button>
        </ErrorState>
      );
    case 'ready': {
      const { entries, more } = load;
      return (
        <>
          <p className="state-body">
            Who did what to this device, by ids: the audit holds no version, name or anything the device reported. A refused attempt is not
            an entry.
          </p>
          {entries.length === 0 ? (
            <p className="state-body">The audit has no entry for this device.</p>
          ) : (
            <ol className="fleet-audit" aria-label="Audit entries">
              {entries.map((e) => (
                <li key={e.id}>
                  <span>
                    <strong>{AUDIT_ACTION_TEXT[e.action] ?? e.action}</strong> · {at(e.at)} · by {e.actor_id}
                  </span>
                  <span className="fleet-meta">
                    {[`entry ${e.id}`, ...auditIds(e).map(([label, v]) => `${label} ${v}`)].join(' · ')}
                  </span>
                </li>
              ))}
            </ol>
          )}
          {more === 'end' && <p className="state-body">No later entries.</p>}
          {typeof more === 'object' && <p className="notice">Could not read later entries: {more.message}</p>}
          {more === 'loading' ? (
            <p className="state-body">Reading later entries…</p>
          ) : (
            <button type="button" className="btn btn-small btn-secondary" onClick={() => later(entries)} disabled={!online}>
              Read later entries
            </button>
          )}
        </>
      );
    }
  }
}

/**
 * The newer of two states of one job: a terminal state never changes, so it wins; else the one
 * changed later; on a tie, the one the page learned last.
 */
function newer(a: DmJob | undefined, b: DmJob): DmJob {
  if (!a) return b;
  if (isTerminal(a) !== isTerminal(b)) return isTerminal(a) ? a : b;
  return a.updated_at > b.updated_at ? a : b;
}

function jobsFailure(e: unknown): JobsLoad {
  if (isNotServed(e)) return { status: 'not_served' };
  const refusal = refusalOf(e);
  if (refusal) return { status: 'refused', ...refusal };
  return { status: 'error', ...errorText(e) };
}

function offersFailure(e: unknown): DeviceOffers {
  if (isNotServed(e)) return { status: 'not_served' };
  const refusal = refusalOf(e);
  if (refusal) return { status: 'refused', reason: refusal.reason, message: refusal.message, requestId: refusal.requestId };
  return { status: 'error', ...errorText(e) };
}

/**
 * The reads of one device page. `offers` comes from the capabilities the inventory was read with;
 * without them (the inventory read carries no per-device operations) the device's capabilities are
 * read once, when the page opens. Mount it keyed by device: leaving the device stops every poll.
 */
export function DeviceReads({
  dm,
  deviceId,
  offers: given,
  view = null,
  online,
  onChanged,
}: {
  dm: DeviceManagementClient;
  deviceId: string;
  offers: DeviceOffers | null;
  /** The device as the page read it, for the changes: its assignee, version, recovery and revision. */
  view?: DmDevice | null;
  online: boolean;
  /** A change was applied, or its job ended: the page reads the device again. */
  onChanged?: () => void;
}) {
  const follow = useJobPoller(dm);
  const [fetched, setFetched] = useState<DeviceOffers>({ status: 'loading' });
  const offers = given ?? fetched;
  const needOffers = given === null;
  const [capsAttempt, setCapsAttempt] = useState(0);
  // Read once the page is online; after an answer, again only on Try again.
  const capsAnswered = useRef(false);
  useEffect(() => {
    if (!needOffers || !online || capsAnswered.current) return;
    let live = true;
    dm.getCapabilities(deviceId).then(
      (caps) => {
        if (!live) return;
        capsAnswered.current = true;
        setFetched({
          status: 'ready',
          device: caps.devices.find((d) => d.device_id === deviceId) ?? null,
          features: caps.features,
          callerId: caps.caller.user_id,
        });
      },
      (e: unknown) => {
        if (!live) return;
        capsAnswered.current = true;
        setFetched(offersFailure(e));
      },
    );
    return () => {
      live = false;
    };
  }, [dm, deviceId, needOffers, online, capsAttempt]);
  const retryCaps = () => {
    capsAnswered.current = false;
    setFetched({ status: 'loading' });
    setCapsAttempt((n) => n + 1);
  };

  const [jobs, setJobs] = useState<JobsLoad>({ status: 'loading' });
  // The seeds are the history as first read; a read started here replaces its own.
  const [firstJobs, setFirstJobs] = useState<DmJob[] | null>(null);
  const [jobsAttempt, setJobsAttempt] = useState(0);
  /** The newest state the page learned of each job (from a follow, a start or a cancel). */
  const known = useRef(new Map<string, DmJob>());
  useEffect(() => {
    if (!online) return;
    let live = true;
    dm.listJobs(deviceId).then(
      (list) => {
        if (!live) return;
        // A list read before a followed job moved on must not put its older state back.
        const mine = list.jobs.filter((j) => j.device_id === deviceId).map((j) => newer(known.current.get(j.id), j));
        setJobs({ status: 'ready', jobs: mine });
        setFirstJobs((f) => f ?? mine);
      },
      (e: unknown) => live && setJobs(jobsFailure(e)),
    );
    return () => {
      live = false;
    };
  }, [dm, deviceId, online, jobsAttempt]);
  const reloadJobs = useCallback(() => setJobsAttempt((n) => n + 1), []);
  const onJob = useCallback(
    (job: DmJob) => {
      if (job.device_id !== deviceId) return;
      const best = newer(known.current.get(job.id), job);
      known.current.set(job.id, best);
      setJobs((l) => {
        if (l.status !== 'ready') return l;
        const listed = l.jobs.some((j) => j.id === job.id);
        return { status: 'ready', jobs: listed ? l.jobs.map((j) => (j.id === job.id ? newer(j, best) : j)) : [...l.jobs, best] };
      });
    },
    [deviceId],
  );

  // A change applied here, or its job's end: the audit and the page's device view are read again.
  const [changes, setChanges] = useState(0);
  const changed = useCallback(() => {
    setChanges((n) => n + 1);
    onChanged?.();
  }, [onChanged]);

  const seed = (kind: ReadKind) => (firstJobs ? lastOf(firstJobs, deviceId, READS[kind].operation) : null);
  const callerId = offers.status === 'ready' ? offers.callerId : null;

  const panel = (kind: ReadKind) => (
    <ReadPanel
      spec={READS[kind]}
      offer={offerOf(offers, READS[kind].operation, READS[kind].feature)}
      dm={dm}
      deviceId={deviceId}
      seed={seed(kind)}
      follow={follow}
      onStarted={reloadJobs}
      onJob={onJob}
      online={online}
    />
  );

  return (
    <>
      {!online && <p className="notice">You are offline. Reads start again when you reconnect.</p>}
      {needOffers && (offers.status === 'error' || offers.status === 'refused') && (
        <div className="notice" role="alert">
          <p>Could not learn what this device offers: {offers.message}</p>
          <button type="button" className="btn btn-small btn-secondary" onClick={retryCaps} disabled={!online}>
            Try again
          </button>
        </div>
      )}
      <Section id="fleet-health" title="Health">
        {panel('health')}
      </Section>
      <Section id="fleet-diagnostics" title="Diagnostics">
        {panel('diagnostics')}
      </Section>
      <DeviceChanges dm={dm} deviceId={deviceId} offers={offers} view={view} follow={follow} onJob={onJob} online={online} onChanged={changed} />
      <details className="fleet-later" aria-label="Log">
        <summary>Log</summary>
        <p className="state-body">The result of the last log read. It is one read, not a live tail.</p>
        {panel('logs')}
      </details>
      <Section id="fleet-jobs" title="Jobs">
        <JobHistory load={jobs} reload={reloadJobs} callerId={callerId} dm={dm} follow={follow} onJob={onJob} online={online} />
      </Section>
      <Section id="fleet-audit" title="Audit">
        <Audit dm={dm} deviceId={deviceId} offer={offerOf(offers, 'audit.read')} online={online} refresh={changes} />
      </Section>
    </>
  );
}
