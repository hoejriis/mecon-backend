import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';
import type { CapabilityState, Contact, Conversation, Message, RegionScope, Target } from '../api/types';
import { Empty, ErrorState, Forbidden, Loading, Offline, Unavailable, useOnline } from '../components/States';
import { PATH_LABEL, describeAttempt, pathOf, type LocalAttempt } from '../messaging/attemptStatus';
import { useMessaging } from '../messaging/MessagingContext';
import { useDevices } from '../device/DeviceContext';
import { directoryOf } from '../messaging/directory';
import { ownsIdentity } from '../messaging/localPath';
import { isAtBottom, scrollAction, type ThreadShape } from '../messaging/threadScroll';
import { budgetFor, budgetLine, utf8Bytes, type SendOptionsBudget } from '../messaging/textBudget';
import { chooseSender, offeredSenders } from '../messaging/sender';
import { byBreadth, scopeChoice } from '../messaging/regionScope';
import { SendPathControls, useSendPath, viaLabel } from './SendPathControls';

/*
 * Filter chips. Rooms is deliberately absent: it is rendered only when a
 * session capability says rooms exist, and the contract has none yet.
 */
const FILTERS = [
  { id: 'all', label: 'All', empty: 'No conversations' },
  { id: 'unread', label: 'Unread', empty: 'No unread conversations' },
  { id: 'dms', label: 'DMs', empty: 'No direct messages' },
  { id: 'channels', label: 'Channels', empty: 'No channels' },
] as const;
type FilterId = (typeof FILTERS)[number]['id'];

/** Shown while a throttled load-more waits for its retry. */
const BUSY_TEXT = 'The server is busy; trying again shortly.';

export function filterConversations(items: Conversation[], filter: FilterId): Conversation[] {
  switch (filter) {
    case 'unread':
      return items.filter((c) => c.unread_count > 0);
    case 'dms':
      return items.filter((c) => c.target.kind === 'contact');
    case 'channels':
      return items.filter((c) => c.target.kind === 'channel');
    default:
      return items;
  }
}

/**
 * The title a conversation is shown under. A direct conversation is named like its contact (the caller's label, else the
 * name the contact advertises), as the contact route names it, wherever the Reader has loaded that contact; otherwise,
 * and for a channel, the Backend's own title stands (Issue #532).
 */
export function conversationTitle(c: Conversation, contactsById: ReadonlyMap<string, Contact>): string {
  if (c.target.kind !== 'contact') return c.title;
  const k = contactsById.get(c.target.id);
  return k ? (k.label ?? k.display_name) : c.title;
}

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
};

/* ------------------------------------------------------------------ list */

