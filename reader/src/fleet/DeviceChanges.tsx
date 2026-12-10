import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import {
  newIdempotencyKey,
  OFFER_TTL_MAX,
  type DeviceManagementClient,
  type DmApplyResult,
  type DmDevice,
  type DmJob,
  type DmPreview,
  type DmPreviewRequest,
  type DmRelease,
  type DmUpdateMethod,
} from '../api/deviceManagement';
import { Forbidden, Unavailable } from '../components/States';
import {
  changeFailure,
  isAccountId,
  normalizeAddress,
  offerRequest,
  type OfferTarget,
  needsRecovery,
  offeredReleases,
  phaseOf,
  previewIsStale,
  updateOutcome,
  type ChangeFailure,
} from './changes';
import { AssignmentOfferList, OFFER_LIFETIMES, offerPreview, pendingOffer, useAssignmentOffers, withdrawPreview } from './AssignmentOffers';
import { OfferText, Section } from './parts';
import { at, isTerminal, offerOf, OPERATION_LABEL, stateText, type DeviceOffers, type Offer } from './reads';

/*
 * The device page's changes: assign, unassign, offer the device or withdraw its offer, and a firmware update. Each is a preview that writes
 * nothing, then the person's explicit confirmation, then one apply under one Idempotency-Key, then
 * its job followed as the device reports it. A stale preview is shown as stale and offers a fresh
 * one; nothing is ever applied on its own. Each section's refusal is that section's alone.
 */

type OnJob = (job: DmJob, stale: boolean) => void;
type Follow = (key: string, first: DmJob, onJob: OnJob) => Promise<void>;

type Flow =
  | { s: 'idle' }
  | { s: 'previewing' }
  | { s: 'preview'; preview: DmPreview }
  | { s: 'applying'; preview: DmPreview; key: string }
  /** The apply's outcome is not known: the same key again is the first answer, never a second change. */
  | { s: 'apply_unknown'; preview: DmPreview; key: string }
  | { s: 'failed'; step: 'preview' | 'apply'; failure: ChangeFailure }
  | { s: 'job'; job: DmJob; stale: boolean; replayed: boolean }
  /** Applied with no job: the contract's answer for a change done at the apply itself. */
  | { s: 'applied'; replayed: boolean };

interface ChangeSpec {
  /** The follow key, and the base of the controls' names. */
  key: string;
  /** "assignment", "unassignment", "update". */
  noun: string;
}

/**
 * One change, from its preview to its job. `request` is what the form holds now (null while it
 * is not a valid request); `blocked` says why no new change is offered (the outcome of the last one
 * stays shown).
 */
