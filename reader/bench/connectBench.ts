import type { DeviceSession, SessionOptions, SessionSnapshot } from '../src/device/session';

/**
 * The Bluetooth connect bench: runs the Reader's normal "Connect Bluetooth device" path on a
 * DeviceSession (chooser, GATT open, detection, the Companion hello, then the contact list in the
 * background) and records what a person would watch, as one JSON-serialisable object.
 *
 * Nothing here is part of the Reader build. It sends only read requests: detection's hello and device
 * query, then APP_START, DEVICE_QUERY and GET_CONTACTS. It never writes to the device, never reads the
 * device's message queue (message sync is off, see BENCH_SESSION_OPTIONS) and needs no signed-in session.
 */

/** The session options the bench runs with: message sync off, so a message waiting on the device is never taken off its queue. */
export const BENCH_SESSION_OPTIONS: SessionOptions = { companion: { messageSync: false } };

export type ContactsState = 'idle' | 'loading' | 'loaded' | 'failed';

export interface BenchResult {
  /** Bumped when a field changes meaning. */
  schema: 1;
  /** False while the run is going; true once connect has returned and the contacts have settled (or the wait ended). */
  done: boolean;
  /** Wall clock at the start of the run (the click), ISO 8601. */
  startedAt: string;
  /** Milliseconds from the start to the first moment the Companion hello was complete ("connected"); null if never. */
  helloCompleteMs: number | null;
  /** Milliseconds from the start until DeviceSession.connect() returned; null while it is still pending. */
  connectReturnedMs: number | null;
  /** What connect() returned: ok, and the error code when not. Null while pending. */
  connect: { ok: boolean; error: string | null } | null;
  /** The session's link and phase when the run ended (or now, while it is running). */
  finalLink: string;
  finalPhase: string;
  /** contactsState changes in order, with the contact count at that moment. */
  contacts: Array<{ state: ContactsState; atMs: number; count: number }>;
  /** Milliseconds from the start to the first `loading`; null if the list never started. */
  contactsLoadingAtMs: number | null;
  /** Milliseconds to `loaded` or `failed`; null if neither came within the wait. */
  contactsSettledAtMs: number | null;
  /** The last contactsState seen, and its count. */
  contactsFinalState: ContactsState;
  contactsFinalCount: number;
  /** Error codes seen (connect result, session or adapter lastError), each with the message the Reader printed for it, when it printed one. */
  errors: Array<{ code: string; message: string | null; atMs: number }>;
  /** Every console.warn line that began with `[reader]`, in order. */
  warns: Array<{ line: string; atMs: number }>;
  /** The request ops the detection step sent (names only). */
  commandsSent: string[];
  /** Detection's one-line summary, when it ran. */
  detectedSummary: string | null;
  /** What detection saw and decided, one line per fact (answers, refusals, write failures, a re-sent hello). No device keys, no PIN. */
  detectedEvidence: string[];
}

export interface BenchOptions {
  /** Monotonic milliseconds. Default performance.now. */
  now?: () => number;
  /** Wall clock for `startedAt`. Default new Date(). */
  clock?: () => Date;
  /** How long to wait after connect returns for the contact list to settle. Default 600 000 (10 min). */
  contactsWaitMs?: number;
  /** Called with a fresh copy of the result after every change. */
  onUpdate?: (r: BenchResult) => void;
  /** The console to watch for `[reader]` warn lines. Default the global console. */
  console?: Pick<Console, 'warn'>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs the connect on the session. Call it straight from the click handler: connect() has to
 * reach the browser's chooser inside the user gesture, so nothing is awaited before it.
 */
export function runConnectBench(session: DeviceSession, opts: BenchOptions = {}): Promise<BenchResult> {
  const now = opts.now ?? (() => performance.now());
  const cons = opts.console ?? console;
  const t0 = now();
  const at = () => Math.round(now() - t0);
  const r: BenchResult = {
    schema: 1,
    done: false,
    startedAt: (opts.clock ?? (() => new Date()))().toISOString(),
    helloCompleteMs: null,
    connectReturnedMs: null,
    connect: null,
    finalLink: session.getSnapshot().link,
    finalPhase: session.getSnapshot().phase,
    contacts: [],
    contactsLoadingAtMs: null,
    contactsSettledAtMs: null,
    contactsFinalState: 'idle',
    contactsFinalCount: 0,
    errors: [],
    warns: [],
    commandsSent: [],
    detectedSummary: null,
    detectedEvidence: [],
  };
  const publish = () => opts.onUpdate?.(JSON.parse(JSON.stringify(r)) as BenchResult);

  const noteError = (code: string | null | undefined) => {
    if (!code) return;
    if (r.errors.some((e) => e.code === code)) return;
    const line = r.warns.find((w) => w.line.startsWith(`[reader] ${code}`));
    r.errors.push({ code, message: line ? line.line.slice(`[reader] ${code}`.length).replace(/^[:\s]+/, '') || null : null, atMs: at() });
  };

  const origWarn = cons.warn;
  cons.warn = (...args: unknown[]) => {
    const line = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    if (line.startsWith('[reader]')) {
      r.warns.push({ line, atMs: at() });
      publish();
    }
    origWarn.apply(cons, args as []);
  };

  const onSnap = (s: SessionSnapshot) => {
    r.finalLink = s.link;
    r.finalPhase = s.phase;
    if (s.detected) {
      r.commandsSent = [...s.detected.commandsSent];
      r.detectedSummary = s.detected.summary;
      r.detectedEvidence = [...s.detected.evidence];
    }
    const c = s.companion;
    if (c?.helloComplete && r.helloCompleteMs === null) r.helloCompleteMs = at();
    if (c) {
      const last = r.contacts[r.contacts.length - 1];
      if (c.contactsState !== 'idle' && (!last || last.state !== c.contactsState)) {
        r.contacts.push({ state: c.contactsState, atMs: at(), count: c.contacts.length });
      }
      if (c.contactsState === 'loading' && r.contactsLoadingAtMs === null) r.contactsLoadingAtMs = at();
      if ((c.contactsState === 'loaded' || c.contactsState === 'failed') && r.contactsSettledAtMs === null) r.contactsSettledAtMs = at();
      r.contactsFinalState = c.contactsState;
      r.contactsFinalCount = c.contacts.length;
      noteError(c.lastError);
    }
    noteError(s.lastError);
    publish();
  };

  const off = session.subscribe(() => onSnap(session.getSnapshot()));
  publish();
  // connect() is the first call: the chooser opens inside the gesture.
  const connecting = session.connect();

  return (async () => {
    try {
      const res = await connecting;
      r.connectReturnedMs = at();
      r.connect = { ok: res.ok, error: res.error };
      noteError(res.error);
      onSnap(session.getSnapshot());
      const until = now() + (opts.contactsWaitMs ?? 600_000);
      while (session.getSnapshot().companion && ['idle', 'loading'].includes(session.getSnapshot().companion!.contactsState) && res.ok && now() < until) {
        await sleep(50);
        onSnap(session.getSnapshot());
      }
    } finally {
      off();
      cons.warn = origWarn;
      onSnap(session.getSnapshot());
      r.done = true;
      publish();
    }
    return JSON.parse(JSON.stringify(r)) as BenchResult;
  })();
}