export function ChatsList({ state }: { state: CapabilityState }) {
  const [filter, setFilter] = useState<FilterId>('all');
  const online = useOnline();
  const current = FILTERS.find((f) => f.id === filter)!;
  const m = useMessaging();
  const { conversations, channels, contacts } = m;
  const { loadConversations, loadChannels, loadIdentities, loadContacts } = m;
  const contactsById = useMemo(() => new Map(contacts.items.map((k) => [k.id, k] as const)), [contacts.items]);
  const available = state === 'available';

  useEffect(() => {
    if (!available) return;
    loadConversations();
    loadChannels();
    loadIdentities();
    loadContacts();
  }, [available, loadConversations, loadChannels, loadIdentities, loadContacts]);

  const shown = useMemo(() => filterConversations(conversations.items, filter), [conversations.items, filter]);
  // Channels the caller may read but that have no conversation yet.
  const channelsWithoutChat = useMemo(() => {
    // Only once every conversation page is loaded: a channel whose conversation is on a page not loaded yet is not
    // empty, and listing it as "no messages yet" would show most of a large account's channels as empty.
    if (conversations.nextCursor) return [];
    const have = new Set(conversations.items.filter((c) => c.target.kind === 'channel').map((c) => c.target.id));
    return channels.items.filter((ch) => !have.has(ch.id));
  }, [conversations.items, conversations.nextCursor, channels.items]);
  const showEmptyChannels = filter === 'channels' || filter === 'all';

  let list;
  if (state === 'forbidden') list = <Forbidden />;
  else if (!available) {
    list = <Unavailable body="Messaging is not provided by this Backend yet." />;
  } else if (conversations.status === 'error') {
    list = online ? (
      <ErrorState title="Could not load conversations" body={conversations.error ?? undefined} requestId={conversations.requestId} />
    ) : (
      <Offline />
    );
  } else if (conversations.status !== 'ready') {
    list = online ? <Loading label="Loading conversations" /> : <Offline />;
  } else if (shown.length === 0 && !(showEmptyChannels && channelsWithoutChat.length > 0)) {
    list = (
      <Empty
        title={current.empty}
        body={
          conversations.nextCursor
            ? 'Nothing among the conversations loaded so far. Load more to look further back.'
            : 'Conversations you are authorized to see appear here.'
        }
      />
    );
  } else {
    list = (
      <ul className="conv-list">
        {shown.map((c) => (
          <li key={c.id}>
            <Link to={`/chats/c/${encodeURIComponent(c.id)}`} className="conv row-line">
              {/* The spaces between the spans are not drawn (they sit between flex items), but keep the
                  link's accessible name from running the title, its facts and the unread count together. */}
              <span className="conv-title row-title">{conversationTitle(c, contactsById)}</span>{' '}
              <span className="conv-meta row-meta">
                {c.target.kind === 'channel' ? 'Channel' : 'Direct'} · {fmtTime(c.last_activity_at)}
              </span>
              {c.unread_count > 0 && ' '}
              {c.unread_count > 0 && (
                <span className="conv-unread">
                  {c.unread_count}{' '}
                  <span className="sr-only">unread</span>
                </span>
              )}
            </Link>
          </li>
        ))}
        {showEmptyChannels &&
          channelsWithoutChat.map((ch) => (
            <li key={`ch-${ch.id}`}>
              <Link to={`/chats/channel/${encodeURIComponent(ch.id)}`} className="conv row-line">
                <span className="conv-title row-title">{ch.name}</span>{' '}
                <span className="conv-meta row-meta">Channel · {ch.visibility} · no messages yet</span>
              </Link>
            </li>
          ))}
      </ul>
    );
  }

  return (
    <>
      <div className="chip-row" role="group" aria-label="Filter conversations">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className="chip"
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>
      <section className="list-region" aria-label={`${current.label} conversations`}>
        {list}
        {available && conversations.nextCursor && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={conversations.loadingMore}
            onClick={m.loadMoreConversations}
          >
            {conversations.loadingMore ? 'Loading…' : 'Load more conversations'}
          </button>
        )}
        {available && conversations.nextCursor && conversations.busy && (
          <p role="status">{BUSY_TEXT}</p>
        )}
      </section>
      {available && <LiveStatus />}
      <p className="secondary-link">
        <Link to="/chats/contacts">Contacts</Link>
        {' · '}
        <Link to="/chats/channels">Channels</Link>
      </p>
    </>
  );
}

function LiveStatus() {
  const { streamStatus } = useMessaging();
  const { session } = useAuth();
  const eventsCap = session?.capabilities.events;
  let text: string;
  if (eventsCap !== 'available') text = 'Live updates are not available; the list updates when you reload it.';
  else if (streamStatus === 'live') text = 'Live updates connected.';
  else if (streamStatus === 'stopped') text = 'Live updates stopped.';
  else text = 'Live updates reconnecting…';
  return <p className="state-meta live-status">{text}</p>;
}

/* --------------------------------------------------------------- detail */

function sourceLabel(m: Message): string {
  return m.source_path === 'backend' ? 'Backend' : m.source_path === 'ble' ? 'Bluetooth' : 'unknown source';
}

/**
 * Delivery evidence on an outbound message the Backend transmitted. `heard` is present only when the Backend serves
 * the send extensions, so an older Backend gets no extra text. It is evidence of an echo, never an acknowledgement:
 * the DM ack is the attempt's own status, shown by AttemptLine.
 */
function heardLabel(m: Message): string | null {
  if (m.direction !== 'outbound') return null;
  if (!m.heard) return m.relay_origin ? `Sent via ${m.relay_origin.label}` : null;
  // A relayed message already says "Sent via <repeater>", so the heard part drops its own "Sent".
  const lead = m.relay_origin ? `Sent via ${m.relay_origin.label}` : 'Sent';
  return m.heard.count > 0 ? `${lead} · heard by ${m.heard.count}` : `${lead} · not heard by any observer yet`;
}