function ChangeFlow({
  spec,
  request,
  blocked,
  form,
  dm,
  deviceId,
  follow,
  onJob,
  onApplied,
  online,
  latestRev,
  previewDetails,
  jobDetails,
}: {
  spec: ChangeSpec;
  request: DmPreviewRequest | null;
  blocked: ReactNode | null;
  form: ReactNode;
  dm: DeviceManagementClient;
  deviceId: string;
  follow: Follow;
  onJob: (job: DmJob) => void;
  onApplied: (result: DmApplyResult) => void;
  online: boolean;
  latestRev: number | null;
  previewDetails: (p: DmPreview) => ReactNode;
  jobDetails: (job: DmJob) => ReactNode;
}) {
  const [flow, setFlow] = useState<Flow>({ s: 'idle' });
  /** The request the last preview was made for: a fresh preview asks for the same change. */
  const asked = useRef<DmPreviewRequest | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // One request at a time, however often a button is pressed before it goes away.
  const inFlight = useRef(false);

  const track = useCallback(
    (job: DmJob, replayed: boolean) => {
      setFlow({ s: 'job', job, stale: false, replayed });
      void follow(`change:${spec.key}`, job, (j, stale) => {
        onJob(j);
        if (alive.current) setFlow((f) => (f.s === 'job' && f.job.id === j.id ? { ...f, job: j, stale } : f));
      });
    },
    [follow, onJob, spec.key],
  );

  const preview = (req: DmPreviewRequest) => {
    if (inFlight.current) return;
    inFlight.current = true;
    asked.current = req;
    setFlow({ s: 'previewing' });
    dm.previewOperation(deviceId, req).then(
      (p) => {
        inFlight.current = false;
        if (alive.current) setFlow({ s: 'preview', preview: p });
      },
      (e: unknown) => {
        inFlight.current = false;
        if (alive.current) setFlow({ s: 'failed', step: 'preview', failure: changeFailure(e) });
      },
    );
  };

  /** The confirmed apply: one POST under `key`; "Check again" sends the same key. */
  const apply = (p: DmPreview, key: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setFlow({ s: 'applying', preview: p, key });
    dm.applyPreview(p.preview_id, p.confirm_token, key).then(
      ({ replayed, result }) => {
        inFlight.current = false;
        onApplied(result);
        if (result.job) {
          onJob(result.job);
          if (alive.current) track(result.job, replayed);
        } else if (alive.current) setFlow({ s: 'applied', replayed });
      },
      (e: unknown) => {
        inFlight.current = false;
        if (!alive.current) return;
        const failure = changeFailure(e);
        if (failure.kind === 'ambiguous') setFlow({ s: 'apply_unknown', preview: p, key });
        else setFlow({ s: 'failed', step: 'apply', failure });
      },
    );
  };

  const fresh = (
    <button type="button" className="btn btn-small btn-secondary" onClick={() => asked.current && preview(asked.current)} disabled={!online}>
      Make a fresh preview
    </button>
  );
  const start =
    blocked ?? (
      <div className="fleet-change-form">
        {form}
        <button type="button" className="btn btn-small" onClick={() => request && preview(request)} disabled={!online || request === null}>
          Preview the {spec.noun}
        </button>
      </div>
    );
  const discard = (
    <button type="button" className="btn btn-small btn-secondary" onClick={() => setFlow({ s: 'idle' })}>
      Discard
    </button>
  );

  switch (flow.s) {
    case 'idle':
      return start;
    case 'previewing':
      return (
        <p className="state-body" role="status">
          Asking the Backend for a preview of the {spec.noun}…
        </p>
      );
    case 'preview': {
      const p = flow.preview;
      const details = (
        <div className="fleet-preview" aria-label={`Preview of the ${spec.noun}`} role="group">
          <p className="state-body">
            Preview {p.preview_id} for device revision {p.device_rev}; it lapses at {at(p.expires_at)}. A preview changes nothing.
          </p>
          {previewDetails(p)}
        </div>
      );
      if (previewIsStale(p, latestRev)) {
        return (
          <div className="notice" role="alert">
            <p>
              This preview is stale: the device changed since it was made (revision {p.device_rev}, now {latestRev}). Nothing was applied.
            </p>
            {fresh}
            {discard}
          </div>
        );
      }
      return (
        <>
          {details}
          <div className="confirm" role="group" aria-label={`Confirm the ${spec.noun}`}>
            <p>Apply this {spec.noun}? It is done once, exactly as the preview shows.</p>
            <button type="button" className="btn btn-small" onClick={() => apply(p, newIdempotencyKey())} disabled={!online}>
              Apply the {spec.noun}
            </button>
            {discard}
          </div>
        </>
      );
    }
    case 'applying':
      return (
        <p className="state-body" role="status">
          Applying the {spec.noun}…
        </p>
      );
    case 'apply_unknown':
      return (
        <div className="notice" role="alert">
          <p>It is not known whether the Backend applied the {spec.noun}. Checking again sends the same request, which the Backend answers once.</p>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => apply(flow.preview, flow.key)} disabled={!online}>
            Check again
          </button>
        </div>
      );
    case 'failed':
      return <FailureText failure={flow.failure} step={flow.step} noun={spec.noun} fresh={fresh} again={start} discard={discard} />;
    case 'job': {
      const { job, stale } = flow;
      const done = isTerminal(job);
      return (
        <>
          <div className="fleet-read">
            {flow.replayed && <p className="state-body">The Backend had applied this already; this is its first answer.</p>}
            <p className="state-body" role="status">
              {OPERATION_LABEL[job.operation]} {job.id}: {stateText(job)}
            </p>
            {jobDetails(job)}
            {!done && stale && (
              <>
                <p className="state-body">No answer came while the Reader waited. The outcome is not known yet.</p>
                <button type="button" className="btn btn-small btn-secondary" onClick={() => track(job, flow.replayed)} disabled={!online}>
                  Look again
                </button>
              </>
            )}
          </div>
          {done && start}
        </>
      );
    }
    case 'applied':
      return (
        <>
          <div className="fleet-read">
            {flow.replayed && <p className="state-body">The Backend had applied this already; this is its first answer.</p>}
            <p className="state-body" role="status">
              Applied. The Backend made this change when it was applied; there is no job to follow.
            </p>
          </div>
          {start}
        </>
      );
  }
}

