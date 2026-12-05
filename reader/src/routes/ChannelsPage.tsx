import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { AmbiguousSendError, ApiError } from '../api/client';
import type { Channel, ChannelAdd, ChannelCatalogueEntry, ChannelInvite, ChannelSource, Identity } from '../api/types';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';
import { useMessaging } from '../messaging/MessagingContext';
import { CompanionPicker, chosenIdentity, useDeviceWrites, writableIdentities, WriteList } from '../writes/deviceWrites';

/*
 * The Channels page and the Reader's channel writes on the Backend path.
 *
 * Every write control is rendered only when the session advertises
 * `contact_channel_writes` as `available` (the client refuses the calls
 * otherwise too). Join (from the catalogue), Add (a private channel by name
 * and key, or a pasted invite link) and Leave are device writes to one
 * identity's Companion, with the send safety of ../writes/deviceWrites.tsx.
 * Share mints an invite link with the Backend's expiry and use limit.
 *
 * The key is write-only: it is sent once, in the JSON body (never in a URL),
 * the input is cleared when the form is submitted, and it is never shown,
 * logged or put in a write's description. The request that carries it is kept
 * in memory only while "Check again" may still need it.
 *
 * Not part of this page: writes made directly over Bluetooth or USB to a
 * connected device (the contract reports none of them), and scanning an
 * invite's QR code with the camera (a pasted link only).
 */

/** The contract's limits for a channel added by key. */
export const CHANNEL_NAME_MAX_BYTES = 32;
const CHANNEL_KEY = /^[0-9a-f]{32}$/;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
};

/* ------------------------------------------------------------ device writes */

type WriteRequest =
  | { op: 'add'; body: ChannelAdd }
  | { op: 'leave'; channelId: string; identityId: string };

function useChannelWrites(reload: () => void) {
  const { api } = useAuth();
  const send = useCallback(
    async (req: WriteRequest, key: string) =>
      (req.op === 'add'
        ? await api.addChannel(req.body, key)
        : await api.leaveChannel(req.channelId, req.identityId, key)
      ).write.device_write,
    [api],
  );
  return useDeviceWrites(send, reload);
}

/* ------------------------------------------------------------ the catalogue */

interface CatalogueState {
  status: 'idle' | 'ready' | 'error';
  items: ChannelCatalogueEntry[];
  error: string | null;
}

function useCatalogue(enabled: boolean) {
  const { api } = useAuth();
  const [state, setState] = useState<CatalogueState>({ status: 'idle', items: [], error: null });
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const load = useCallback(() => {
    // Until the first answer the status stays idle, which the form shows as loading.
    if (!enabled) return;
    api.listChannelCatalogue().then(
      (c) => {
        if (alive.current) setState({ status: 'ready', items: c.items, error: null });
      },
      (e: unknown) => {
        if (alive.current) setState((s) => ({ ...s, status: 'error', error: e instanceof Error ? e.message : null }));
      },
    );
  }, [api, enabled]);
  useEffect(() => {
    load();
  }, [load]);
  return { catalogue: state, loadCatalogue: load };
}

/* ------------------------------------------------------------ share */

