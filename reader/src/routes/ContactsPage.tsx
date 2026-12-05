import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { AmbiguousSendError, ApiError } from '../api/client';
import type { Contact, ContactAdd, ContactSource, DeviceWrite, Identity } from '../api/types';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';
import { useMessaging } from '../messaging/MessagingContext';

/*
 * The Contacts page and the Reader's contact writes on the Backend path.
 *
 * Every write control is rendered only when the session advertises
 * `contact_channel_writes` as `available` (the client refuses the calls
 * otherwise too). Writes made directly over Bluetooth or USB to a connected
 * device are not part of this page: the contract reports none of them, and a
 * contact written here reaches only the Companion of the identity it names,
 * through the Backend.
 *
 * Send safety for the device writes (add, remove): one Idempotency-Key per user
 * action, minted when the user acts. An ambiguous answer is shown as unknown,
 * and "Check again" repeats the SAME request with the SAME key; nothing is
 * resent automatically and no new key is ever minted for an old action.
 */

/** How often a queued device write is read again, and for how long. */
export const FOLLOW_EVERY_MS = 3_000;
export const FOLLOW_FOR_MS = 120_000;
/** The contract's label limit, in UTF-8 bytes. */
export const LABEL_MAX_BYTES = 64;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * Identities whose Companion a contact write can reach. An identity that only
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

const nameOf = (c: Contact) => c.label ?? c.display_name;

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
};

function refusalText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return 'The request was refused.';
}

/* ------------------------------------------------------------ device writes */

type WriteRequest =
  | { op: 'add'; body: ContactAdd }
  | { op: 'remove'; contactId: string; identityId: string };

interface WriteRecord {
  /** The Idempotency-Key of this one user action. */
  key: string;
  req: WriteRequest;
  /** What the user asked for, in words. */
  what: string;
  phase: 'sending' | 'unknown' | 'refused' | 'accepted';
  refusal: string | null;
  write: DeviceWrite | null;
}

function useContactWrites() {
  const { api } = useAuth();
  const { loadContacts } = useMessaging();
  const [records, setRecords] = useState<WriteRecord[]>([]);
  // Set in the effect body and cleared in its cleanup, so it holds under StrictMode's double run.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const patch = useCallback((key: string, p: Partial<WriteRecord>) => {
    setRecords((all) => all.map((r) => (r.key === key ? { ...r, ...p } : r)));
  }, []);

  const run = useCallback(
    async (key: string, req: WriteRequest) => {
      patch(key, { phase: 'sending', refusal: null });
      try {
        const r =
          req.op === 'add'
            ? await api.addContact(req.body, key)
            : await api.removeContact(req.contactId, req.identityId, key);
        if (!mounted.current) return;
        patch(key, { phase: 'accepted', write: r.write.device_write });
        loadContacts();
      } catch (e) {
        if (!mounted.current) return;
        if (e instanceof AmbiguousSendError) patch(key, { phase: 'unknown' });
        else patch(key, { phase: 'refused', refusal: refusalText(e) });
      }
    },
    [api, patch, loadContacts],
  );

  /** A new user action: a new key, sent once. */
  const start = useCallback(
    (req: WriteRequest, what: string) => {
      const key = newWriteKey();
      setRecords((all) => [{ key, req, what, phase: 'sending', refusal: null, write: null }, ...all]);
      void run(key, req);
    },
    [run],
  );

  /** "Check again" after an unknown outcome: the same request under the same key. */
  const checkAgain = useCallback((rec: WriteRecord) => void run(rec.key, rec.req), [run]);

  /** A followed write changed state. A finished one changes what the list shows, so it is read again. */
  const updateWrite = useCallback(
    (key: string, w: DeviceWrite) => {
      patch(key, { write: w });
      loadContacts();
    },
    [patch, loadContacts],
  );

  return { records, start, checkAgain, updateWrite };
}