/** A preview or an apply that did not go through, in its own section, with its request id. */
function FailureText({
  failure,
  step,
  noun,
  fresh,
  again,
  discard,
}: {
  failure: ChangeFailure;
  step: 'preview' | 'apply';
  noun: string;
  fresh: ReactNode;
  again: ReactNode;
  discard: ReactNode;
}) {
  const what = step === 'preview' ? `the preview of the ${noun}` : `the ${noun}`;
  switch (failure.kind) {
    case 'stale':
      return (
        <div className="notice" role="alert">
          <p>
            The preview is stale ({failure.code}): {failure.message}
            {failure.requestId ? ` (request ID ${failure.requestId})` : ''}. Nothing was applied.
          </p>
          {fresh}
          {discard}
        </div>
      );
    case 'not_served':
      return (
        <>
          <Unavailable title="Not served" body={`This Backend does not serve ${what}.`} />
          {discard}
        </>
      );
    case 'ambiguous':
      // Only a preview gets here: it writes nothing, so asking again is safe.
      return (
        <div className="notice" role="alert">
          <p>It is not known whether the Backend answered {what}. A preview changes nothing; ask again.</p>
          {again}
        </div>
      );
    case 'refused':
      return (
        <>
          <Forbidden
            title={failure.title}
            body={`The Backend refused ${what} (${failure.code}): ${failure.message}${failure.requestId ? ` (request ID ${failure.requestId})` : ''}. Nothing was changed.`}
          />
          {again}
        </>
      );
    case 'failed':
      return (
        <div className="notice" role="alert">
          <p>
            Could not make {what}: {failure.message}
            {failure.requestId ? ` (request ID ${failure.requestId})` : ''}.
          </p>
          {again}
        </div>
      );
  }
}

/** A labelled value of a preview. */
function Item({ label, value }: { label: string; value: string }) {
  return (
    <li>
      <span>{label}</span> <span>{value}</span>
    </li>
  );
}

const who = (id: string | null | undefined) => (id === null || id === undefined ? 'Nobody' : id);

function assignmentPreview(p: DmPreview): ReactNode {
  const c = p.change;
  const revoked = c.authorization_revoked_for ?? [];
  return (
    <ul className="cap-list" aria-label="What changes">
      <Item label="Assigned now" value={who(c.assigned_user_before)} />
      <Item label="Assigned after" value={who(c.assigned_user_after)} />
      <Item label="Access revoked for" value={revoked.length ? revoked.join(', ') : 'Nobody'} />
      <Item
        label="Device-side step"
        value={c.identity_job ? 'A job gives the device its identity; the Backend applies the change at once' : 'None named by the preview'}
      />
    </ul>
  );
}

function updatePreview(p: DmPreview): ReactNode {
  const c = p.change;
  return (
    <ul className="cap-list" aria-label="What changes">
      <Item label="Current version" value={c.current_version ?? 'Not named'} />
      <Item label="Target version" value={c.target_version ?? 'Not named'} />
      <Item label="Release" value={c.release_id ?? 'Not named'} />
      <Item label="Method" value={c.method ?? 'Not named'} />
      <Item label="Route" value={c.route === 'hold' ? 'A held connection' : c.route === 'broker' ? 'The broker' : 'Not named'} />
    </ul>
  );
}

