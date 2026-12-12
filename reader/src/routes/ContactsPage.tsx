import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';
import type { Contact, ContactAdd, ContactWrite, ContactSource, Identity } from '../api/types';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';
import { useMessaging } from '../messaging/MessagingContext';
import { shownContacts } from './contactList';
import {
  CompanionPicker,
  chosenIdentity,
  useDeviceWrites,
  writableIdentities,
  WriteList,
} from '../writes/deviceWrites';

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
 * Send safety for the device writes (add, remove) is shared with the Channels
 * page in ../writes/deviceWrites.tsx: one Idempotency-Key per user action, an
 * ambiguous answer shown as unknown, and "Check again" with the SAME key.
 */

/** The contract's label limit, in UTF-8 bytes. */
export const LABEL_MAX_BYTES = 64;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

const nameOf = (c: Contact) => c.label ?? c.display_name;

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
};

/* ------------------------------------------------------------ device writes */

type WriteRequest =
  | { op: 'add'; body: ContactAdd }
  | { op: 'remove'; contactId: string; identityId: string };

function useContactWrites(onAnswer: (req: WriteRequest, write: ContactWrite) => void) {
  const { api } = useAuth();
  const { loadContacts } = useMessaging();
  const send = useCallback(
    async (req: WriteRequest, key: string) => {
      const { write } = req.op === 'add' ? await api.addContact(req.body, key) : await api.removeContact(req.contactId, req.identityId, key);
      onAnswer(req, write);
      return write.device_write;
    },
    [api, onAnswer],
  );
  return useDeviceWrites(send, loadContacts);
}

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
  // Contacts the user added or changed in this session, from the `contact` of each write answer. They are listed
  // even when the loaded pages (cut at the Reader's page cap) do not carry them, until a loaded page does.
  // Answers of PATCH /contacts/{id}, shown until the list carries the same or a newer revision.
  const [saved, setSaved] = useState<Record<string, Contact>>({});
  const [mine, setMine] = useState<Record<string, Contact>>({});
  const onAnswer = useCallback((req: WriteRequest, w: ContactWrite) => {
    const gone = req.op === 'remove' && (w.contact === null || w.device_write.status === 'applied');
    const id = req.op === 'remove' ? req.contactId : null;
    setMine((all) => {
      const next = { ...all };
      if (gone && id) delete next[id];
      else if (w.contact) next[w.contact.id] = w.contact;
      return next;
    });
    if (gone && id) {
      setSaved((all) => {
        const next = { ...all };
        delete next[id];
        return next;
      });
    }
  }, []);
  const { records, start, checkAgain, updateWrite } = useContactWrites(onAnswer);

  useEffect(() => {
    if (!available) return;
    loadContacts();
    loadIdentities();
  }, [available, loadContacts, loadIdentities]);

  const idents = writableIdentities(identities.items);
  const shown = shownContacts(contacts.items, mine, saved);
  const onSaved = (c: Contact) => {
    setSaved((all) => ({ ...all, [c.id]: c }));
    setMine((all) => (c.id in all ? { ...all, [c.id]: c } : all));
  };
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
      <>
      {contacts.nextCursor && (
        <p className="state-meta" data-testid="contacts-truncated">
          Showing the first {contacts.items.length.toLocaleString('en')} contacts. Your own contacts and the ones you add are listed first.
        </p>
      )}
      <ul className="conv-list" aria-label="Contacts">
        {shown.map((c) => (
          <li key={c.id} className="conv contact-row" data-testid="contact">
            <span className="conv-title">{nameOf(c)}</span>
            {!writes && c.favourite && <span className="conv-meta">Favourite</span>}
            <span className="conv-meta">
              {c.label ? `Advertises as ${c.display_name} · ` : ''}
              Key {c.public_key_prefix}… · {c.last_heard_at ? `last heard ${fmtTime(c.last_heard_at)}` : 'not heard yet'}
            </span>
            <Link to={`/chats/contact/${encodeURIComponent(c.id)}`} state={{ contact: c }} className="secondary-link" aria-label={`Message ${nameOf(c)}`}>
              Message
            </Link>
            {writes && <ContactControls c={c} idents={idents} onSaved={onSaved} onRemove={onRemove} />}
          </li>
        ))}
      </ul>
      </>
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
        {writes && (
          <WriteList records={records} headingId="h-contact-writes" testId="contact-write" onCheckAgain={checkAgain} onUpdate={updateWrite} />
        )}
        {add}
      </div>
      <section className="pane pane-detail" aria-label="Contact detail">
        <p className="state-body">Nothing selected.</p>
      </section>
    </section>
  );
}
