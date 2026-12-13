import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DmNotServedError, newIdempotencyKey, type DeviceManagementClient, type DmCapabilities, type DmJob } from '../api/deviceManagement';
import { useAuth } from '../auth/AuthContext';
import { errorText } from '../devices/errorText';
import { changeFailure, type ChangeFailure } from './changes';
import {
  confirmVerdict,
  createBody,
  detectTransports,
  ENDING_CODES,
  enrolOffer,
  jobVerdict,
  offeredTransports,
  publicOf,
  SecretBox,
  useEnrolDriver,
  utf8Bytes,
  wifiProblem,
  wifiStepFor,
  type EnrolConnectivity,
  type EnrolDeviceSession,
  type EnrolRole,
  type EnrolTransport,
  type EnrolWifiFields,
  type EnrolWifiStep,
  type PublicEnrolment,
} from './enrol';
import { isAccountId } from './changes';
import { Section } from './parts';
import { ApiError } from '../api/client';

/*
 * Add Device, for the selected fleet: the Fleet Owner opens an enrolment (createEnrolment), and
 * the Reader then runs the device's side over a direct connection (bind, write, confirm). The
 * contract gives createEnrolment no Idempotency-Key, so a press is one request, guarded against a
 * double press, and an unknown outcome is checked by reading the caller's jobs, never by sending
 * it again. A device is shown as added only when the Backend says so. The enrolment's secrets are
 * held in a SecretBox, never rendered, and emptied when the flow ends or the component goes.
 *
 * The person's own Wi-Fi: after the device's hello, and only for a board whose settings schema lists
 * Wi-Fi, the flow pauses for an optional network name and password, written to the device before the
 * Backend's steps. The password field is not tied to React state (only its length is kept, for the
 * limit): it is read once on "Continue with this Wi-Fi", moved into the SecretBox and the field
 * emptied, and it is never rendered back, logged, put in a message, the URL or storage, nor sent to
 * the Backend. A board without Wi-Fi is not asked: a Wi-Fi key it lacks would be refused and end the
 * enrolment.
 *
 * How the device reaches the broker: when the enrolment will write broker steps (the device lists `mqtt.profile.anchor`),
 * the device's `connectivity.mode` and Wi-Fi profiles are read before the bind, while it still takes unsigned cable writes
 * (an enrolled device refuses them, so a device set to Bluetooth would enrol and never come online). In `ble` mode the person
 * may switch it to Wi-Fi (the device saves and restarts, and the same open enrolment is connected again) or go on with
 * Bluetooth deliberately; in `wifi` mode with no network set and none entered, the person is warned once. A board that cannot
 * answer, or has no such switch, changes nothing.
 *
 * The enrolee's side (`enrolee`): a Device User for whom a Fleet Owner opened an enrolment runs the same
 * device steps from their own Reader. Nothing is opened or cancelled here (both are the Fleet Owner's); the
 * enrolment's nonce is read with getEnrolment, which gives it to the account the enrolment names only,
 * inside the press that connects (after the chooser is opened), and held in the SecretBox like the
 * opener's.
 */

type Phase =
  | { k: 'form' }
  | { k: 'creating' }
  | { k: 'create_unknown'; checking: boolean; found: DmJob[] | null; error: string | null }
  | { k: 'open'; busy: string | null }
  /** The device answered the hello and lists Wi-Fi: waiting for the person's Wi-Fi, or none. Nothing is bound. */
  | { k: 'wifi'; fields: EnrolWifiFields | null; conn: EnrolConnectivity | null; warn: boolean }
  /** The device was told to switch to Wi-Fi and restarts: its connection is closed, the enrolment is still open and unbound. */
  | { k: 'restart' }
  | { k: 'bind_unknown'; checking: boolean }
  | { k: 'confirm_unknown'; checking: boolean; still: boolean }
  | { k: 'added' }
  | { k: 'over'; why: 'expired' | 'cancelled' | 'failed' | 'gone'; text: string };

interface State {
  phase: Phase;
  enrolment: PublicEnrolment | null;
  /** The Backend has bound a device to this enrolment (it is not added until confirmed). */
  bound: boolean;
  transport: EnrolTransport | null;
  failure: ChangeFailure | null;
  /** The device's own refusal code of the provisioning, while the enrolment stays bound. */
  deviceRefusal: string | null;
  note: string | null;
  /** A connection to the device is held (for a write again). */
  sessionOpen: boolean;
}

const START: State = { phase: { k: 'form' }, enrolment: null, bound: false, transport: null, failure: null, deviceRefusal: null, note: null, sessionOpen: false };