function AttemptLine({ a, targetKind }: { a: LocalAttempt; targetKind: Target['kind'] }) {
  const m = useMessaging();
  const online = useOnline();
  const [confirming, setConfirming] = useState(false);
  const [blockedMsg, setBlockedMsg] = useState<string | null>(null);
  const v = describeAttempt(a, targetKind, fmtTime);
  const identity = m.identities.items.find((i) => i.id === a.request.identity_id) ?? null;
  // Send again is explicit, and so is its path: it starts on the path this attempt used, and only the user changes it.
  const path = useSendPath({
    identity,
    target: a.request.target,
    online,
    sendState: m.sendState,
    directory: directoryOf(m),
    initial: { path: pathOf(a), to: a.localTarget },
  });
  const canAgain = v.canSendAgain && !a.supersededBy && (m.sendState === 'available' || path.avail.length > 0);
  return (
    <div className={`attempt tone-${v.tone}`} data-path={pathOf(a)}>
      <p className="attempt-status">
        <span className="attempt-label">{v.label}</span>
        {v.detail && <span className="attempt-detail"> {v.detail}</span>}
      </p>
      {v.relayNote && (
        <p className="state-meta" data-testid="attempt-relay">
          {v.relayNote}
        </p>
      )}
      {v.facts && (
        <p className="state-meta" data-testid="attempt-facts">
          {v.facts}
        </p>
      )}
      {a.supersededBy && <p className="state-meta">Sent again as a new attempt.</p>}
      {v.canRecheck && !a.supersededBy && (
        <button type="button" className="btn btn-small" onClick={() => m.recheck(a.clientAttemptId)}>
          Check status
        </button>
      )}
      {canAgain && !confirming && (
        <button type="button" className="btn btn-small btn-secondary" onClick={() => setConfirming(true)}>
          Send again
        </button>
      )}
      {canAgain && confirming && (
        <div className="confirm" role="group" aria-label="Confirm sending again">
          {v.mayHaveTransmitted && (
            <p>
              The earlier attempt may already have been transmitted. Sending again creates a new attempt and the
              recipient could receive the message twice.
            </p>
          )}
          <p>
            The earlier attempt went through {viaLabel(a)}. Choose where the new attempt goes; the Reader never changes
            it for you.
          </p>
          <SendPathControls s={path} target={a.request.target} idPrefix={`again-${a.clientAttemptId}`} />
          {blockedMsg && (
            <p className="state-meta" role="alert">
              {blockedMsg}
            </p>
          )}
          <button
            type="button"
            className="btn btn-small"
            disabled={!path.route || !!path.blocked}
            onClick={() => {
              const r = m.sendAgain(a.clientAttemptId, path.route!);
              if (r.ok) setConfirming(false);
              else setBlockedMsg(r.reason);
            }}
          >
            Send as a new attempt
          </button>
          <button type="button" className="btn btn-small btn-secondary" onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function Bubble({
  text,
  out,
  meta,
  children,
}: {
  text: string;
  out: boolean;
  meta: string;
  children?: React.ReactNode;
}) {
  return (
    <li className={out ? 'msg msg-out' : 'msg msg-in'}>
      <p className="msg-meta">{meta}</p>
      <p className="msg-text">{text}</p>
      {children}
    </li>
  );
}

function MessageThread({ conversation, target }: { conversation: Conversation | null; target: Target }) {
  const m = useMessaging();
  const online = useOnline();
  const id = conversation?.id ?? null;
  const page = id ? m.messagesFor(id) : null;
  const attempts = m.attemptsFor(target);
  const { openConversation, loadMessages, markRead } = m;
  const unread = conversation?.unread_count ?? 0;
  const newestId = page?.status === 'ready' ? (page.items[0]?.message_id ?? null) : null;

  useEffect(() => {
    if (!id) return;
    openConversation(id);
    loadMessages(id);
    return () => openConversation(null);
  }, [id, openConversation, loadMessages]);

  // Opening a conversation with unread messages marks it read up to the newest
  // loaded message. Once per (conversation, message); failures are not retried.
  useEffect(() => {
    if (id && unread > 0 && newestId) markRead(id, newestId);
  }, [id, unread, newestId, markRead]);

  const idents = m.identities.items;
  const nameOf = (identityId: string | null) =>
    idents.find((i) => i.id === identityId)?.display_name ?? 'You';

  // Server attempt id -> local attempt, so one message shows one status line.
  const byAttempt = new Map<string, LocalAttempt>();
  for (const a of attempts) {
    byAttempt.set(a.clientAttemptId, a);
    if (a.attempt) byAttempt.set(a.attempt.id, a);
  }
  const merged = new Set<string>();
  const chronological = page ? [...page.items].reverse() : [];
  for (const msg of chronological) {
    const a = msg.attempt_id ? byAttempt.get(msg.attempt_id) : undefined;
    if (a) merged.add(a.clientAttemptId);
  }
  const pending = attempts.filter((a) => !merged.has(a.clientAttemptId));

  // Scroll: open at the newest message, follow only from the bottom, keep the
  // reader's place when older messages load, and offer a jump otherwise.
  const threadRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastShape = useRef<ThreadShape | null>(null);
  const lastHeight = useRef(0);
  const [announced, setAnnounced] = useState(false);
  const lastMsg = chronological[chronological.length - 1];
  const shape: ThreadShape = {
    key: id ?? `${target.kind}:${target.id}`,
    ready: !id || page?.status === 'ready',
    oldest: chronological[0]?.message_id ?? pending[0]?.clientAttemptId ?? null,
    newestHistory: lastMsg?.message_id ?? null,
    newestHistoryIsOwn: Boolean(lastMsg?.attempt_id && byAttempt.has(lastMsg.attempt_id)),
    pending: pending.length,
  };
  const toBottom = () => {
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setAnnounced(false);
  };
  useLayoutEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    const action = scrollAction(lastShape.current, shape, atBottom.current);
    if (action === 'bottom') toBottom();
    else if (action === 'keep-place') el.scrollTop += el.scrollHeight - lastHeight.current;
    else if (action === 'announce') setAnnounced(true);
    if (shape.ready) lastShape.current = shape;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the shape's fields are the dependencies
  }, [shape.key, shape.ready, shape.oldest, shape.newestHistory, shape.newestHistoryIsOwn, shape.pending]);
  // After every render: the height a later prepend is measured against.
  useLayoutEffect(() => {
    if (threadRef.current) lastHeight.current = threadRef.current.scrollHeight;
  });
  // The thread's own height changes (a phone's keyboard opens, the composer grows): a reader at the newest
  // message stays there; one reading older history keeps their place.
  useEffect(() => {
    const el = threadRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (atBottom.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const onScroll = () => {
    const el = threadRef.current;
    if (!el) return;
    atBottom.current = isAtBottom(el);
    if (atBottom.current) setAnnounced(false);
  };

  let history = null;
  if (id && page) {
    if (page.status === 'error') {
      history = online ? (
        <ErrorState title="Could not load messages" body={page.error ?? undefined} requestId={page.requestId} />
      ) : (
        <Offline />
      );
    } else if (page.status !== 'ready') {
      history = online ? <Loading label="Loading messages" /> : <Offline />;
    } else if (chronological.length === 0) {
      history = <Empty title="No messages yet" />;
    }
  } else if (!id) {
    history = <Empty title="No messages yet" body="Messages appear here after the first one is sent or heard." />;
  }

  return (
    <>
      <div className="thread" ref={threadRef} onScroll={onScroll}>
        {page?.nextCursor && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={page.loadingMore}
            onClick={() => m.loadOlderMessages(id!)}
          >
            {page.loadingMore ? 'Loading…' : 'Load older messages'}
          </button>
        )}
        {page?.nextCursor && page.busy && (
          <p role="status">{BUSY_TEXT}</p>
        )}
        {history}
        <ol className="msg-list" aria-label="Messages">
          {chronological.map((msg) => {
            const out = msg.direction === 'outbound';
            // Channel traffic has no identity: sender_label is all there is.
            const sender = out
              ? msg.identity_id
                ? nameOf(msg.identity_id)
                : 'You'
              : (msg.sender_label ?? 'Unknown sender');
            const a = msg.attempt_id ? byAttempt.get(msg.attempt_id) : undefined;
            const heard = heardLabel(msg);
            return (
              <Bubble
                key={msg.message_id}
                out={out}
                text={msg.content.text}
                meta={`${sender} · ${fmtTime(msg.observed_at)} · via ${sourceLabel(msg)}${heard ? ` · ${heard}` : ''}`}
              >
                {a && <AttemptLine a={a} targetKind={target.kind} />}
              </Bubble>
            );
          })}
          {pending.map((a) => (
            <Bubble key={a.clientAttemptId} out text={a.request.content.text} meta={`You · not yet in history · via ${viaLabel(a)}`}>
              <AttemptLine a={a} targetKind={target.kind} />
            </Bubble>
          ))}
        </ol>
      </div>
      {/* Always present, so a screen reader hears the change. */}
      <p className="sr-only" role="status">
        {announced ? 'New messages below.' : ''}
      </p>
      {announced && (
        <button type="button" className="btn btn-secondary jump-latest" onClick={toBottom}>
          New messages below: jump to latest
        </button>
      )}
    </>
  );
}

/** What `GET /send-options` states for this identity, target and scope, where the Backend serves it. */
type SendOptionsState = SendOptionsBudget & {
  /** The scopes offered for this identity and target (the last ones read while a new scope is asked). */
  scopes: RegionScope[];
  /** The chosen scope is not offered for this identity and target (422 `scope_not_available`). */
  scopeRefused: boolean;
  retry(): void;
};

function useSendOptions(identityId: string | null, target: Target, scopeId: string | null): SendOptionsState {
  const { session, api } = useAuth();
  const served = session?.capabilities.send_extensions === 'available';
  const base = served && identityId ? `${identityId}\u0000${target.kind}\u0000${target.id}` : null;
  const key = base ? `${base}\u0000${scopeId ?? ''}` : null;
  const [got, setGot] = useState<{ key: string; value: SendOptionsBudget; refused: boolean } | null>(null);
  const [scopes, setScopes] = useState<{ base: string; list: RegionScope[] } | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!key || !base || !identityId) return;
    let live = true;
    api.getSendOptions(identityId, target, scopeId ?? undefined).then(
      (o) => {
        if (!live) return;
        setGot({ key, value: { status: 'ready', budget: o.budget }, refused: false });
        setScopes({ base, list: o.scopes });
      },
      (e: unknown) => {
        if (!live) return;
        const notServed = e instanceof ApiError && e.status === 404;
        const refused = e instanceof ApiError && e.code === 'scope_not_available';
        setGot({ key, value: notServed ? { status: 'not_served' } : { status: 'error' }, refused });
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key names the identity, target and scope
  }, [key, api, tries]);
  const value: SendOptionsBudget = !key ? { status: 'not_served' } : got?.key === key ? got.value : { status: 'loading' };
  /** Asks again after a failed read (not after a 404, which says the Backend does not serve it). */
  const retry = () => {
    if (value.status === 'error') {
      setGot(null);
      setTries((n) => n + 1);
    }
  };
  return {
    ...value,
    scopes: base && scopes?.base === base ? scopes.list : [],
    scopeRefused: Boolean(key && got?.key === key && got.refused),
    retry,
  };
}

function Composer({ target, defaultIdentityId }: { target: Target; defaultIdentityId: string | null }) {
  const m = useMessaging();
  const online = useOnline();
  const devices = useDevices();
  const [picked, setPicked] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const backendSend = m.sendState === 'available';
  // `can_send` is the Backend's permission. With Backend sending off it says nothing about a local path, where the
  // connected device's own identity sends; the device-ownership check (ownsIdentity) is what gates that path.
  // A receive-only identity is never offered (messaging/sender.ts).
  const sendable = offeredSenders(m.identities.items, backendSend);
  const ownedByDevice = backendSend
    ? undefined
    : sendable.find((i) =>
        Object.values(devices.handles).some((h) => ownsIdentity({ ownKey: h.getSnapshot().companion?.selfInfo?.publicKey ?? null }, i)),
      );
  const chosen = chooseSender({ offered: sendable, all: m.identities.items, picked, ownedByDevice, conversationIdentityId: defaultIdentityId });
  const text = m.draftText(target);
  const path = useSendPath({ identity: chosen, target, online, sendState: m.sendState, directory: directoryOf(m), initial: undefined, offered: sendable });
  // The scope is the user's choice for this sender; a new sender starts again at the default.
  const [scopePick, setScopePick] = useState<{ sender: string; id: string; widerConfirmed: boolean } | null>(null);
  const pick = scopePick && scopePick.sender === chosen?.id ? scopePick : null;
  const options = useSendOptions(chosen?.id ?? null, target, pick?.id ?? null);
  const onBackend = path.route?.path === 'backend';
  const scope = scopeChoice(onBackend ? options.scopes : [], pick?.id ?? null);
  const scopeBlocked = onBackend && ((scope.needsConfirm && !pick?.widerConfirmed) || options.scopeRefused || scope.pickGone);
  const budget = budgetFor({
    path: path.route?.path ?? null,
    targetKind: target.kind,
    options,
    deviceName: path.handle?.getSnapshot().companion?.selfInfo?.name,
  });
  const line = budgetLine(budget, utf8Bytes(text));
  const anyDevice = Object.keys(devices.handles).length > 0;
  // Connecting a device must stay reachable while the Backend cannot send: the connect buttons live in the composer.
  const canConnect = anyDevice || devices.hasApi('ble') || devices.hasApi('usb');

  if (m.sendState === 'forbidden') return <Forbidden title="Sending is not permitted" />;
  if (!backendSend && !canConnect) return <Unavailable title="Sending is not available" body="This Backend does not provide sending yet." />;
  if (m.identities.status === 'error') return <ErrorState title="Could not load your identities" body="Sending needs them." />;
  if (m.identities.status !== 'ready') return <Loading label="Loading identities" />;
  if (sendable.length === 0 && backendSend) {
    return <Unavailable title="No identity can send" body="None of your messaging identities is allowed to send." />;
  }
  const deviceName = path.handle?.getSnapshot().companion?.selfInfo?.name;
  const via = !path.route
    ? 'no path chosen yet'
    : path.route.path === 'backend'
      ? 'the Backend'
      : `${PATH_LABEL[path.route.path]}${deviceName ? `, through ${deviceName}` : ''}`;
  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        // Text over a known budget is refused here, never cut or split on the way.
        if (!path.route || !chosen || line.over || scopeBlocked) return;
        // The scope shown is the scope sent, by id: never the default, nor a wider one, in its place.
        const r = m.send(target, chosen.id, path.route, { scopeId: onBackend ? (scope.chosen?.id ?? null) : null });
        setRefusal(r.ok ? null : r.reason);
      }}
    >
      {sendable.length > 1 || (!chosen && sendable.length > 0) ? (
        <label className="composer-field">
          Send as
          <select value={chosen?.id ?? ''} onChange={(e) => setPicked(e.target.value)}>
            {!chosen && (
              <option value="" disabled>
                Choose who sends
              </option>
            )}
            {sendable.map((i) => (
              <option key={i.id} value={i.id}>
                {i.display_name} ({i.public_key_prefix})
              </option>
            ))}
          </select>
        </label>
      ) : chosen ? null : (
        <p className="state-meta">No messaging identity is known yet.</p>
      )}
      <SendPathControls s={path} target={target} idPrefix="compose" onChooseSender={setPicked} />
      {/* Who sends and how it travels, before anything is sent: the identity is not the transport. */}
      <p className="composer-summary" data-testid="composer-summary">
        <span className="composer-summary-label">From</span>{' '}
        {chosen ? `${chosen.display_name} (${chosen.public_key_prefix})` : 'nobody chosen yet'}
        <span aria-hidden="true"> · </span>
        <span className="composer-summary-label">Via</span> {via}
        {onBackend && (scope.chosen || scope.pickGone) && (
          <>
            <span aria-hidden="true"> · </span>
            <span className="composer-summary-label">Region</span> {scope.chosen ? scope.chosen.label : 'not chosen'}
          </>
        )}
        {path.route && path.route.path !== 'backend' && (
          // A device send carries no region scope: the firmware floods in the device's own region settings.
          <>
            <span aria-hidden="true"> · </span>
            <span className="composer-summary-label">Region</span> the device’s own setting
          </>
        )}
      </p>
      {onBackend && chosen && (scope.pickGone ? options.scopes.length > 0 : options.scopes.length > 1 && scope.chosen) && (
        <label className="composer-field">
          Region
          <select
            value={scope.chosen?.id ?? ''}
            onChange={(e) => setScopePick({ sender: chosen.id, id: e.target.value, widerConfirmed: false })}
          >
            {!scope.chosen && (
              <option value="" disabled>
                Choose a region
              </option>
            )}
            {byBreadth(options.scopes).map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
                {r.default ? ' (default)' : r.wider_than_default ? ' (wider than the default)' : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {onBackend && scope.needsConfirm && pick && (
        <label className="composer-confirm">
          <input
            type="checkbox"
            checked={pick.widerConfirmed}
            onChange={(e) => setScopePick({ ...pick, widerConfirmed: e.target.checked })}
          />{' '}
          Send in {scope.chosen?.label}, wider than the default{scope.fallback ? ` (${scope.fallback.label})` : ''}: more of the mesh carries it.
        </label>
      )}
      {onBackend && scope.pickGone && !options.scopeRefused && (
        <p className="state-meta" role="alert">
          The region you picked is no longer offered. Choose another; nothing is sent until you do.
          {options.scopes.length === 0 && (
            <>
              {' '}
              <button type="button" className="btn btn-small btn-secondary" onClick={() => setScopePick(null)}>
                Clear the region choice
              </button>
            </>
          )}
        </p>
      )}
      {onBackend && options.scopeRefused && (
        <p className="state-meta" role="alert">
          This region is not available for this send. Choose another; nothing is sent in a different region.
        </p>
      )}
      {/* The box, its byte count and a refusal stay together, in view at the bottom of a short composer. */}
      <div className="composer-entry">
        <div className="composer-row">
          <label className="composer-field composer-text">
            Message
            <textarea
              rows={1}
              value={text}
              aria-describedby="compose-budget"
              aria-invalid={line.over || undefined}
              onChange={(e) => m.setDraftText(target, e.target.value)}
              onFocus={options.retry}
            />
          </label>
          <button type="submit" className="btn" disabled={!chosen || text.trim() === '' || !path.route || !!path.blocked || line.over || scopeBlocked}>
            Send
          </button>
        </div>
        {/* Not a live region: the count is tied to the box (aria-describedby) and read on demand, not on every key. */}
        <p id="compose-budget" className={line.over ? 'state-meta budget budget-over' : 'state-meta budget'}>
          {line.text}
        </p>
        {/* Only the move into "too long" is announced: the alert is inserted once, when the text crosses the budget. */}
        {line.over && (
          <p className="sr-only" role="alert">
            Too long to send.
          </p>
        )}
        {refusal && (
          <p className="state-meta" role="alert" data-testid="send-refused">
            Not sent: {refusal} Your message is kept.
          </p>
        )}
      </div>
      {/* Location sharing is out of scope for the Reader API until its consent rules are settled: shown, not offered. */}
      <p className="state-meta" data-testid="location-unavailable">
        Share location: not available yet. Messages from here never include your location.
      </p>
    </form>
  );
}

function ConversationView({
  conversation,
  target,
  title,
}: {
  conversation: Conversation | null;
  target: Target;
  title: string;
}) {
  return (
    <div className="conv-view">
      <p className="secondary-link back-link">
        <Link to="/chats">Back to conversations</Link>
      </p>
      <h2 className="conv-heading">{title}</h2>
      <MessageThread conversation={conversation} target={target} />
      <Composer target={target} defaultIdentityId={conversation?.identity_id ?? null} />
    </div>
  );
}

function ConversationRoute() {
  const { conversationId = '' } = useParams();
  const { conversations, contacts, deepLinkFor, loadConversation } = useMessaging();
  const online = useOnline();
  const contactsById = useMemo(() => new Map(contacts.items.map((k) => [k.id, k] as const)), [contacts.items]);
  const listed = conversations.items.find((c) => c.id === conversationId) ?? null;
  const listSettled = conversations.status === 'ready' || conversations.status === 'error';
  // A deep link outside the loaded pages is fetched by id once the list has settled.
  useEffect(() => {
    if (!listed && listSettled) loadConversation(conversationId);
  }, [listed, listSettled, conversationId, loadConversation]);
  const link = deepLinkFor(conversationId);
  const conv = listed ?? (link?.status === 'ready' ? link.conversation : null);
  if (conv) {
    return <ConversationView key={conversationId} conversation={conv} target={conv.target} title={conversationTitle(conv, contactsById)} />;
  }
  let body;
  if (link?.status === 'notfound') {
    body = (
      <Unavailable
        title="Conversation not found"
        body="This conversation does not exist or is not available to your account."
      />
    );
  } else if (link?.status === 'error') {
    body = online ? (
      <ErrorState title="Could not load this conversation" body={link.error} requestId={link.requestId} />
    ) : (
      <Offline />
    );
  } else {
    body = online ? <Loading label="Loading conversation" /> : <Offline />;
  }
  return (
    <div className="conv-view">
      <p className="secondary-link back-link">
        <Link to="/chats">Back to conversations</Link>
      </p>
      {body}
    </div>
  );
}

function ChannelRoute() {
  const { channelId = '' } = useParams();
  const { channels, conversations } = useMessaging();
  const ch = channels.items.find((c) => c.id === channelId);
  const existing = conversations.items.find((c) => c.target.kind === 'channel' && c.target.id === channelId);
  if (existing) return <Navigate to={`/chats/c/${encodeURIComponent(existing.id)}`} replace />;
  if (channels.status !== 'ready') return <Loading label="Loading channel" />;
  if (!ch) return <Unavailable title="Channel not available" body="This channel is not available to your account." />;
  return (
    <ConversationView
      key={channelId}
      conversation={null}
      target={{ kind: 'channel', id: ch.id }}
      title={ch.name}
    />
  );
}

/**
 * A direct message to a contact, opened from Contacts (Issue #529). A contact already messaged opens its conversation;
 * one never messaged opens an empty conversation with the composer, and the first send creates the conversation.
 * The contact comes from the loaded list or, for one just added that the list does not carry yet, from the link's state.
 */
function ContactRoute() {
  const { contactId = '' } = useParams();
  const { state } = useLocation();
  const { contacts, conversations } = useMessaging();
  const passed = (state as { contact?: Contact } | null)?.contact;
  const contact = contacts.items.find((c) => c.id === contactId) ?? (passed?.id === contactId ? passed : undefined);
  const existing = conversations.items.find((c) => c.target.kind === 'contact' && c.target.id === contactId);
  if (existing) return <Navigate to={`/chats/c/${encodeURIComponent(existing.id)}`} replace />;
  if (!contact && contacts.status !== 'ready' && contacts.status !== 'error') return <Loading label="Loading contact" />;
  if (!contact) return <Unavailable title="Contact not available" body="This contact is not available to your account." />;
  return (
    <ConversationView
      key={contactId}
      conversation={null}
      target={{ kind: 'contact', id: contact.id }}
      title={contact.label ?? contact.display_name}
    />
  );
}

/**
 * The Chats workspace: the conversation list beside the open conversation. Both scroll on their own, and the conversation's
 * heading and composer stay where they are (the shared split-pane pattern). The list is one element for the whole workspace,
 * so opening a conversation never remounts it and it keeps its place, beside the conversation or, on a phone, behind it.
 */
function ChatsLayout() {
  const { session } = useAuth();
  const state: CapabilityState = session?.capabilities.messaging ?? 'unavailable';
  const available = state === 'available';
  const { pathname } = useLocation();
  const hasDetail = available && /^\/chats\/(c|channel|contact)\/[^/]+\/?$/.test(pathname);
  return (
    <section className={hasDetail ? 'split chats has-detail' : 'split chats'} aria-labelledby="h-chats">
      <div className="pane pane-list" data-testid="chats-list-pane">
        <h1 id="h-chats">Conversations</h1>
        <ChatsList state={state} />
      </div>
      <section className="pane pane-detail" aria-label="Chats detail">
        {hasDetail ? <Outlet /> : <p className="state-body">Nothing selected.</p>}
      </section>
    </section>
  );
}

export function ChatsRoutes() {
  return (
    <Routes>
      <Route element={<ChatsLayout />}>
        <Route path="c/:conversationId" element={<ConversationRoute />} />
        <Route path="channel/:channelId" element={<ChannelRoute />} />
        <Route path="contact/:contactId" element={<ContactRoute />} />
        <Route path="*" element={null} />
      </Route>
    </Routes>
  );
}
