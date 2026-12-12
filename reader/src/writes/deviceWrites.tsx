import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { AmbiguousSendError, ApiError } from '../api/client';
import type { DeviceWrite, Identity } from '../api/types';

/*
 * The device writes of the Contacts and Channels pages, on the Backend path.
 *
 * Send safety: one Idempotency-Key per user action, minted when the user acts.
 * An ambiguous answer is shown as unknown, and "Check again" repeats the SAME
 * request with the SAME key; nothing is resent automatically and no new key is
 * ever minted for an old action. A refusal shows the contract message.
 *
 * The accepted write's outcome is read with GET /device-writes/{id}: a queued
 * write is followed every FOLLOW_EVERY_MS for at most FOLLOW_FOR_MS, then the
 * user may look again. The follow stops when the page is left.
 */

/** How often a queued device write is read again, and for how long. */
export const FOLLOW_EVERY_MS = 3_000;
export const FOLLOW_FOR_MS = 120_000;

/**
 * Identities whose Companion a device write can reach. An identity that only
 * receives, or whose device is absent, is refused by the Backend (403), so it
 * is never offered.
 */
export function writableIdentities(items: Identity[]): Identity[] {
  return items.filter((i) => i.can_send && i.device_id !== null);
}

/** One user action's Idempotency-Key. Minted only in an event handler, once per action. */
export function newWriteKey(): string {
  return crypto.randomUUID();
}

export function refusalText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return 'The request was refused.';
}

export interface WriteRecord<R> {
  /** The Idempotency-Key of this one user action. */
  key: string;
  /**
   * The request, kept only while "Check again" may need it (sending or
   * unknown). It is dropped once the outcome is definite, so a channel key in
   * it lives no longer than it must.
   */
  req: R | null;
  /** What the user asked for, in words. Never carries a key. */
  what: string;
  phase: 'sending' | 'unknown' | 'refused' | 'accepted';
  refusal: string | null;
  write: DeviceWrite | null;
}

/**
 * The write records of one page. `send` makes the request under the given key
 * and answers the accepted device write; `reload` reads the page's lists again
 * after a write changed them. Both should be stable (useCallback).
 */
export function useDeviceWrites<R>(send: (req: R, key: string) => Promise<DeviceWrite>, reload: () => void) {
  const [records, setRecords] = useState<WriteRecord<R>[]>([]);
  // Set in the effect body and cleared in its cleanup, so it holds under StrictMode's double run.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const patch = useCallback((key: string, p: Partial<WriteRecord<R>>) => {
    setRecords((all) => all.map((r) => (r.key === key ? { ...r, ...p } : r)));
  }, []);

  const run = useCallback(
    async (key: string, req: R) => {
      patch(key, { phase: 'sending', refusal: null });
      try {
        const w = await send(req, key);
        if (!mounted.current) return;
        patch(key, { phase: 'accepted', write: w, req: null });
        // A queued write changes nothing the lists show yet. It is followed, and `updateWrite` reads the lists again
        // once it ends, so a queued write costs one read of the list, not two (Issue #532).
        if (w.status !== 'queued') reload();
      } catch (e) {
        if (!mounted.current) return;
        if (e instanceof AmbiguousSendError) patch(key, { phase: 'unknown' });
        else patch(key, { phase: 'refused', refusal: refusalText(e), req: null });
      }
    },
    [send, patch, reload],
  );

  /** A new user action: a new key, sent once. */
  const start = useCallback(
    (req: R, what: string) => {
      const key = newWriteKey();
      setRecords((all) => [{ key, req, what, phase: 'sending', refusal: null, write: null }, ...all]);
      void run(key, req);
    },
    [run],
  );

  /** "Check again" after an unknown outcome: the same request under the same key. */
  const checkAgain = useCallback(
    (rec: WriteRecord<R>) => {
      if (rec.req !== null) void run(rec.key, rec.req);
    },
    [run],
  );

  /** A followed write changed state. A finished one changes what the lists show, so they are read again. */
  const updateWrite = useCallback(
    (key: string, w: DeviceWrite) => {
      patch(key, { write: w });
      reload();
    },
    [patch, reload],
  );

  return { records, start, checkAgain, updateWrite };
}