function InviteBox({ name, invite, onDone }: { name: string; invite: ChannelInvite; onDone: () => void }) {
  const canCopy = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function';
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <div className="confirm" role="group" aria-label={`Invite to ${name}`}>
      <p>Invite link</p>
      <p>
        <code className="invite-link" data-testid="invite-link">
          {invite.invite}
        </code>
      </p>
      <p data-testid="invite-limits">
        Expires {fmtTime(invite.expires_at)}. {invite.max_uses === 1 ? 'Single use.' : `Up to ${invite.max_uses} uses.`}
      </p>
      <p className="state-meta">
        Anyone holding this link can join the channel until it expires or is used up. It carries no key.
      </p>
      {canCopy && (
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            navigator.clipboard.writeText(invite.invite).then(
              () => setCopy('copied'),
              () => setCopy('failed'),
            );
          }}
        >
          Copy link
        </button>
      )}
      <button type="button" className="btn btn-small btn-secondary" onClick={onDone}>
        Done
      </button>
      {copy !== 'idle' && (
        <p className="state-meta" role="status">
          {copy === 'copied' ? 'Copied.' : 'Could not copy. Select the link and copy it.'}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ one channel */

function ChannelControls({
  ch,
  idents,
  onLeave,
}: {
  ch: Channel;
  idents: Identity[];
  onLeave: (ch: Channel, identity: Identity) => void;
}) {
  const { api } = useAuth();
  const [mode, setMode] = useState<'idle' | 'leave'>('idle');
  const [picked, setPicked] = useState('');
  const [invite, setInvite] = useState<ChannelInvite | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const leaveFrom = chosenIdentity(idents, picked);
  // Sharing is the Backend's grant, not a consequence of reading the channel.
  const mayShare = ch.can_share === true;

  async function share() {
    setBusy(true);
    setMsg(null);
    setInvite(null);
    try {
      setInvite(await api.createChannelInvite(ch.id));
    } catch (e) {
      if (e instanceof AmbiguousSendError) {
        setMsg('Not shared: the Backend gave no usable answer, so no invite is shown. Share again mints a new one.');
      } else setMsg(`Not shared: ${e instanceof ApiError || e instanceof Error ? e.message : 'the request was refused.'}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="contact-controls">
      {mode === 'idle' && (
        <>
          {mayShare && (
            <button type="button" className="btn btn-small btn-secondary" aria-label={`Share ${ch.name}`} disabled={busy} onClick={() => void share()}>
              {busy ? 'Sharing…' : 'Share'}
            </button>
          )}
          {idents.length > 0 && (
            <button
              type="button"
              className="btn btn-small btn-secondary"
              aria-label={`Leave ${ch.name}`}
              onClick={() => {
                setPicked('');
                setMsg(null);
                setMode('leave');
              }}
            >
              Leave
            </button>
          )}
        </>
      )}
      {mode === 'leave' && (
        <div className="confirm" role="group" aria-label={`Confirm leaving ${ch.name}`}>
          <CompanionPicker idents={idents} value={picked} onChange={setPicked} label="Leave on the Companion of" id={`leave-${ch.id}`} />
          {leaveFrom && (
            <p>
              Leave {ch.name} on the Companion of {leaveFrom.display_name}? Only that Companion changes; the channel stays on any
              other Companion that carries it, and invites already given still work.
            </p>
          )}
          <button
            type="button"
            className="btn btn-small"
            disabled={!leaveFrom}
            onClick={() => {
              if (!leaveFrom) return;
              onLeave(ch, leaveFrom);
              setMode('idle');
            }}
          >
            {leaveFrom ? `Leave on ${leaveFrom.display_name}` : 'Leave'}
          </button>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => setMode('idle')}>
            Cancel
          </button>
        </div>
      )}
      {invite && <InviteBox name={ch.name} invite={invite} onDone={() => setInvite(null)} />}
      {msg && (
        <p className="state-meta" role="alert" data-testid="channel-refused">
          {msg}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ add */

type SourceKind = ChannelSource['kind'];
const SOURCE_KINDS: Array<{ id: SourceKind; label: string; action: string }> = [
  { id: 'catalogue', label: 'A channel you may join', action: 'Join channel' },
  { id: 'key', label: 'Private channel by name and key', action: 'Add channel' },
  { id: 'invite', label: 'Invite link', action: 'Redeem invite' },
];

function AddChannelForm({
  idents,
  catalogue,
  onAdd,
}: {
  idents: Identity[];
  catalogue: CatalogueState;
  onAdd: (body: ChannelAdd, what: string) => void;
}) {
  const [picked, setPicked] = useState('');
  const [kind, setKind] = useState<SourceKind>('catalogue');
  const [channelId, setChannelId] = useState('');
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [invite, setInvite] = useState('');
  const identity = chosenIdentity(idents, picked);

  const trimmedName = name.trim();
  const nameTooLong = utf8Bytes(trimmedName) > CHANNEL_NAME_MAX_BYTES;
  // Hex is case-free; the contract takes lower case only.
  const keyHex = key.trim().toLowerCase();
  const keyBad = keyHex !== '' && !CHANNEL_KEY.test(keyHex);

  let source: ChannelSource | null = null;
  let what = '';
  if (kind === 'catalogue') {
    const c = catalogue.items.find((x) => x.id === channelId);
    if (c) {
      source = { kind: 'catalogue', channel_id: c.id };
      what = `Join ${c.name}`;
    }
  } else if (kind === 'key') {
    if (trimmedName !== '' && !nameTooLong && CHANNEL_KEY.test(keyHex)) {
      source = { kind: 'key', name: trimmedName, key: keyHex };
      what = `Add private channel ${trimmedName}`;
    }
  } else if (invite.trim() !== '') {
    // The link is the Backend's to read: the Reader only trims it.
    source = { kind: 'invite', invite: invite.trim() };
    what = 'Redeem an invite';
  }
  const action = SOURCE_KINDS.find((k) => k.id === kind)!.action;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!identity || !source) return;
    onAdd({ identity_id: identity.id, source }, `${what} on ${identity.display_name}`);
    setChannelId('');
    setName('');
    setKey('');
    setInvite('');
  }

  return (
    <form className="composer" aria-labelledby="h-add-channel" onSubmit={submit} autoComplete="off">
      <h2 id="h-add-channel" className="conv-heading">
        Add a channel
      </h2>
      <CompanionPicker idents={idents} value={picked} onChange={setPicked} label="Add to the Companion of" id="add-channel-companion" />
      <fieldset className="contact-source">
        <legend>From</legend>
        {SOURCE_KINDS.map((k) => (
          <label key={k.id} className="contact-radio">
            <input type="radio" name="channel-source" value={k.id} checked={kind === k.id} onChange={() => setKind(k.id)} />
            {k.label}
          </label>
        ))}
      </fieldset>
      {kind === 'catalogue' &&
        (catalogue.status === 'error' ? (
          <p className="state-meta" role="alert">
            Could not load the channels you may join{catalogue.error ? `: ${catalogue.error}` : '.'}
          </p>
        ) : catalogue.status !== 'ready' ? (
          <p className="state-meta">Loading the channels you may join…</p>
        ) : (
          <label className="composer-field" htmlFor="add-channel-id">
            Channel
            <select id="add-channel-id" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
              <option value="">Choose a channel</option>
              {catalogue.items.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.visibility}){c.joined ? ' · on a Companion of yours' : ''}
                </option>
              ))}
            </select>
          </label>
        ))}
      {kind === 'key' && (
        <>
          <label className="composer-field" htmlFor="add-channel-name">
            Name
            <input id="add-channel-name" className="contact-input" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {nameTooLong && <p className="state-meta" role="alert">A channel name is at most {CHANNEL_NAME_MAX_BYTES} bytes.</p>}
          <label className="composer-field" htmlFor="add-channel-key">
            Key (32 hex digits)
            <input
              id="add-channel-key"
              className="contact-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          {keyBad && <p className="state-meta" role="alert">A key is 32 hex digits.</p>}
          <p className="state-meta">The key is sent once and never shown again. You can share the channel afterwards as an invite.</p>
        </>
      )}
      {kind === 'invite' && (
        <label className="composer-field" htmlFor="add-channel-invite">
          Paste the invite link
          <input
            id="add-channel-invite"
            className="contact-input"
            autoComplete="off"
            spellCheck={false}
            placeholder="mecon-channel:v1?invite=…"
            value={invite}
            onChange={(e) => setInvite(e.target.value)}
          />
        </label>
      )}
      <button type="submit" className="btn" disabled={!identity || !source}>
        {action}
      </button>
    </form>
  );
}

/* ------------------------------------------------------------ page */

export function ChannelsPage() {
  const { session } = useAuth();
  const online = useOnline();
  const m = useMessaging();
  const { channels, identities, loadChannels, loadIdentities } = m;
  const state = session?.capabilities.messaging ?? 'unavailable';
  const available = state === 'available';
  // Truthful UI: no write control at all unless the Backend serves the writes.
  const writes = available && session?.capabilities.contact_channel_writes === 'available';
  const { catalogue, loadCatalogue } = useCatalogue(writes);
  const reload = useCallback(() => {
    loadChannels();
    loadCatalogue();
  }, [loadChannels, loadCatalogue]);
  const { records, start, checkAgain, updateWrite } = useChannelWrites(reload);

  useEffect(() => {
    if (!available) return;
    loadChannels();
    loadIdentities();
  }, [available, loadChannels, loadIdentities]);

  const idents = writableIdentities(identities.items);
  const onLeave = (ch: Channel, identity: Identity) =>
    start({ op: 'leave', channelId: ch.id, identityId: identity.id }, `Leave ${ch.name} on ${identity.display_name}`);

  let list;
  if (state === 'forbidden') list = <Forbidden />;
  else if (!available) {
    list = <Unavailable title="Channels are not available" body="Channels will appear here once the Backend provides them." />;
  } else if (channels.status === 'error') {
    list = online ? <ErrorState title="Could not load channels" body={channels.error ?? undefined} requestId={channels.requestId} /> : <Offline />;
  } else if (channels.status !== 'ready') {
    list = online ? <Loading label="Loading channels" /> : <Offline />;
  } else if (channels.items.length === 0) {
    list = <Empty title="No channels" body="Channels you are authorized to read appear here." />;
  } else {
    list = (
      <ul className="conv-list" aria-label="Channels">
        {channels.items.map((ch) => (
          <li key={ch.id} className="conv contact-row" data-testid="channel">
            <span className="conv-title">{ch.name}</span>
            <span className="conv-meta">
              {ch.visibility === 'private' ? 'Private' : 'Public'} channel{ch.hash ? ` · hash ${ch.hash}` : ''}
            </span>
            {writes && <ChannelControls ch={ch} idents={idents} onLeave={onLeave} />}
          </li>
        ))}
      </ul>
    );
  }

  let add = null;
  if (writes) {
    if (identities.status === 'error') add = <ErrorState title="Could not load your identities" body="Adding a channel needs them." />;
    else if (identities.status !== 'ready') add = <Loading label="Loading identities" />;
    else if (idents.length === 0) {
      add = <Unavailable title="No Companion can take channels" body="None of your identities has a Companion the Backend can write to." />;
    } else add = <AddChannelForm idents={idents} catalogue={catalogue} onAdd={(body, what) => start({ op: 'add', body }, what)} />;
  }

  return (
    <section className="split" aria-labelledby="h-channels">
      <div className="pane pane-list">
        <p className="secondary-link">
          <Link to="/chats">Back to Chats</Link>
        </p>
        <h1 id="h-channels">Channels</h1>
        {list}
        {writes && (
          <WriteList records={records} headingId="h-channel-writes" testId="channel-write" onCheckAgain={checkAgain} onUpdate={updateWrite} />
        )}
        {add}
      </div>
      <section className="pane pane-detail" aria-label="Channel detail">
        <p className="state-body">Nothing selected.</p>
      </section>
    </section>
  );
}