function DeviceWriteStatus({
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
    return <p className="attempt-status"><span className="attempt-label">Applied on the Companion.</span></p>;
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

function WriteLine({
  rec,
  onCheckAgain,
  onUpdate,
}: {
  rec: WriteRecord;
  onCheckAgain: (rec: WriteRecord) => void;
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
    <li className="attempt" data-testid="contact-write">
      <p className="msg-meta">{rec.what}</p>
      {body}
    </li>
  );
}

/* ------------------------------------------------------------ companion choice */

/**
 * Which Companion a write goes to. One writable identity is used as it is;
 * with several the user picks, and nothing is chosen for them.
 */
function CompanionPicker({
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

const chosenIdentity = (idents: Identity[], picked: string): Identity | null =>
  idents.length === 1 ? idents[0]! : (idents.find((i) => i.id === picked) ?? null);

/* ------------------------------------------------------------ one contact */

function ContactControls({
  c,
  idents,
  onSaved,
  onRemove,
}: {
  c: Contact;
  idents: Identity[];
  onSaved: (c: Contact) => void;
  onRemove: (c: Contact, identity: Identity) => void;
}) {
  const { api } = useAuth();
  const { loadContacts } = useMessaging();
  const [mode, setMode] = useState<'idle' | 'rename' | 'remove'>('idle');
  const [labelText, setLabelText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [picked, setPicked] = useState('');
  const name = nameOf(c);

  async function save(update: { label?: string | null; favourite?: boolean }) {
    setBusy(true);
    setMsg(null);
    try {
      const updated = await api.updateContact(c.id, {
        ...update,
        ...(typeof c.revision === 'number' ? { expected_revision: c.revision } : {}),
      });
      onSaved(updated);
      setMode('idle');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'revision_conflict') {
        setMsg(`Not saved: ${e.message} The list was read again; check the contact and try again.`);
        loadContacts();
      } else if (e instanceof ApiError) {
        setMsg(`Not saved: ${e.message}`);
      } else {
        // No usable answer: the revision guards a repeat, so the list is read again to show what holds.
        setMsg('Not saved: the Backend gave no usable answer. The list was read again.');
        loadContacts();
      }
    } finally {
      setBusy(false);
    }
  }

  const trimmed = labelText.trim();
  const tooLong = utf8Bytes(trimmed) > LABEL_MAX_BYTES;
  const removeFrom = chosenIdentity(idents, picked);

  return (
    <div className="contact-controls">
      <button
        type="button"
        className="btn btn-small btn-secondary"
        aria-pressed={!!c.favourite}
        aria-label={`Favourite ${name}`}
        disabled={busy}
        onClick={() => void save({ favourite: !c.favourite })}
      >
        {c.favourite ? '★' : '☆'}
      </button>
      {mode === 'idle' && (
        <>
          <button
            type="button"
            className="btn btn-small btn-secondary"
            disabled={busy}
            onClick={() => {
              setLabelText(c.label ?? '');
              setMsg(null);
              setMode('rename');
            }}
          >
            Rename
          </button>
          {idents.length > 0 && (
            <button
              type="button"
              className="btn btn-small btn-secondary"
              disabled={busy}
              onClick={() => {
                setPicked('');
                setMsg(null);
                setMode('remove');
              }}
            >
              Remove
            </button>
          )}
        </>
      )}
      {mode === 'rename' && (
        <form
          className="composer confirm"
          aria-label={`Rename ${c.display_name}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (trimmed === '' || tooLong) return;
            void save({ label: trimmed });
          }}
        >
          <label className="composer-field" htmlFor={`label-${c.id}`}>
            Your label for {c.display_name}
            <input id={`label-${c.id}`} className="contact-input" value={labelText} onChange={(e) => setLabelText(e.target.value)} />
          </label>
          <p className="state-meta">Only you see it. The name the contact advertises does not change.</p>
          {tooLong && <p className="state-meta" role="alert">A label is at most {LABEL_MAX_BYTES} bytes.</p>}
          <div>
            <button type="submit" className="btn btn-small" disabled={busy || trimmed === '' || tooLong}>
              Save label
            </button>
            {c.label != null && (
              <button type="button" className="btn btn-small btn-secondary" disabled={busy} onClick={() => void save({ label: null })}>
                Clear label
              </button>
            )}
            <button type="button" className="btn btn-small btn-secondary" onClick={() => setMode('idle')}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {mode === 'remove' && (
        <div className="confirm" role="group" aria-label={`Confirm removing ${name}`}>
          <CompanionPicker idents={idents} value={picked} onChange={setPicked} label="Remove from the Companion of" id={`rm-${c.id}`} />
          {removeFrom && (
            <p>
              Remove {name} from the Companion of {removeFrom.display_name}? Only that Companion changes; the contact stays
              on any other Companion that holds it.
            </p>
          )}
          <button
            type="button"
            className="btn btn-small"
            disabled={!removeFrom}
            onClick={() => {
              if (!removeFrom) return;
              onRemove(c, removeFrom);
              setMode('idle');
            }}
          >
            {removeFrom ? `Remove from ${removeFrom.display_name}` : 'Remove'}
          </button>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => setMode('idle')}>
            Cancel
          </button>
        </div>
      )}
      {msg && (
        <p className="state-meta" role="alert" data-testid="contact-refused">
          {msg}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ add */

type SourceKind = ContactSource['kind'];
const SOURCE_KINDS: Array<{ id: SourceKind; label: string }> = [
  { id: 'contact', label: 'A contact you can see' },
  { id: 'public_key', label: 'Public key' },
  { id: 'link', label: 'Contact link' },
];

function AddContactForm({
  idents,
  contacts,
  onAdd,
}: {
  idents: Identity[];
  contacts: Contact[];
  onAdd: (body: ContactAdd, what: string) => void;
}) {
  const [picked, setPicked] = useState('');
  const [kind, setKind] = useState<SourceKind>('contact');
  const [contactId, setContactId] = useState('');
  const [key, setKey] = useState('');
  const [keyName, setKeyName] = useState('');
  const [link, setLink] = useState('');
  const identity = chosenIdentity(idents, picked);

  let source: ContactSource | null = null;
  let what = '';
  if (kind === 'contact') {
    const c = contacts.find((x) => x.id === contactId);
    if (c) {
      source = { kind: 'contact', contact_id: c.id };
      what = nameOf(c);
    }
  } else if (kind === 'public_key') {
    const k = key.trim().toLowerCase();
    const n = keyName.trim();
    if (k !== '' && n !== '') {
      source = { kind: 'public_key', public_key: k, name: n };
      what = n;
    }
  } else if (link.trim() !== '') {
    // The link is the Backend's to read: the Reader only trims it.
    source = { kind: 'link', link: link.trim() };
    what = 'the contact in the link';
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!identity || !source) return;
    onAdd({ identity_id: identity.id, source }, `Add ${what} to ${identity.display_name}`);
    setContactId('');
    setKey('');
    setKeyName('');
    setLink('');
  }

  return (
    <form className="composer" aria-labelledby="h-add-contact" onSubmit={submit}>
      <h2 id="h-add-contact" className="conv-heading">
        Add a contact
      </h2>
      <CompanionPicker idents={idents} value={picked} onChange={setPicked} label="Add to the Companion of" id="add-companion" />
      <fieldset className="contact-source">
        <legend>From</legend>
        {SOURCE_KINDS.map((k) => (
          <label key={k.id} className="contact-radio">
            <input type="radio" name="contact-source" value={k.id} checked={kind === k.id} onChange={() => setKind(k.id)} />
            {k.label}
          </label>
        ))}
      </fieldset>
      {kind === 'contact' && (
        <label className="composer-field" htmlFor="add-contact-id">
          Contact
          <select id="add-contact-id" value={contactId} onChange={(e) => setContactId(e.target.value)}>
            <option value="">Choose a contact</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {nameOf(c)} ({c.public_key_prefix})
              </option>
            ))}
          </select>
        </label>
      )}
      {kind === 'public_key' && (
        <>
          <label className="composer-field" htmlFor="add-key">
            Public key (64 hex digits)
            <input id="add-key" className="contact-input" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          <label className="composer-field" htmlFor="add-key-name">
            Name
            <input id="add-key-name" className="contact-input" value={keyName} onChange={(e) => setKeyName(e.target.value)} />
          </label>
        </>
      )}
      {kind === 'link' && (
        <label className="composer-field" htmlFor="add-link">
          Paste the link
          <input
            id="add-link"
            className="contact-input"
            autoComplete="off"
            spellCheck={false}
            placeholder="mecon-contact:v1?key=…&name=…"
            value={link}
            onChange={(e) => setLink(e.target.value)}
          />
        </label>
      )}
      <button type="submit" className="btn" disabled={!identity || !source}>
        Add contact
      </button>
    </form>
  );
}

/* ------------------------------------------------------------ page */

export function ContactsPage() {
  const { session } = useAuth();
  const online = useOnline();
  const m = useMessaging();
  const { contacts, identities, loadContacts, loadIdentities } = m;
  const state = session?.capabilities.messaging ?? 'unavailable';
  const available = state === 'available';
  // Truthful UI: no write control at all unless the Backend serves the writes.
  const writes = available && session?.capabilities.contact_channel_writes === 'available';
  const { records, start, checkAgain, updateWrite } = useContactWrites();
  // Answers of PATCH /contacts/{id}, shown until the list carries the same or a newer revision.
  const [saved, setSaved] = useState<Record<string, Contact>>({});

  useEffect(() => {
    if (!available) return;
    loadContacts();
    loadIdentities();
  }, [available, loadContacts, loadIdentities]);

  const idents = writableIdentities(identities.items);
  const shown = contacts.items.map((c) => {
    const s = saved[c.id];
    return s && (s.revision ?? 0) > (c.revision ?? 0) ? s : c;
  });
  const onSaved = (c: Contact) => setSaved((all) => ({ ...all, [c.id]: c }));
  const onRemove = (c: Contact, identity: Identity) =>
    start({ op: 'remove', contactId: c.id, identityId: identity.id }, `Remove ${nameOf(c)} from ${identity.display_name}`);

  let list;
  if (state === 'forbidden') list = <Forbidden />;
  else if (!available) {
    list = <Unavailable title="Contacts are not available" body="Contacts will appear here once the Backend provides them." />;
  } else if (contacts.status === 'error') {
    list = online ? <ErrorState title="Could not load contacts" body={contacts.error ?? undefined} requestId={contacts.requestId} /> : <Offline />;
  } else if (contacts.status !== 'ready') {
    list = online ? <Loading label="Loading contacts" /> : <Offline />;
  } else if (shown.length === 0) {
    list = <Empty title="No contacts" body="Contacts you are authorized to see appear here." />;
  } else {
    list = (
      <ul className="conv-list" aria-label="Contacts">
        {shown.map((c) => (
          <li key={c.id} className="conv contact-row" data-testid="contact">
            <span className="conv-title">{nameOf(c)}</span>
            {!writes && c.favourite && <span className="conv-meta">Favourite</span>}
            <span className="conv-meta">
              {c.label ? `Advertises as ${c.display_name} · ` : ''}
              Key {c.public_key_prefix}… · {c.last_heard_at ? `last heard ${fmtTime(c.last_heard_at)}` : 'not heard yet'}
            </span>
            {writes && <ContactControls c={c} idents={idents} onSaved={onSaved} onRemove={onRemove} />}
          </li>
        ))}
      </ul>
    );
  }

  let add = null;
  if (writes) {
    if (identities.status === 'error') add = <ErrorState title="Could not load your identities" body="Adding a contact needs them." />;
    else if (identities.status !== 'ready') add = <Loading label="Loading identities" />;
    else if (idents.length === 0) {
      add = <Unavailable title="No Companion can take contacts" body="None of your identities has a Companion the Backend can write to." />;
    } else add = <AddContactForm idents={idents} contacts={contacts.items} onAdd={(body, what) => start({ op: 'add', body }, what)} />;
  }

  return (
    <section className="split" aria-labelledby="h-contacts">
      <div className="pane pane-list">
        <p className="secondary-link">
          <Link to="/chats">Back to Chats</Link>
        </p>
        <h1 id="h-contacts">Contacts</h1>
        {list}
        {writes && records.length > 0 && (
          <section aria-labelledby="h-contact-writes">
            <h2 id="h-contact-writes" className="conv-heading">
              Changes on your Companions
            </h2>
            <ul className="conv-list">
              {records.map((r) => (
                <WriteLine key={r.key} rec={r} onCheckAgain={checkAgain} onUpdate={updateWrite} />
              ))}
            </ul>
          </section>
        )}
        {add}
      </div>
      <section className="pane pane-detail" aria-label="Contact detail">
        <p className="state-body">Nothing selected.</p>
      </section>
    </section>
  );
}