export function DeviceWriteStatus({
  recordKey,
  write,
  onUpdate,
}: {
  recordKey: string;
  write: DeviceWrite;
  onUpdate: (key: string, w: DeviceWrite) => void;
}) {
  const { api } = useAuth();
  const [round, setRound] = useState(0);
  const [gaveUp, setGaveUp] = useState(false);
  const following = useRef(false);
  const queued = write.status === 'queued';
  const id = write.id;

  // Follow a queued write: every FOLLOW_EVERY_MS, for at most FOLLOW_FOR_MS, then stop and offer "Look again".
  useEffect(() => {
    if (!queued) return;
    following.current = true;
    const deadline = Date.now() + FOLLOW_FOR_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const w = await api.getDeviceWrite(id);
        if (!following.current) return;
        if (w.status !== 'queued') {
          onUpdate(recordKey, w);
          return;
        }
      } catch {
        if (!following.current) return;
        // A failed read is not an outcome: keep following until the deadline.
      }
      if (Date.now() >= deadline) {
        setGaveUp(true);
        return;
      }
      timer = setTimeout(tick, FOLLOW_EVERY_MS);
    };
    timer = setTimeout(tick, round === 0 ? FOLLOW_EVERY_MS : 0);
    return () => {
      following.current = false;
      clearTimeout(timer);
    };
  }, [api, id, queued, round, recordKey, onUpdate]);

  if (write.status === 'applied') {
    return (
      <p className="attempt-status">
        <span className="attempt-label">Applied on the Companion.</span>
        {write.slot != null && <span className="attempt-detail"> In slot {write.slot}.</span>}
      </p>
    );
  }
  if (write.status === 'failed') {
    return (
      <p className="attempt-status tone-bad">
        <span className="attempt-label">Failed on the Companion</span>
        <span className="attempt-detail"> {write.detail ?? 'no reason given'}. Nothing changed on it.</span>
      </p>
    );
  }
  return (
    <>
      <p className="attempt-status">
        <span className="attempt-label">Queued</span>
        <span className="attempt-detail"> It waits until the Companion is online.</span>
      </p>
      {gaveUp && (
        <>
          <p className="state-meta">Still queued. The Reader stopped looking; the write keeps waiting on the Backend.</p>
          <button
            type="button"
            className="btn btn-small btn-secondary"
            onClick={() => {
              setGaveUp(false);
              setRound((r) => r + 1);
            }}
          >
            Look again
          </button>
        </>
      )}
    </>
  );
}

function WriteLine<R>({
  rec,
  testId,
  onCheckAgain,
  onUpdate,
}: {
  rec: WriteRecord<R>;
  testId: string;
  onCheckAgain: (rec: WriteRecord<R>) => void;
  onUpdate: (key: string, w: DeviceWrite) => void;
}) {
  let body;
  if (rec.phase === 'sending') {
    body = <p className="attempt-status"><span className="attempt-label">Sending…</span></p>;
  } else if (rec.phase === 'unknown') {
    body = (
      <>
        <p className="attempt-status">
          <span className="attempt-label">Outcome unknown</span>
          <span className="attempt-detail">
            {' '}
            The Backend gave no usable answer. Check again repeats the same request, which the Backend never applies twice.
          </span>
        </p>
        <button type="button" className="btn btn-small" onClick={() => onCheckAgain(rec)}>
          Check again
        </button>
      </>
    );
  } else if (rec.phase === 'refused') {
    body = (
      <p className="attempt-status tone-bad" role="alert">
        <span className="attempt-label">Not done:</span>
        <span className="attempt-detail"> {rec.refusal}</span>
      </p>
    );
  } else {
    body = <DeviceWriteStatus recordKey={rec.key} write={rec.write!} onUpdate={onUpdate} />;
  }
  return (
    <li className="attempt" data-testid={testId}>
      <p className="msg-meta">{rec.what}</p>
      {body}
    </li>
  );
}

/** "Changes on your Companions": every write of this page, newest first. */
export function WriteList<R>({
  records,
  headingId,
  testId,
  onCheckAgain,
  onUpdate,
}: {
  records: WriteRecord<R>[];
  headingId: string;
  testId: string;
  onCheckAgain: (rec: WriteRecord<R>) => void;
  onUpdate: (key: string, w: DeviceWrite) => void;
}) {
  if (records.length === 0) return null;
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="conv-heading">
        Changes on your Companions
      </h2>
      <ul className="conv-list">
        {records.map((r) => (
          <WriteLine key={r.key} rec={r} testId={testId} onCheckAgain={onCheckAgain} onUpdate={onUpdate} />
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------ companion choice */

/**
 * Which Companion a write goes to. One writable identity is used as it is;
 * with several the user picks, and nothing is chosen for them.
 */
export function CompanionPicker({
  idents,
  value,
  onChange,
  label,
  id,
}: {
  idents: Identity[];
  value: string;
  onChange: (v: string) => void;
  label: string;
  id: string;
}) {
  if (idents.length === 1) return <p className="state-meta">Companion: {idents[0]!.display_name}</p>;
  return (
    <label className="composer-field" htmlFor={id}>
      {label}
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a Companion</option>
        {idents.map((i) => (
          <option key={i.id} value={i.id}>
            {i.display_name} ({i.public_key_prefix})
          </option>
        ))}
      </select>
    </label>
  );
}

export const chosenIdentity = (idents: Identity[], picked: string): Identity | null =>
  idents.length === 1 ? idents[0]! : (idents.find((i) => i.id === picked) ?? null);