function Failure({ failure }: { failure: ChangeFailure }) {
  switch (failure.kind) {
    case 'refused':
    case 'stale':
      return (
        <div className="notice" role="alert">
          <p>
            {failure.kind === 'refused' ? failure.title : 'Refused'} ({failure.code}): {failure.message}
            {failure.requestId ? ` Request ID: ${failure.requestId}.` : ''}
          </p>
        </div>
      );
    case 'not_served':
      return (
        <div className="notice" role="alert">
          <p>Not served: this Backend does not serve enrolment.</p>
        </div>
      );
    case 'ambiguous':
      return (
        <div className="notice" role="alert">
          <p>It is not known whether the Backend answered.</p>
        </div>
      );
    case 'failed':
      return (
        <div className="notice" role="alert">
          <p>
            Could not do it: {failure.message}
            {failure.requestId ? ` Request ID: ${failure.requestId}.` : ''}
          </p>
        </div>
      );
  }
}

export function AddDevice({
  dm,
  fleetId,
  capsSource,
  online,
  onAdded,
  secrets,
  enrolee,
}: {
  dm: DeviceManagementClient;
  fleetId: string;
  /** The capabilities the inventory was read with (an older Backend), else null: they are read here. */
  capsSource: DmCapabilities | null;
  online: boolean;
  /** The device is added: read the inventory again. */
  onAdded: () => void;
  /** For tests: the box the enrolment's secrets are held in. */
  secrets?: SecretBox;
  /**
   * The enrolee's side: an open enrolment that names the caller, opened by a Fleet Owner. The flow starts at
   * the connection, and its nonce is read from the Backend when the person connects.
   */
  enrolee?: PublicEnrolment;
}) {
  const { session } = useAuth();
  const driver = useEnrolDriver();
  const [box] = useState(() => secrets ?? new SecretBox());
  const alive = useRef(true);
  const lock = useRef(false);
  const added = useRef(false);
  const first: State = enrolee ? { ...START, phase: { k: 'open', busy: null }, enrolment: enrolee } : START;
  const [st, setSt] = useState<State>(first);
  const stRef = useRef(first);
  const set = useCallback((patch: Partial<State>) => {
    if (!alive.current) return;
    stRef.current = { ...stRef.current, ...patch };
    setSt(stRef.current);
  }, []);
  const [role, setRole] = useState<EnrolRole>('companion');
  const [assignee, setAssignee] = useState('');
  const [wifiSsid, setWifiSsid] = useState('');
  const [wifiPriority, setWifiPriority] = useState('');
  /** The typed password's length in bytes: the password itself stays in its field until the press. */
  const [wifiPwdBytes, setWifiPwdBytes] = useState(0);
  const wifiPwd = useRef<HTMLInputElement>(null);
  /** What the board's schema said of its Wi-Fi (no secret), so that "Write again" can ask for it again. */
  const wifiFields = useRef<EnrolWifiFields | null>(null);
  const resetWifi = () => {
    if (wifiPwd.current) wifiPwd.current.value = '';
    setWifiPwdBytes(0);
    setWifiSsid('');
    setWifiPriority('');
  };
  const transports = useMemo(() => detectTransports(), []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      box.clear();
    };
  }, [box]);

  // The Backend's own word on enrolment, when the inventory did not carry the capabilities.
  const [fetched, setFetched] = useState<{ caps: DmCapabilities | null; error: string | null; notServed: boolean }>({ caps: null, error: null, notServed: false });
  useEffect(() => {
    if (enrolee || capsSource || !online || fetched.caps || fetched.notServed) return;
    let live = true;
    dm.getCapabilities().then(
      (caps) => live && setFetched({ caps, error: null, notServed: false }),
      (e: unknown) => live && setFetched({ caps: null, error: e instanceof DmNotServedError ? null : errorText(e).message, notServed: e instanceof DmNotServedError }),
    );
    return () => {
      live = false;
    };
  }, [dm, enrolee, capsSource, online, fetched.caps, fetched.notServed]);

  const sessionFleet = session?.capabilities.fleet === 'available';
  const caps = capsSource ?? fetched.caps;
  const offer = enrolee ? ({ kind: 'available' } as const) : fetched.notServed && !capsSource ? ({ kind: 'not_served' } as const) : fetched.error && !caps ? ({ kind: 'unknown', message: fetched.error } as const) : enrolOffer({ sessionFleet, caps, fleetId });

  const finishAdded = () => {
    box.clear();
    set({ phase: { k: 'added' }, bound: false });
    if (!added.current && alive.current) {
      added.current = true;
      onAdded();
    }
  };
  const over = (why: 'expired' | 'cancelled' | 'failed' | 'gone', text: string) => {
    box.clear();
    set({ phase: { k: 'over', why, text }, bound: false });
  };

  /** What the enrolment's job says now, applied to the page. Returns the verdict. */
  const readJob = async (): Promise<ReturnType<typeof jobVerdict> | null> => {
    const e = stRef.current.enrolment;
    if (!e) return null;
    let job: DmJob;
    try {
      job = await dm.getJob(e.job_id);
    } catch (err) {
      set({ failure: changeFailure(err) });
      return null;
    }
    const v = jobVerdict(job);
    if (v === 'completed') finishAdded();
    else if (v === 'expired') over('expired', 'This enrolment has expired. Nothing was added.');
    else if (v === 'cancelled') over('cancelled', 'This enrolment was cancelled. Nothing was added.');
    else if (v === 'failed') over('failed', `The enrolment ended ${job.state}. Nothing was added.`);
    return v;
  };

  const guarded = async (fn: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    try {
      await fn();
    } finally {
      lock.current = false;
    }
  };

  // ---- Step 1: createEnrolment ----
  const create = () =>
    guarded(async () => {
      const body = createBody(role, assignee);
      if (!body) return;
      const key = newIdempotencyKey(); // one per click: the contract's key for this one enrolment
      added.current = false;
      box.clear();
      resetWifi();
      set({ ...START, phase: { k: 'creating' } });
      try {
        const r = await dm.createEnrolment(fleetId, body, key);
        if (!alive.current) return;
        if (r.state !== 'open' || typeof r.binding_nonce !== 'string') {
          set({ phase: { k: 'form' }, failure: { kind: 'failed', message: `The Backend answered with an enrolment that is ${r.state}.`, requestId: null } });
          return;
        }
        box.hold({ nonce: r.binding_nonce });
        set({ phase: { k: 'open', busy: null }, enrolment: publicOf(r) });
      } catch (e) {
        const f = changeFailure(e);
        if (f.kind === 'ambiguous') set({ phase: { k: 'create_unknown', checking: false, found: null, error: null } });
        else set({ phase: { k: 'form' }, failure: f });
      }
    });

  /** After an unknown create: read the caller's jobs for open enrolments of this fleet. Nothing is sent again. */
  const lookAgain = () =>
    guarded(async () => {
      set({ phase: { k: 'create_unknown', checking: true, found: null, error: null } });
      try {
        const { jobs } = await dm.listJobs();
        const found = jobs.filter((j) => j.operation === 'device.enrol' && j.fleet_id === fleetId && j.state === 'accepted');
        set({ phase: { k: 'create_unknown', checking: false, found, error: null } });
      } catch (e) {
        set({ phase: { k: 'create_unknown', checking: false, found: null, error: errorText(e).message } });
      }
    });

  const cancelJob = (jobId: string) =>
    guarded(async () => {
      try {
        const r = await dm.cancelJob(jobId);
        if (stRef.current.phase.k === 'create_unknown') {
          set({ phase: { k: 'create_unknown', checking: false, found: (stRef.current.phase as { found: DmJob[] | null }).found?.filter((j) => j.id !== jobId) ?? null, error: null }, note: r.answer === 'at_once' ? `Enrolment job ${jobId} cancelled.` : `A cancel of ${jobId} is requested; it is not cancelled yet.` });
        } else if (r.answer === 'at_once') over('cancelled', 'The enrolment was cancelled. Nothing was added.');
        else set({ note: 'A cancel is requested; the enrolment is not cancelled yet.' });
      } catch (e) {
        set({ failure: changeFailure(e) });
      }
    });

  // ---- Steps 2 and 3: the device, the bind and the confirmation ----
  const endsOn = async (e: unknown): Promise<boolean> => {
    if (!(e instanceof ApiError) || !ENDING_CODES.has(e.code)) return false;
    const f = changeFailure(e);
    if (e.code === 'enrolment_state') {
      const v = await readJob();
      if (v === null) over('gone', 'The Backend says the enrolment is not open any more. Nothing was added.');
      else if (v === 'open' || v === 'bound') over('gone', 'The Backend says the enrolment is not in a state to take this step.');
    } else over('gone', 'The enrolment is not yours to continue any more. Nothing was added.');
    set({ failure: f });
    return true;
  };

  const doBind = async (): Promise<boolean> => {
    const e = stRef.current.enrolment!;
    try {
      const r = await dm.bindEnrolment(e.enrolment_id, box.bindRequest!);
      if (!alive.current) return false;
      if (r.state !== 'bound' || !r.provisioning) {
        set({ phase: { k: 'open', busy: null }, failure: { kind: 'failed', message: `The Backend answered the bind with an enrolment that is ${r.state}.`, requestId: null } });
        return false;
      }
      box.hold({ provisioning: r.provisioning });
      set({ bound: true, enrolment: { ...e, device_id: r.device_id } });
      return true;
    } catch (err) {
      if (!alive.current) return false;
      if (await endsOn(err)) return false;
      const f = changeFailure(err);
      if (f.kind === 'ambiguous') set({ phase: { k: 'bind_unknown', checking: false } });
      else set({ phase: { k: 'open', busy: null }, failure: f });
      return false;
    }
  };

  const doWriteAndConfirm = async (): Promise<void> => {
    const e = stRef.current.enrolment!;
    const sess = box.session;
    if (!sess || !box.provisioning) {
      set({ phase: { k: 'open', busy: null }, note: 'The connection to the device is closed. Connect again to continue.' });
      return;
    }
    set({ phase: { k: 'open', busy: 'Writing the provisioning to the device' } });
    try {
      // The person's Wi-Fi, when given, is written before every other step, and is held only until this write ends.
      box.hold({ confirmRequest: await (box.wifi ? sess.provision(box.provisioning, box.wifi) : sess.provision(box.provisioning)) });
    } catch (err) {
      if (!alive.current) return;
      set({ phase: { k: 'open', busy: null }, failure: { kind: 'failed', message: `The device step failed: ${err instanceof Error ? err.message : 'unknown error'}`, requestId: null } });
      return;
    } finally {
      box.hold({ wifi: null });
    }
    await doConfirm(e);
  };

  const doConfirm = async (e: PublicEnrolment) => {
    set({ phase: { k: 'open', busy: 'Asking the Backend to confirm' } });
    try {
      const r = await dm.confirmEnrolment(e.enrolment_id, box.confirmRequest!);
      if (!alive.current) return;
      const v = confirmVerdict(r);
      if (v.kind === 'added') finishAdded();
      else if (v.kind === 'failed') over('failed', `${v.why} Nothing was added.`);
      else if (v.kind === 'device_refused') set({ phase: { k: 'open', busy: null }, deviceRefusal: v.code });
      else set({ phase: { k: 'open', busy: null }, note: `${v.why} The device is not shown as added.` });
    } catch (err) {
      if (!alive.current) return;
      if (await endsOn(err)) return;
      const f = changeFailure(err);
      if (f.kind === 'ambiguous') set({ phase: { k: 'confirm_unknown', checking: false, still: false } });
      else set({ phase: { k: 'open', busy: null }, failure: f });
    }
  };

  /**
   * Whether this board has Wi-Fi, from its own settings schema. A driver without the read, and a board that
   * does not list its settings, get no Wi-Fi step (said in a note): the enrolment goes on without one.
   */
  const readWifi = async (sess: EnrolDeviceSession): Promise<EnrolWifiFields | null> => {
    if (!sess.wifi) return null;
    set({ phase: { k: 'open', busy: 'Reading which settings the device has' } });
    try {
      return await sess.wifi();
    } catch (err) {
      set({ note: `The device did not say which settings it has (${err instanceof Error ? err.message : 'unknown error'}), so no Wi-Fi is asked for. It can be given its Wi-Fi another way.` });
      return null;
    }
  };

  /**
   * How the device connects, read before the bind when the enrolment will write broker steps (the device lists the broker
   * anchor). A driver without the read, a device with no broker and one that cannot answer get null: the enrolment goes on
   * as it would without the check, with a note for the one that could not answer.
   */
  const readConnectivity = async (sess: EnrolDeviceSession, caps: readonly string[]): Promise<EnrolConnectivity | null> => {
    if (!sess.connectivity || !caps.includes('mqtt.profile.anchor')) return null;
    set({ phase: { k: 'open', busy: 'Reading how the device connects' } });
    try {
      return await sess.connectivity();
    } catch (err) {
      set({ note: `The device did not say how it connects (${err instanceof Error ? err.message : 'unknown error'}), so it was not checked whether it can reach the broker.` });
      return null;
    }
  };

  /** The press after the Wi-Fi pause: the person's Wi-Fi (or none) goes into the box, the field is emptied, then bind, write, confirm. */
  const continueWifi = (use: boolean, anyway = false) =>
    guarded(async () => {
      const ph = stRef.current.phase;
      if (ph.k !== 'wifi') return;
      // A device in Wi-Fi mode with no network set, and none entered: say so once before it is bound.
      if (!use && !anyway && ph.conn?.mode === 'wifi' && !ph.conn.wifiProfileSet) {
        set({ phase: { ...ph, warn: true } });
        return;
      }
      if (use) {
        const step = ph.fields ? wifiStepFor(ph.fields, wifiSsid, wifiPwd.current?.value ?? '', wifiPriority) : null;
        if (!step) return;
        box.hold({ wifi: step });
      } else box.hold({ wifi: null });
      if (!use && ph.conn?.mode === 'ble') set({ note: 'The device is set to Bluetooth, so it will not reach the broker until its Wi-Fi is set by a signed change.' });
      if (wifiPwd.current) wifiPwd.current.value = '';
      setWifiPwdBytes(0);
      // After a device refusal the device is already bound: "Write again" asks for the Wi-Fi again, then writes.
      if (stRef.current.bound) {
        set({ phase: { k: 'open', busy: null } });
        await doWriteAndConfirm();
        return;
      }
      set({ phase: { k: 'open', busy: 'Binding the device at the Backend' } });
      if (await doBind()) await doWriteAndConfirm();
    });

  /**
   * The press that switches a Bluetooth-mode device to Wi-Fi: one write of the mode, and the person's network when entered.
   * The device saves and restarts, so its connection is closed; the enrolment stays open and unbound, and "Connect again"
   * opens a new connection for it. The password is read once into the step, the field and the box are emptied.
   */
  const switchToWifi = () =>
    guarded(async () => {
      const ph = stRef.current.phase;
      const sess = box.session;
      if (ph.k !== 'wifi' || ph.conn?.mode !== 'ble' || !sess) return;
      let step: EnrolWifiStep | undefined;
      if (ph.fields && (wifiSsid !== '' || wifiPwdBytes > 0 || wifiPriority !== '')) {
        step = wifiStepFor(ph.fields, wifiSsid, wifiPwd.current?.value ?? '', wifiPriority) ?? undefined;
        if (!step) return;
      }
      box.hold({ wifi: null });
      resetWifi();
      if (!sess.switchToWifi) {
        set({ failure: { kind: 'failed', message: 'This Reader cannot switch the device to Wi-Fi.', requestId: null } });
        return;
      }
      set({ failure: null, phase: { k: 'open', busy: 'Switching the device to Wi-Fi' } });
      try {
        await sess.switchToWifi(step);
      } catch (err) {
        if (!alive.current) return;
        set({ phase: { ...ph, warn: false }, failure: { kind: 'failed', message: `The switch failed: ${err instanceof Error ? err.message : 'unknown error'} The Wi-Fi fields were emptied; enter them again to retry.`, requestId: null } });
        return;
      }
      // The device restarts: this connection is over, and nothing is bound.
      box.hold({ session: null, bindRequest: null });
      void sess.close().catch(() => {});
      if (alive.current) set({ sessionOpen: false, phase: { k: 'restart' } });
    });

  /**
   * The enrolee's nonce, read from the Backend: only the account an enrolment names is given it, and only while the
   * enrolment is open. Anything else ends the flow here, with nothing bound.
   */
  const readOwnNonce = async (e: PublicEnrolment): Promise<string | null> => {
    set({ phase: { k: 'open', busy: 'Reading the enrolment from the Backend' } });
    try {
      const r = await dm.getEnrolment(e.enrolment_id);
      if (r.state === 'open' && typeof r.binding_nonce === 'string') return r.binding_nonce;
      if (r.state === 'open' && !('binding_nonce' in r)) {
        set({ phase: { k: 'open', busy: null }, failure: { kind: 'failed', message: 'This Backend does not give you the enrolment’s code, so it cannot be completed from this Reader.', requestId: null } });
      } else if (r.state === 'open') over('gone', 'The Fleet Owner who opened this enrolment can no longer authorize it. Nothing was added.');
      else if (r.state === 'expired') over('expired', 'This enrolment has expired. Nothing was added.');
      else if (r.state === 'cancelled') over('cancelled', 'This enrolment was cancelled. Nothing was added.');
      else over('gone', `The Backend says the enrolment is ${r.state}, so it cannot be continued here.`);
      return null;
    } catch (err) {
      if (!alive.current) return null;
      if (await endsOn(err)) return null;
      set({ phase: { k: 'open', busy: null }, failure: changeFailure(err) });
      return null;
    }
  };

  /** The press that chooses a transport. `open` runs before anything is awaited: the chooser needs the gesture. */
  const connect = (transport: EnrolTransport) => {
    if (lock.current || !driver || stRef.current.enrolment === null || (box.nonce === null && !enrolee)) return;
    lock.current = true;
    const opening = driver.open(transport);
    void (async () => {
      const e = stRef.current.enrolment!;
      set({ transport, failure: null, note: null, deviceRefusal: null, phase: { k: 'open', busy: 'Connecting to the device' } });
      try {
        if (box.nonce === null) {
          const own = await readOwnNonce(e);
          if (own === null || !alive.current) {
            void opening.then((x) => x.close()).catch(() => {});
            return;
          }
          box.hold({ nonce: own });
        }
        const nonce = box.nonce!;
        const sess = await opening;
        if (!alive.current) {
          void sess.close().catch(() => {});
          return;
        }
        if (box.session) void box.session.close().catch(() => {});
        box.hold({ session: sess });
        set({ sessionOpen: true });
        set({ phase: { k: 'open', busy: 'Asking the device to answer with the enrolment’s code' } });
        const device = await sess.hello(nonce, e.role);
        if (!alive.current) return;
        box.hold({ bindRequest: { fleet_id: e.fleet_id, binding_nonce: nonce, connection: { transport }, device }, wifi: null });
        const fields = await readWifi(sess);
        if (!alive.current) return;
        wifiFields.current = fields;
        const conn = await readConnectivity(sess, device.capabilities);
        if (!alive.current) return;
        if (fields || conn?.mode === 'ble') {
          set({ phase: { k: 'wifi', fields, conn, warn: false } });
          return;
        }
        set({ phase: { k: 'open', busy: 'Binding the device at the Backend' } });
        if (await doBind()) await doWriteAndConfirm();
      } catch (err) {
        if (alive.current) set({ phase: { k: 'open', busy: null }, failure: { kind: 'failed', message: `The device step failed: ${err instanceof Error ? err.message : 'unknown error'}`, requestId: null } });
      } finally {
        lock.current = false;
      }
    })();
  };

  const writeAgain = () =>
    guarded(async () => {
      set({ failure: null, note: null, deviceRefusal: null });
      // The Wi-Fi was emptied when the last write ended: a board with Wi-Fi is asked for it again, never written from memory.
      if (wifiFields.current) {
        set({ phase: { k: 'wifi', fields: wifiFields.current, conn: null, warn: false } });
        return;
      }
      await doWriteAndConfirm();
    });

  const bindCheckAgain = () =>
    guarded(async () => {
      // A bind repeated with the same signed answer gets the same answer (the contract's rule), so it is sent as it was.
      set({ phase: { k: 'bind_unknown', checking: true }, failure: null });
      if (await doBind()) await doWriteAndConfirm();
    });

  const confirmCheckAgain = () =>
    guarded(async () => {
      set({ phase: { k: 'confirm_unknown', checking: true, still: false } });
      const v = await readJob();
      if (v === 'open' || v === 'bound' || v === 'unknown') set({ phase: { k: 'confirm_unknown', checking: false, still: true } });
      else if (v === null) set({ phase: { k: 'confirm_unknown', checking: false, still: false } });
    });

  const confirmSendAgain = () =>
    guarded(async () => {
      const e = stRef.current.enrolment;
      if (e && box.confirmRequest) await doConfirm(e);
    });

  const checkStatus = () =>
    guarded(async () => {
      set({ failure: null, note: null });
      const v = await readJob();
      if (v === 'open' || v === 'bound') set({ note: v === 'open' ? 'The Backend says the enrolment is still open.' : 'The Backend says a device is bound and the enrolment is not confirmed yet.' });
    });

  const again = () => {
    box.clear();
    resetWifi();
    added.current = false;
    set({ ...START });
  };

  // ---- Rendering ----
  const e = st.enrolment;
  const ph = st.phase;
  const typedAssignee = assignee.trim();
  const body = createBody(role, assignee);
  let content: ReactNode;
  if (offer.kind === 'loading') content = <p className="state-body">Learning whether enrolment is offered…</p>;
  else if (offer.kind === 'not_served') content = <p className="state-body">Not served: this Backend does not serve device management, so no device can be added here.</p>;
  else if (offer.kind === 'unknown') content = <p className="state-body">Whether enrolment is offered is not known: {offer.message}</p>;
  else if (offer.kind === 'not_offered') content = <p className="state-body">Not offered: {offer.reason}</p>;
  else if (ph.k === 'form' || ph.k === 'creating') {
    content = (
      <>
        {st.failure && <Failure failure={st.failure} />}
        <fieldset className="fleet-field" disabled={ph.k === 'creating'}>
          <legend>Role of the new device</legend>
          <label>
            <input type="radio" name="enrol-role" checked={role === 'companion'} onChange={() => setRole('companion')} /> Companion
          </label>
          <label>
            <input type="radio" name="enrol-role" checked={role === 'repeater'} onChange={() => setRole('repeater')} /> Repeater
          </label>
        </fieldset>
        <label className="fleet-field">
          Account that is to have it
          <input type="text" value={assignee} onChange={(ev) => setAssignee(ev.target.value)} disabled={role === 'repeater' || ph.k === 'creating'} autoComplete="off" spellCheck={false} />
        </label>
        <p className="state-body">
          {role === 'repeater'
            ? 'A Repeater is assigned to nobody.'
            : 'Blank is your own account. This version of the device management contract lists no accounts of a fleet, so an account id is typed.'}
        </p>
        {role === 'companion' && typedAssignee !== '' && !isAccountId(typedAssignee) && (
          <p className="notice" role="alert">
            An account id is 1 to 64 letters, digits, dots, hyphens or underscores.
          </p>
        )}
        <button type="button" className="btn btn-small" onClick={create} disabled={!online || body === null || ph.k === 'creating'}>
          Open an enrolment
        </button>
        <p className="state-body">An enrolment lives at most 15 minutes, and a person holding the device has to finish it in that time.</p>
      </>
    );
  } else if (ph.k === 'create_unknown') {
    content = (
      <>
        <div className="notice" role="alert">
          <p>
            It is not known whether the Backend opened the enrolment. The contract gives this request no key, so it is not sent again on its
            own, and an enrolment opened without an answer cannot be continued from here.
          </p>
        </div>
        <button type="button" className="btn btn-small btn-secondary" onClick={lookAgain} disabled={!online || ph.checking}>
          Check again
        </button>
        {ph.error && <p className="notice" role="alert">Could not read your jobs: {ph.error}</p>}
        {ph.found && ph.found.length === 0 && <p className="state-body">No open enrolment of this fleet was found.</p>}
        {ph.found && ph.found.length > 0 && (
          <ul aria-label="Open enrolments of this fleet">
            {ph.found.map((j) => (
              <li key={j.id}>
                Enrolment job {j.id}, open.{' '}
                <button type="button" className="btn btn-small btn-secondary" onClick={() => cancelJob(j.id)} disabled={!online}>
                  Cancel {j.id}
                </button>
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="btn btn-small btn-secondary" onClick={again}>
          Start again
        </button>
      </>
    );
  } else if (ph.k === 'restart') {
    content = (
      <>
        <p className="state-body" role="status">
          The device was told to switch to Wi-Fi and is restarting. Enrolment {e!.enrolment_id} is still open and no device is bound yet. When the
          device is back (a few seconds), connect to it again: the same enrolment goes on.
        </p>
        {st.failure && <Failure failure={st.failure} />}
        <button type="button" className="btn btn-small" onClick={() => st.transport && connect(st.transport)} disabled={!online || !st.transport}>
          Connect again
        </button>
        {!enrolee && (
          <button type="button" className="btn btn-small btn-secondary" onClick={() => cancelJob(e!.job_id)} disabled={!online}>
            Cancel the enrolment
          </button>
        )}
      </>
    );
  } else if (ph.k === 'wifi') {
    const f = ph.fields;
    const ble = ph.conn?.mode === 'ble';
    const typed = wifiSsid !== '' || wifiPwdBytes > 0 || wifiPriority !== '';
    const problem = f ? wifiProblem(f, wifiSsid, wifiPwdBytes, wifiPriority) : null;
    content = (
      <>
        <p className="state-body">
          The device answered enrolment {e!.enrolment_id} with its code. No device is bound yet and nothing is added.
        </p>
        {st.failure && <Failure failure={st.failure} />}
        {st.note && <p className="notice" role="status">{st.note}</p>}
        {ble && (
          <div className="notice" role="alert">
            <p>
              This device is set to Bluetooth, so it will not reach the broker: once it is enrolled it takes only signed changes, and its
              Wi-Fi cannot be set from here any more. Switch it to Wi-Fi now, while it still takes changes over the cable. It restarts, and
              you connect to it again.{ph.conn && !ph.conn.wifiProfileSet ? ' It has no Wi-Fi network yet: enter yours below.' : ''}
            </p>
          </div>
        )}
        {f && (
          <fieldset className="fleet-field">
            <legend>Wi-Fi for this device</legend>
            <p className="state-body">
              This device has Wi-Fi. If it is to reach its broker over your Wi-Fi, give it your network here; it is written to the device
              {ble ? ' with the switch' : ' before anything else'}, as profile {f.profileLow}. The password goes to the device only: it is not shown again, not sent to the
              Backend and not kept by this page after the write. Without it, the device can be given its Wi-Fi another way.
            </p>
            <label className="fleet-field">
              Network name
              <input type="text" value={wifiSsid} onChange={(ev) => setWifiSsid(ev.target.value)} autoComplete="off" spellCheck={false} />
            </label>
            <label className="fleet-field">
              Password
              <input type="password" ref={wifiPwd} onChange={(ev) => setWifiPwdBytes(utf8Bytes(ev.target.value))} autoComplete="off" spellCheck={false} />
            </label>
            {f.priority && (
              <label className="fleet-field">
                Priority (optional)
                <input type="text" inputMode="numeric" value={wifiPriority} onChange={(ev) => setWifiPriority(ev.target.value)} autoComplete="off" spellCheck={false} />
              </label>
            )}
            {typed && problem && (
              <p className="notice" role="alert">
                {problem}
              </p>
            )}
          </fieldset>
        )}
        {ph.warn && (
          <div className="notice" role="alert">
            <p>No Wi-Fi network is set on this device, and none is entered. It will not reach the broker until one is set by a signed change.</p>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => set({ phase: { ...ph, warn: false } })}>
              Go back and enter a network
            </button>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => continueWifi(false, true)} disabled={!online}>
              Go on anyway
            </button>
          </div>
        )}
        {ble ? (
          <>
            <button type="button" className="btn btn-small" onClick={switchToWifi} disabled={!online || (typed && problem !== null)}>
              Switch to Wi-Fi and restart
            </button>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => continueWifi(false)} disabled={!online}>
              Go on with Bluetooth
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-small" onClick={() => continueWifi(true)} disabled={!online || !f || problem !== null}>
              Continue with this Wi-Fi
            </button>
            <button type="button" className="btn btn-small btn-secondary" onClick={() => continueWifi(false)} disabled={!online || ph.warn}>
              Continue without Wi-Fi
            </button>
          </>
        )}
        {!enrolee && (
          <button type="button" className="btn btn-small btn-secondary" onClick={() => cancelJob(e!.job_id)} disabled={!online}>
            Cancel the enrolment
          </button>
        )}
      </>
    );
  } else if (ph.k === 'added') {
    content = (
      <>
        <p className="state-body" role="status">
          Added: the Backend confirmed the enrolment{e?.device_id ? ` of device ${e.device_id}` : ''}. {enrolee ? 'Your devices are' : 'The fleet is'} being read again.
        </p>
        {st.note && <p className="notice" role="status">{st.note}</p>}
        {!enrolee && (
          <button type="button" className="btn btn-small btn-secondary" onClick={again}>
            Add another device
          </button>
        )}
      </>
    );
  } else if (ph.k === 'over') {
    content = (
      <>
        <p className="notice" role="alert">
          {ph.text}
        </p>
        {st.failure && <Failure failure={st.failure} />}
        {enrolee ? (
          <p className="state-body">A Fleet Owner of the fleet can open a new enrolment for you.</p>
        ) : (
          <button type="button" className="btn btn-small" onClick={again}>
            Open a new enrolment
          </button>
        )}
      </>
    );
  } else {
    // open, bind_unknown, confirm_unknown
    const busy = ph.k === 'open' ? ph.busy : null;
    const options = offeredTransports(transports, driver);
    content = (
      <>
        <p className="state-body">
          Enrolment {e!.enrolment_id} is open for a {e!.role === 'repeater' ? 'Repeater' : 'Companion'}
          {e!.role === 'companion' ? ` of account ${e!.enrolee_id}` : ''}, until {new Date(e!.expires_at * 1000).toUTCString()} (the Backend&apos;s clock).{' '}
          {enrolee
            ? 'Its code is read from the Backend when you connect, held by this page for the device and not shown.'
            : 'Its code is held by this page for the device and is not shown.'}
        </p>
        <p className="state-body">
          {st.bound
            ? 'A device is bound at the Backend. It is not added until the Backend confirms what the device says.'
            : 'No device is bound yet. Nothing is added.'}
        </p>
        <p role="status" aria-live="polite" className="state-body">
          {busy ?? ''}
        </p>
        {st.failure && <Failure failure={st.failure} />}
        {st.note && <p className="notice" role="status">{st.note}</p>}
        {st.deviceRefusal && (
          <div className="notice" role="alert">
            <p>The device refused the provisioning ({st.deviceRefusal}). The enrolment stays open.</p>
            <button type="button" className="btn btn-small btn-secondary" onClick={writeAgain} disabled={!online || !st.sessionOpen}>
              Write again
            </button>
          </div>
        )}
        {ph.k === 'bind_unknown' && (
          <div className="notice" role="alert">
            <p>It is not known whether the Backend bound the device. Sending the same signed answer again gets the same answer.</p>
            <button type="button" className="btn btn-small btn-secondary" onClick={bindCheckAgain} disabled={!online || ph.checking}>
              Check again
            </button>
          </div>
        )}
        {ph.k === 'confirm_unknown' && (
          <div className="notice" role="alert">
            <p>It is not known whether the Backend confirmed the enrolment. The device is not shown as added.</p>
            <button type="button" className="btn btn-small btn-secondary" onClick={confirmCheckAgain} disabled={!online || ph.checking}>
              Check again
            </button>
            {ph.still && (
              <button type="button" className="btn btn-small btn-secondary" onClick={confirmSendAgain} disabled={!online}>
                Send the same confirmation again
              </button>
            )}
          </div>
        )}
        {ph.k === 'open' && (
          <>
            <h4>Connect to the device</h4>
            {!driver ? (
              <p className="state-body">
                This Reader cannot yet run the device&apos;s steps of an enrolment (the signed hello with the enrolment&apos;s code and the
                provisioning writes). No connection is offered; the enrolment can be cancelled or left to expire.
              </p>
            ) : (
              <>
                {options.length === 0 && (
                  <p className="state-body">
                    {transports.some((t) => t.available)
                      ? 'This browser has no connection to a device that this Reader can use for an enrolment.'
                      : 'This browser has neither Web Serial nor Web Bluetooth, so it cannot reach a device.'}
                  </p>
                )}
                <div role="group" aria-label="Connect over">
                  {options.map((t) => (
                    <button key={t.id} type="button" className="btn btn-small" onClick={() => connect(t.id)} disabled={!online || busy !== null}>
                      Connect over {t.label}
                    </button>
                  ))}
                </div>
              </>
            )}
            <ul className="cap-list" aria-label="Transports of this browser">
              {transports.map((t) => (
                <li key={t.id}>
                  <span>{t.label}</span> <span>{t.available ? 'in this browser. ' : 'not in this browser. '}{t.note}{driver && driver.transports && !driver.transports.includes(t.id) ? ' This Reader does not use it for an enrolment.' : ''}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {!enrolee && (ph.k === 'open' || ph.k === 'bind_unknown') && !st.bound && (
          <button type="button" className="btn btn-small btn-secondary" onClick={() => cancelJob(e!.job_id)} disabled={!online || busy !== null}>
            Cancel the enrolment
          </button>
        )}
        <button type="button" className="btn btn-small btn-secondary" onClick={checkStatus} disabled={!online || busy !== null}>
          Check the enrolment
        </button>
      </>
    );
  }

  return (
    <Section id={enrolee ? `enrol-own-${enrolee.enrolment_id}-h` : 'fleet-add-h'} title={enrolee ? `Enrol your device (${enrolee.enrolment_id})` : 'Add device'}>
      {content}
    </Section>
  );
}