function identityJob(job: DmJob): ReactNode {
  return (
    <p className="state-body">
      The {job.operation === 'device.assign' ? 'assignment' : 'unassignment'} is in force in the Backend; this job is the device-side step
      (its identity) and ends when the device answers.
    </p>
  );
}

function updateJob(job: DmJob): ReactNode {
  const phase = phaseOf(job);
  return (
    <>
      <p className="state-body">Phase: {phase ?? 'none reported yet'}</p>
      <p className="state-body">{updateOutcome(job)}</p>
    </>
  );
}

type Releases =
  | { s: 'idle' }
  | { s: 'loading' }
  | { s: 'ready'; current: string | null; offered: DmRelease[]; notOffered: number }
  | { s: 'failed'; failure: ChangeFailure };

/** The releases to choose from: asked for on request, the downgrades left out. */
function ReleasePicker({
  dm,
  deviceId,
  online,
  downgradeReason,
  chosen,
  setChosen,
  method,
  setMethod,
}: {
  dm: DeviceManagementClient;
  deviceId: string;
  online: boolean;
  downgradeReason: string | null;
  chosen: DmRelease | null;
  setChosen: (r: DmRelease | null) => void;
  method: DmUpdateMethod | '';
  setMethod: (m: DmUpdateMethod | '') => void;
}) {
  const [rel, setRel] = useState<Releases>({ s: 'idle' });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const name = useId();
  const load = () => {
    setRel({ s: 'loading' });
    setChosen(null);
    dm.listReleases(deviceId).then(
      (list) => alive.current && setRel({ s: 'ready', current: list.current_version, ...offeredReleases(list) }),
      (e: unknown) => alive.current && setRel({ s: 'failed', failure: changeFailure(e) }),
    );
  };
  const show = (
    <button type="button" className="btn btn-small btn-secondary" onClick={load} disabled={!online}>
      {rel.s === 'idle' ? 'Show the releases' : 'Read the releases again'}
    </button>
  );
  switch (rel.s) {
    case 'idle':
      return show;
    case 'loading':
      return (
        <p className="state-body" role="status">
          Reading the releases…
        </p>
      );
    case 'failed': {
      const f = rel.failure;
      const text =
        f.kind === 'not_served'
          ? 'This Backend does not serve the releases.'
          : f.kind === 'refused' || f.kind === 'stale' || f.kind === 'failed'
            ? `${f.kind === 'refused' ? `${f.title} (${f.code})` : 'Failed'}: ${f.message}${f.requestId ? ` (request ID ${f.requestId})` : ''}`
            : 'It is not known whether the Backend answered.';
      return (
        <div className="notice" role="alert">
          <p>Could not read the releases. {text}</p>
          {show}
        </div>
      );
    }
    case 'ready':
      return (
        <div className="fleet-releases">
          {rel.current === null ? (
            <p className="state-body">The device never reported the version it runs, so no release can be shown to be newer, and none is offered.</p>
          ) : (
            <p className="state-body">The device runs {rel.current}. Only a published release newer than that is offered.</p>
          )}
          {rel.current === null ? null : rel.offered.length === 0 ? (
            <p className="state-body">No newer published release is built for this device.</p>
          ) : (
            <fieldset>
              <legend>Release</legend>
              {rel.offered.map((r) => (
                <label key={r.release_id} className="fleet-release">
                  <input
                    type="radio"
                    name={name}
                    value={r.release_id}
                    checked={chosen?.release_id === r.release_id}
                    onChange={() => {
                      setChosen(r);
                      setMethod('');
                    }}
                  />{' '}
                  {r.version} ({r.release_id}; {r.methods.join(', ')})
                </label>
              ))}
            </fieldset>
          )}
          {rel.current !== null && rel.notOffered > 0 && (
            <p className="state-body">
              {rel.notOffered} {rel.notOffered === 1 ? 'release is' : 'releases are'} not offered: the one the device runs, or an older one.
              {downgradeReason ? ` ${downgradeReason}` : ' Installing an older release is not enabled.'}
            </p>
          )}
          {chosen && (
            <label className="fleet-method">
              Method{' '}
              <select value={method} onChange={(e) => setMethod(e.target.value as DmUpdateMethod | '')}>
                <option value="">The Backend chooses</option>
                {chosen.methods.map((m) => (
                  <option key={m} value={m}>
                    {m === 'ota' ? 'Over the air (ota)' : 'Serial DFU (serial_dfu)'}
                  </option>
                ))}
              </select>
            </label>
          )}
          {show}
        </div>
      );
  }
}

/**
 * The changes of one device page: Assignment and Firmware update. Mount it keyed by device, inside
 * the page's reads, so that its jobs reach the page's job history and leaving the page stops them.
 */
export function DeviceChanges({
  dm,
  deviceId,
  offers,
  view,
  follow,
  onJob,
  online,
  onChanged,
}: {
  dm: DeviceManagementClient;
  deviceId: string;
  offers: DeviceOffers;
  view: DmDevice | null;
  follow: Follow;
  onJob: (job: DmJob) => void;
  online: boolean;
  /** A change was applied, or its job ended: the page reads the device and the audit again. */
  onChanged: () => void;
}) {
  // The revision an apply answered with: a preview older than it is stale before the device is read again.
  const [appliedRev, setAppliedRev] = useState<number | null>(null);
  const latestRev = Math.max(view?.device_rev ?? -1, appliedRev ?? -1);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // The device's assignment offers are read again after every apply: an offer, a withdrawal and an
  // unassignment all change what can be offered.
  const [offerTick, setOfferTick] = useState(0);
  const onApplied = useCallback(
    (r: DmApplyResult) => {
      if (alive.current) {
        setAppliedRev((n) => Math.max(n ?? -1, r.device_rev));
        setOfferTick((n) => n + 1);
      }
      onChanged();
    },
    [onChanged],
  );
  // When a change's job ends the page reads the device again (its version, assignee and recovery)
  // and the audit; an ended update also clears the release chosen for it, which may be no newer now.
  const [lastUpdate, setLastUpdate] = useState<DmJob | null>(null);
  const [chosen, setChosen] = useState<DmRelease | null>(null);
  const [method, setMethod] = useState<DmUpdateMethod | ''>('');
  const onChangeJob = useCallback(
    (job: DmJob) => {
      onJob(job);
      const ended = isTerminal(job);
      if (job.operation === 'firmware.update' && alive.current) {
        setLastUpdate((j) => (j && j.id === job.id && isTerminal(j) ? j : job));
        if (ended) {
          setChosen(null);
          setMethod('');
        }
      }
      if (ended) onChanged();
    },
    [onJob, onChanged],
  );

  const shared = { dm, deviceId, follow, onJob: onChangeJob, onApplied, online, latestRev: latestRev < 0 ? null : latestRev };
  const callerId = offers.status === 'ready' ? offers.callerId : null;

  // Assignment
  const assignOffer = offerOf(offers, 'device.assign', 'assignment');
  const unassignOffer = offerOf(offers, 'device.unassign', 'assignment');
  const assignee = view ? view.assigned_user_id : undefined;
  // Neither change is offered while the assignee is not known: the page cannot say what it changes.
  const unknownAssignee = <p className="state-body">No change of assignment is offered while the assignee is not known.</p>;
  const [account, setAccount] = useState('');
  const typed = account.trim();
  const valid = isAccountId(typed);

  // Assignment offers (dm-offer): the device is offered and the person accepts it in their own Reader.
  const makeOffer = offerOf(offers, 'device.offer', 'assignment');
  const withdrawOffer = offerOf(offers, 'device.offer_withdraw', 'assignment');
  const listOffers = offerOf(offers, 'offers.list', 'assignment');
  const assignmentOffers = useAssignmentOffers(dm, deviceId, listOffers.kind === 'available', offerTick);
  const pending = pendingOffer(assignmentOffers);
  const [offerAccount, setOfferAccount] = useState('');
  const [offerTarget, setOfferTarget] = useState<OfferTarget>('account');
  const offerTyped = offerAccount.trim();
  const offerValid = offerTarget === 'address' ? normalizeAddress(offerTyped) !== null : isAccountId(offerTyped);
  const [lifetime, setLifetime] = useState<number>(OFFER_TTL_MAX);
  // Offers are shown only on a Backend that offers making or reading them for this device.
  const offersShown = makeOffer.kind === 'available' || listOffers.kind === 'available';

  // Firmware update
  const updateOffer = offerOf(offers, 'firmware.update', 'firmware_update');
  const releasesOffer = offerOf(offers, 'releases.list');
  const recovery = needsRecovery(view, offers.status === 'ready' ? offers.device?.needs_recovery : undefined, lastUpdate);
  const downgrade = offers.status === 'ready' ? offers.features.find((f) => f.name === 'downgrade') : undefined;
  const downgradeReason = downgrade && downgrade.state !== 'available' ? (downgrade.reason ?? null) : null;
  const openUpdate = view?.update && !(lastUpdate && lastUpdate.id === view.update.job_id) ? view.update : null;

  const updateBlocked: ReactNode | null = recovery ? (
    <p className="notice" role="alert">
      No update is offered: the device needs a recovery (a UF2 copy), and must say hello again first.
    </p>
  ) : openUpdate ? (
    <p className="state-body">
      An update is open on this device (job {openUpdate.job_id}, phase {openUpdate.phase}). Only one update runs at a time.
    </p>
  ) : releasesOffer.kind !== 'available' ? (
    <OfferText offer={releasesOffer as Exclude<Offer, { kind: 'available' }>} noun="list of releases" />
  ) : null;

  return (
    <>
      <Section id="fleet-assignment" title="Assignment">
        <p className="state-body">
          {assignee === undefined
            ? 'Who the device is assigned to is not known: the device could not be read.'
            : `Assigned to: ${who(assignee)}.`}
        </p>
        <h4>Assign</h4>
        {assignOffer.kind !== 'available' ? (
          <OfferText offer={assignOffer} noun="assignment" />
        ) : (
          <ChangeFlow
            spec={{ key: 'assign', noun: 'assignment' }}
            request={valid ? { operation: 'device.assign', user_id: typed } : null}
            blocked={
              assignee === undefined ? (
                unknownAssignee
              ) : typeof assignee === 'string' ? (
                <p className="state-body">The device is assigned to {assignee}. To give it to another account, unassign it first.</p>
              ) : null
            }
            form={
              <>
                <label className="fleet-field">
                  Account id
                  <input type="text" value={account} onChange={(e) => setAccount(e.target.value)} autoComplete="off" spellCheck={false} />
                </label>
                <p className="state-body">
                  This version of the device management contract lists no accounts of a fleet, so the account id is typed: the id of an
                  owner or member of this fleet{callerId ? ` (yours is ${callerId})` : ''}.
                </p>
                {typed !== '' && !valid && (
                  <p className="notice" role="alert">
                    An account id is 1 to 64 letters, digits, dots, hyphens or underscores.
                  </p>
                )}
              </>
            }
            previewDetails={assignmentPreview}
            jobDetails={identityJob}
            {...shared}
          />
        )}
        <h4>Unassign</h4>
        {unassignOffer.kind !== 'available' ? (
          <OfferText offer={unassignOffer} noun="unassignment" />
        ) : (
          <ChangeFlow
            spec={{ key: 'unassign', noun: 'unassignment' }}
            request={{ operation: 'device.unassign' }}
            blocked={
              typeof assignee !== 'string' ? (
                assignee === null ? (
                  <p className="state-body">The device is assigned to nobody: there is nothing to unassign.</p>
                ) : (
                  unknownAssignee
                )
              ) : null
            }
            form={null}
            previewDetails={assignmentPreview}
            jobDetails={identityJob}
            {...shared}
          />
        )}
        {offersShown && (
          <>
            <h4>Offer</h4>
            <p className="state-body">
              An offer lets the person choose: they accept or decline it in their own Reader, and the device is theirs only when they accept.
            </p>
            {makeOffer.kind !== 'available' ? (
              <OfferText offer={makeOffer} noun="offer" />
            ) : (
              <ChangeFlow
                spec={{ key: 'offer', noun: 'offer' }}
                request={offerRequest(offerTarget, offerAccount, lifetime)}
                blocked={
                  assignee === undefined ? (
                    unknownAssignee
                  ) : typeof assignee === 'string' ? (
                    <p className="state-body">The device is assigned to {assignee}. To offer it to another account, unassign it first.</p>
                  ) : null
                }
                form={
                  <>
                    <label className="fleet-field">
                      Offer to
                      <select value={offerTarget} onChange={(e) => setOfferTarget(e.target.value as OfferTarget)}>
                        <option value="account">An account of this fleet</option>
                        <option value="address">An email address</option>
                      </select>
                    </label>
                    <label className="fleet-field">
                      {offerTarget === 'address' ? 'Offer to email address' : 'Offer to account id'}
                      <input type="text" value={offerAccount} onChange={(e) => setOfferAccount(e.target.value)} autoComplete="off" spellCheck={false} />
                    </label>
                    <label className="fleet-field">
                      The offer lasts
                      <select value={lifetime} onChange={(e) => setLifetime(Number(e.target.value))}>
                        {OFFER_LIFETIMES.map((l) => (
                          <option key={l.seconds} value={l.seconds}>
                            {l.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <p className="state-body">
                      {offerTarget === 'address'
                        ? 'If this address has no account yet, an invitation is sent with the offer. The person does not need to be in this fleet: they join it when they accept.'
                        : 'The id of an owner or member of this fleet.'}{' '}
                      A device has one pending offer at most: a new offer withdraws the pending one.
                    </p>
                    {offerTyped !== '' && !offerValid && (
                      <p className="notice" role="alert">
                        {offerTarget === 'address'
                          ? 'An email address is a name, an at sign and a domain, with no spaces, and at most 254 characters.'
                          : 'An account id is 1 to 64 letters, digits, dots, hyphens or underscores.'}
                      </p>
                    )}
                  </>
                }
                previewDetails={offerPreview}
                jobDetails={identityJob}
                {...shared}
              />
            )}
            <h4>Offers of this device</h4>
            {listOffers.kind !== 'available' ? (
              <OfferText offer={listOffers} noun="list of offers" />
            ) : (
              <AssignmentOfferList load={assignmentOffers} />
            )}
            <h4>Withdraw the pending offer</h4>
            {withdrawOffer.kind !== 'available' ? (
              <OfferText offer={withdrawOffer} noun="withdrawal of an offer" />
            ) : (
              <ChangeFlow
                spec={{ key: 'offer-withdraw', noun: 'withdrawal' }}
                request={pending ? { operation: 'device.offer_withdraw', offer_id: pending.id } : null}
                blocked={
                  pending ? null : assignmentOffers.status === 'ready' ? (
                    <p className="state-body">No offer of this device is pending: there is nothing to withdraw.</p>
                  ) : (
                    <p className="state-body">No withdrawal is offered while the device's offers are not known.</p>
                  )
                }
                form={<p className="state-body">Withdraws {pending ? `${pending.id}, to ${pending.offered_to ?? pending.account_id}` : 'the pending offer'}.</p>}
                previewDetails={withdrawPreview}
                jobDetails={identityJob}
                {...shared}
              />
            )}
          </>
        )}
      </Section>
      <Section id="fleet-update" title="Firmware update">
        {updateOffer.kind !== 'available' ? (
          <OfferText offer={updateOffer} noun="firmware update" />
        ) : (
          <ChangeFlow
            spec={{ key: 'update', noun: 'update' }}
            request={chosen ? { operation: 'firmware.update', release_id: chosen.release_id, ...(method ? { method } : {}) } : null}
            blocked={updateBlocked}
            form={
              <ReleasePicker
                dm={dm}
                deviceId={deviceId}
                online={online}
                downgradeReason={downgradeReason}
                chosen={chosen}
                setChosen={setChosen}
                method={method}
                setMethod={setMethod}
              />
            }
            previewDetails={updatePreview}
            jobDetails={updateJob}
            {...shared}
          />
        )}
      </Section>
    </>
  );
}
