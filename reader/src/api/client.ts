import type {
  ApiErrorBody,
  Capabilities,
  CapabilityState,
  ChannelAdd,
  ChannelCatalogue,
  ChannelInvite,
  ChannelInviteRequest,
  ChannelList,
  AssignmentOffer,
  AssignmentOfferList,
  ChannelWrite,
  Contact,
  ContactList,
  Conversation,
  ContactAdd,
  ContactUpdate,
  ContactWrite,
  ConversationList,
  DeviceList,
  DeviceWrite,
  Health,
  IdentityList,
  LoginStarted,
  LoginState,
  MessageList,
  ObservationSnapshot,
  ObserverList,
  LeaseIssued,
  LeaseKeyList,
  SendAttempt,
  SendOptions,
  SendRequest,
  Session,
  PushKey,
  PushPreferences,
  PushPreferencesUpdate,
  PushSubscriptionCreate,
  PushSubscriptionList,
  PushSubscriptionRecord,
} from './types';

export const API_BASE = '/api/reader/v1';
/** Live observation API, authorized projection (contracts/observations/v1). Same origin and session cookie. */
export const OBSERVATIONS_BASE = '/api/observations/v1/authorized';

/** A non-2xx answer (or an unreadable one) from the Backend. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly retryable: boolean;
  /** The `Retry-After` header in milliseconds, when the response had a usable one. */
  readonly retryAfterMs: number | null;
  /** `attempts_left` of a 422 `code_rejected` (a wrong sign-in code), else null. */
  readonly attemptsLeft: number | null;

  constructor(status: number, body: Partial<ApiErrorBody> | null, fallback: string, retryAfterMs: number | null = null) {
    super(body?.message || fallback);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.code ?? 'unknown';
    this.requestId = body?.request_id ?? null;
    this.retryable = body?.retryable ?? false;
    this.retryAfterMs = retryAfterMs;
    this.attemptsLeft = typeof body?.attempts_left === 'number' ? body.attempts_left : null;
  }
}

/** The alphabet of a sign-in confirmation code: no 0, 1, I, L or O. */
export const LOGIN_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const LOGIN_CODE_LENGTH = 8;
const LOGIN_CODE = new RegExp(`^[${LOGIN_CODE_ALPHABET}]{${LOGIN_CODE_LENGTH}}$`);

/**
 * The code as the Reader sends it: upper case, without spaces or hyphens, so
 * "abcd-2345" and "ABCD 2345" are the same code. The contract takes the code
 * "as the user typed it" (1 to 32 characters); this form is one of those.
 */
export function normaliseLoginCode(typed: string): string {
  return typed.replace(/[\s-]+/g, '').toUpperCase();
}

/** True when a normalised code has the shape the Backend issues (8 characters of the alphabet). */
export function isWellFormedLoginCode(normalised: string): boolean {
  return LOGIN_CODE.test(normalised);
}

/**
 * Thrown, before any request is made, when the session does not advertise
 * the capability an operation needs as `available`.
 */
export class CapabilityError extends Error {
  readonly capability: keyof Capabilities;
  readonly state: CapabilityState | 'unknown';
  constructor(capability: keyof Capabilities, state: CapabilityState | 'unknown') {
    super(`Capability ${capability} is ${state}`);
    this.name = 'CapabilityError';
    this.capability = capability;
    this.state = state;
  }
}

/**
 * A POST whose outcome the Reader cannot know: the request may or may not
 * have reached the Backend (network error, timeout, 5xx, unreadable answer).
 * Never a reason to mint a new attempt id.
 */
export class AmbiguousSendError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    super('The send request got no usable answer');
    this.name = 'AmbiguousSendError';
    this.cause = cause;
  }
}

export const SEND_TIMEOUT_MS = 20_000;

export interface PageOpts {
  cursor?: string | null;
  limit?: number;
}

export interface SendResult {
  attempt: SendAttempt;
  /** true for 201 (created), false for 200 (idempotent repeat of an existing attempt). */
  created: boolean;
}

/** The answer to a contact write that the Backend accepted. */
export interface ContactWriteResult {
  write: ContactWrite;
  /** true for 201 (accepted now), false for 200 (idempotent repeat of an accepted write). */
  created: boolean;
}

/** The answer to a channel write that the Backend accepted. */
export interface ChannelWriteResult {
  write: ChannelWrite;
  /** true for 201 (accepted now), false for 200 (idempotent repeat of an accepted write). */
  created: boolean;
}

/** The fixed form of an invite link (the contract's `ChannelInvite.invite`). */
const INVITE_LINK = /^mecon-channel:v1\?invite=[A-Za-z0-9_-]{22,128}$/;

export interface ApiClientOptions {
  fetchImpl?: typeof fetch;
  /** Capabilities to start from (tests); normally learned from GET /session. */
  initialCapabilities?: Capabilities | null;
  /** Abort a send POST after this long (ambiguous outcome). */
  sendTimeoutMs?: number;
  /** Called on any 401, before the error is thrown. */
  onUnauthorized?: () => void;
}

export interface ApiClient {
  getHealth(): Promise<Health>;
  startLogin(email: string): Promise<LoginStarted>;
  pollLogin(requestId: string): Promise<LoginState>;
  /**
   * Send the confirmation code of an approved login (normalised first). Resolves on 204, when the
   * Backend has set the session cookie; any other answer is an ApiError (404 ended or unknown,
   * 409 `not_approved`, 422 `code_rejected` with `attemptsLeft`, 429 `throttled` with `retryAfterMs`).
   */
  confirmLogin(requestId: string, code: string): Promise<void>;
  getSession(opts?: { signal?: AbortSignal }): Promise<Session>;
  logout(): Promise<void>;
  listDevices(): Promise<DeviceList>;
  // M2 (draft) operations. Each throws CapabilityError without a request unless
  // the needed capability is `available`.
  listIdentities(): Promise<IdentityList>;
  listConversations(page?: PageOpts): Promise<ConversationList>;
  /** One conversation; a 404 (not found or not visible) is an ApiError. */
  getConversation(conversationId: string): Promise<Conversation>;
  /**
   * Mark a conversation read up to a message id. State-changing: carries the
   * CSRF token. One request, no retry beyond the single csrf_failed refetch.
   */
  markConversationRead(conversationId: string, upTo: string): Promise<void>;
  listMessages(conversationId: string, page?: PageOpts): Promise<MessageList>;
  /** M2 draft: Backend contacts, one page. The Reader needs each one's `public_key_prefix` to find it on a connected device. */
  listContacts(page?: PageOpts): Promise<ContactList>;
  listChannels(): Promise<ChannelList>;
  /**
   * M4 draft: what a send as this identity to this target can carry (the text budget, scopes and
   * paths), for `scopeId` or else the default scope. Needs `send_extensions`. Reads only; sends nothing.
   */
  getSendOptions(identityId: string, target: { kind: 'contact' | 'channel'; id: string }, scopeId?: string): Promise<SendOptions>;
  /**
   * POST one attempt. The Idempotency-Key is the request's client_attempt_id.
   * Calling it again with the same SendRequest is the idempotent re-POST that
   * learns an attempt's fate; it never creates another attempt. Throws
   * AmbiguousSendError when the outcome is unknown, ApiError otherwise (a 409
   * is a key/body mismatch bug and is never retried here).
   */
  createSendAttempt(req: SendRequest): Promise<SendResult>;
  getSendAttempt(attemptId: string): Promise<SendAttempt>;
  /**
   * M5 (draft) contact writes. Each throws CapabilityError, with no request
   * made, unless `capabilities.contact_channel_writes` is `available`.
   *
   * Add a contact to one identity's Companion. `idempotencyKey` is minted by
   * the caller once per user action; calling again with the same key and the
   * same request is the safe repeat that learns an ambiguous write's fate.
   * Throws AmbiguousSendError when the outcome is unknown (network error,
   * timeout, 5xx, unreadable answer), ApiError on a refusal.
   */
  addContact(req: ContactAdd, idempotencyKey: string): Promise<ContactWriteResult>;
  /** The caller's own label and favourite; nothing goes to a device. A 409 `revision_conflict` is an ApiError. */
  updateContact(contactId: string, update: ContactUpdate): Promise<Contact>;
  /** Remove a contact from the Companion of `identityId` only. Same key and error rules as addContact. */
  removeContact(contactId: string, identityId: string, idempotencyKey: string): Promise<ContactWriteResult>;
  /** The outcome of a device write: queued, applied or failed. */
  getDeviceWrite(writeId: string): Promise<DeviceWrite>;
  /**
   * M5 (draft) channel writes. Same gate as the contact writes: each throws
   * CapabilityError, with no request made, unless
   * `capabilities.contact_channel_writes` is `available`.
   *
   * The channels the caller may join (never carries a key).
   */
  listChannelCatalogue(): Promise<ChannelCatalogue>;
  /**
   * Put a channel on one identity's Companion: from the catalogue, by name and
   * key, or by redeeming an invite. Same key and error rules as addContact. A
   * key travels only in the JSON body, never in the URL.
   */
  addChannel(req: ChannelAdd, idempotencyKey: string): Promise<ChannelWriteResult>;
  /** Take a channel off the Companion of `identityId` only. Same key and error rules as addContact. */
  leaveChannel(channelId: string, identityId: string, idempotencyKey: string): Promise<ChannelWriteResult>;
  /**
   * Mint an invite for a channel the caller may share. Each call mints a new
   * one (no Idempotency-Key in the contract). A refusal is an ApiError; a
   * network error, timeout, 5xx or an answer that is not an invite is
   * AmbiguousSendError (an invite the Reader never saw may exist until it
   * expires). Never retried here.
   */
  createChannelInvite(channelId: string, req?: ChannelInviteRequest): Promise<ChannelInvite>;
  /** M3 (draft): issue or renew the offline lease. A 404 means this Backend issues none. */
  createLease(): Promise<LeaseIssued>;
  /** M3 (draft): the public keys that verify leases. */
  listLeaseKeys(): Promise<LeaseKeyList>;
  /**
   * Observation API (authorized projection). Each throws CapabilityError, with
   * no request made, unless `capabilities.observations` is `available`.
   */
  listObservers(page?: PageOpts): Promise<ObserverList>;
  getObservationSnapshot(opts?: { since?: string | null; limit?: number }): Promise<ObservationSnapshot>;
  /** Open the observation SSE stream (raw Response; parse with api/sse). */
  openObservationEvents(opts: {
    lastEventId?: string | null;
    /** A snapshot's cursor, used only when there is no `lastEventId` (the header wins). */
    cursor?: string | null;
    signal?: AbortSignal;
  }): Promise<Response>;
  /** Open the SSE stream (raw Response; parse with api/sse). */
  openEvents(opts: { lastEventId?: string | null; signal?: AbortSignal }): Promise<Response>;
  /**
   * M6 (draft) Web Push. Each throws CapabilityError, with no request made,
   * unless `capabilities.web_push` is `available`. The writes carry the CSRF token.
   */
  getPushKey(): Promise<PushKey>;
  listPushSubscriptions(): Promise<PushSubscriptionList>;
  /** Register this browser's subscription: 201 new, 200 the caller's existing one for this endpoint. */
  createPushSubscription(body: PushSubscriptionCreate): Promise<PushSubscriptionRecord>;
  /** A 404 (already gone) is not an error: the subscription is gone either way. */
  deletePushSubscription(subscriptionId: string): Promise<void>;
  testPushSubscription(subscriptionId: string): Promise<void>;
  getPushPreferences(): Promise<PushPreferences>;
  updatePushPreferences(body: PushPreferencesUpdate): Promise<PushPreferences>;
  /**
   * M8 (draft) device assignment offers made to the caller. Each throws CapabilityError, with no
   * request made, unless `capabilities.assignment_offers` is `available`. Lists only open offers.
   */
  listAssignmentOffers(): Promise<AssignmentOfferList>;
  /**
   * Accept or decline one offer. State-changing: carries the CSRF token and the caller's
   * `idempotencyKey`, minted once per answer (the same key with the same request replays the first
   * answer). A refusal is an ApiError whose `code` names why (`offer_expired`, `offer_answered`,
   * `offer_withdrawn`, `offer_authority_lost`, `device_assigned`, `user_not_in_fleet`,
   * `assignment_limit`, `device_busy`, `conflict`, `not_found`).
   */
  acceptAssignmentOffer(offerId: string, idempotencyKey: string): Promise<AssignmentOffer>;
  declineAssignmentOffer(offerId: string, idempotencyKey: string): Promise<AssignmentOffer>;
  /** The CSRF token of the current session, or null before one (shared by the other same-origin APIs). */
  csrfToken(): string | null;
  /** Forget the held CSRF token (signed out). */
  reset(): void;
  /**
   * The server ended the session outside a request (a `session_revoked` stream
   * envelope). Handled exactly as a 401: the caller's sign-out path runs.
   */
  sessionEnded(): void;
}

async function readError(res: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> | null = null;
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object') body = parsed as Partial<ApiErrorBody>;
  } catch {
    /* not JSON */
  }
  const ra = Number(res.headers.get('Retry-After'));
  const retryAfterMs = Number.isFinite(ra) && ra >= 0 && res.headers.get('Retry-After') !== null ? ra * 1000 : null;
  return new ApiError(res.status, body, `Request failed (${res.status})`, retryAfterMs);
}

export function createApiClient(opts: ApiClientOptions = {}): ApiClient {
  const doFetch = (input: string, init?: RequestInit) =>
    (opts.fetchImpl ?? fetch)(input, init);
  let csrfToken: string | null = null;
  // Learned from every GET /session; every M2 call is checked against it.
  let capabilities: Capabilities | null = opts.initialCapabilities ?? null;

  async function send(path: string, init: RequestInit, base = API_BASE): Promise<Response> {
    const res = await doFetch(`${base}${path}`, { credentials: 'same-origin', ...init });
    if (res.status === 401) unauthorized();
    return res;
  }

  // The one sign-out path for a session the server no longer accepts.
  function unauthorized() {
    capabilities = null;
    opts.onUnauthorized?.();
  }

  function need(...caps: Array<keyof Capabilities>) {
    const c = capabilities;
    for (const name of caps) {
      const state = c ? c[name] ?? 'unavailable' : 'unknown';
      if (state !== 'available') throw new CapabilityError(name, state);
    }
  }

  function pageQuery(page?: PageOpts): string {
    const q = new URLSearchParams();
    if (page?.cursor) q.set('cursor', page.cursor);
    if (page?.limit) q.set('limit', String(page.limit));
    const s = q.toString();
    return s ? `?${s}` : '';
  }

  async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await send(path, init);
    if (!res.ok) throw await readError(res);
    return (await res.json()) as T;
  }

  async function getSession(o: { signal?: AbortSignal } = {}): Promise<Session> {
    const session = await json<Session>('/session', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      ...(o.signal ? { signal: o.signal } : {}),
    });
    csrfToken = session.csrf_token ?? null; // the Reader signs in with the cookie, so it is present (absent only for an agent token)
    capabilities = session.capabilities;
    return session;
  }

  /**
   * A state-changing request. Sends the current CSRF token. On 403
   * `csrf_failed` (a restarted Backend rotates its key) it refetches the
   * session once and retries exactly once; a second failure surfaces.
   */
  async function write(path: string, init: RequestInit): Promise<Response> {
    const attempt = () =>
      send(path, {
        ...init,
        method: init.method ?? 'POST',
        headers: { ...init.headers, ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },
      });
    const first = await attempt();
    if (first.status !== 403) return first;
    const err = await readError(first.clone());
    if (err.code !== 'csrf_failed') return first;
    await getSession();
    return attempt();
  }

  /**
   * One device write (POST or DELETE with an Idempotency-Key). The caller's key
   * is sent as-is and never replaced here; the CSRF retry inside write() reuses
   * it with the same body. Any answer that does not settle the outcome is an
   * AmbiguousSendError.
   */
  async function deviceWrite<W extends { device_write: DeviceWrite }>(
    path: string,
    method: 'POST' | 'DELETE',
    key: string,
    body?: unknown,
  ): Promise<{ write: W; created: boolean }> {
    need('contact_channel_writes');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.sendTimeoutMs ?? SEND_TIMEOUT_MS);
    let res: Response;
    let text: string;
    try {
      res = await write(path, {
        method,
        headers: {
          Accept: 'application/json',
          'Idempotency-Key': key,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: ctl.signal,
      });
      if (!res.ok && res.status < 500) throw await readError(res);
      text = await res.text();
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new AmbiguousSendError(e);
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 500) throw new AmbiguousSendError(new ApiError(res.status, null, 'Server error on a device write'));
    let parsed: W;
    try {
      parsed = JSON.parse(text) as W;
    } catch (e) {
      throw new AmbiguousSendError(e);
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.device_write || typeof parsed.device_write.id !== 'string') {
      throw new AmbiguousSendError(new Error('Answer carries no device write'));
    }
    return { write: parsed, created: res.status === 201 };
  }

  async function answerOffer(offerId: string, answer: 'accept' | 'decline', key: string): Promise<AssignmentOffer> {
    const res = await write(`/assignment-offers/${encodeURIComponent(offerId)}/${answer}`, {
      headers: { Accept: 'application/json', 'Idempotency-Key': key },
    });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as AssignmentOffer;
  }

  return {
    getHealth: () => json<Health>('/health', { cache: 'no-store' }),
    startLogin: (email) =>
      json<LoginStarted>('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email }),
      }),
    pollLogin: (id) =>
      json<LoginState>(`/login/${encodeURIComponent(id)}`, { cache: 'no-store' }),
    async confirmLogin(id, code) {
      const res = await send(`/login/${encodeURIComponent(id)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ code: normaliseLoginCode(code) }),
        cache: 'no-store',
      });
      if (!res.ok) throw await readError(res);
    },
    getSession,
    async logout() {
      const res = await write('/logout', {});
      if (!res.ok) throw await readError(res);
    },
    listDevices: () => json<DeviceList>('/devices', { cache: 'no-store' }),
    async listIdentities() {
      need('messaging');
      return json<IdentityList>('/identities', { cache: 'no-store' });
    },
    async listConversations(page) {
      need('messaging');
      return json<ConversationList>(`/conversations${pageQuery(page)}`, { cache: 'no-store' });
    },
    async getConversation(conversationId) {
      need('messaging');
      return json<Conversation>(`/conversations/${encodeURIComponent(conversationId)}`, {
        cache: 'no-store',
      });
    },
    async markConversationRead(conversationId, upTo) {
      need('messaging');
      const res = await write(`/conversations/${encodeURIComponent(conversationId)}/read`, {
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ up_to: upTo }),
      });
      if (!res.ok) throw await readError(res);
    },
    async listMessages(conversationId, page) {
      need('messaging');
      return json<MessageList>(
        `/conversations/${encodeURIComponent(conversationId)}/messages${pageQuery(page)}`,
        { cache: 'no-store' },
      );
    },
    async listContacts(page) {
      need('messaging');
      return json<ContactList>(`/contacts${pageQuery(page)}`, { cache: 'no-store' });
    },
    async getSendOptions(identityId, target, scopeId) {
      need('messaging', 'send_extensions');
      const q = new URLSearchParams({ identity_id: identityId, target_kind: target.kind, target_id: target.id });
      if (scopeId) q.set('scope_id', scopeId);
      return json<SendOptions>(`/send-options?${q}`, { cache: 'no-store' });
    },
    async listChannels() {
      need('messaging');
      return json<ChannelList>('/channels', { cache: 'no-store' });
    },
    addContact(req, key) {
      return deviceWrite<ContactWrite>('/contacts', 'POST', key, req);
    },
    async updateContact(contactId, update) {
      need('contact_channel_writes');
      const res = await write(`/contacts/${encodeURIComponent(contactId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(update),
      });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as Contact;
    },
    removeContact(contactId, identityId, key) {
      const q = new URLSearchParams({ identity_id: identityId });
      return deviceWrite<ContactWrite>(`/contacts/${encodeURIComponent(contactId)}?${q}`, 'DELETE', key);
    },
    async getDeviceWrite(writeId) {
      need('contact_channel_writes');
      return json<DeviceWrite>(`/device-writes/${encodeURIComponent(writeId)}`, { cache: 'no-store' });
    },
    async listChannelCatalogue() {
      need('contact_channel_writes');
      return json<ChannelCatalogue>('/channel-catalogue', { cache: 'no-store' });
    },
    addChannel(req, key) {
      return deviceWrite<ChannelWrite>('/channels', 'POST', key, req);
    },
    leaveChannel(channelId, identityId, key) {
      const q = new URLSearchParams({ identity_id: identityId });
      return deviceWrite<ChannelWrite>(`/channels/${encodeURIComponent(channelId)}?${q}`, 'DELETE', key);
    },
    async createChannelInvite(channelId, req) {
      need('contact_channel_writes');
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), opts.sendTimeoutMs ?? SEND_TIMEOUT_MS);
      let res: Response;
      let text: string;
      try {
        res = await write(`/channels/${encodeURIComponent(channelId)}/invites`, {
          method: 'POST',
          headers: { Accept: 'application/json', ...(req ? { 'Content-Type': 'application/json' } : {}) },
          ...(req ? { body: JSON.stringify(req) } : {}),
          signal: ctl.signal,
        });
        if (!res.ok && res.status < 500) throw await readError(res);
        text = await res.text();
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw new AmbiguousSendError(e);
      } finally {
        clearTimeout(timer);
      }
      if (res.status >= 500) throw new AmbiguousSendError(new ApiError(res.status, null, 'Server error on an invite'));
      let invite: ChannelInvite;
      try {
        invite = JSON.parse(text) as ChannelInvite;
      } catch (e) {
        throw new AmbiguousSendError(e);
      }
      if (!invite || typeof invite.invite !== 'string' || !INVITE_LINK.test(invite.invite)) {
        throw new AmbiguousSendError(new Error('Answer carries no invite link'));
      }
      return invite;
    },
    async createLease() {
      const res = await write('/leases', { headers: { Accept: 'application/json' } });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as LeaseIssued;
    },
    listLeaseKeys: () => json<LeaseKeyList>('/leases/keys', { cache: 'no-store' }),
    async createSendAttempt(req) {
      need('messaging', 'send');
      // One serialized body, reused as-is by the CSRF retry inside write().
      const body = JSON.stringify(req);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), opts.sendTimeoutMs ?? SEND_TIMEOUT_MS);
      let res: Response;
      let text: string;
      try {
        res = await write('/send-attempts', {
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Idempotency-Key': req.client_attempt_id,
          },
          body,
          signal: ctl.signal,
        });
        if (!res.ok && res.status < 500) throw await readError(res);
        text = await res.text();
      } catch (e) {
        if (e instanceof ApiError) throw e;
        throw new AmbiguousSendError(e);
      } finally {
        clearTimeout(timer);
      }
      if (res.status >= 500) throw new AmbiguousSendError(new ApiError(res.status, null, 'Server error'));
      let attempt: SendAttempt;
      try {
        attempt = JSON.parse(text) as SendAttempt;
      } catch (e) {
        throw new AmbiguousSendError(e);
      }
      if (attempt?.client_attempt_id !== req.client_attempt_id) {
        throw new AmbiguousSendError(new Error('Answer is for a different attempt'));
      }
      return { attempt, created: res.status === 201 };
    },
    async getSendAttempt(id) {
      need('messaging', 'send');
      return json<SendAttempt>(`/send-attempts/${encodeURIComponent(id)}`, { cache: 'no-store' });
    },
    async listObservers(page) {
      need('observations');
      const q = new URLSearchParams({ scope: 'self' });
      if (page?.cursor) q.set('cursor', page.cursor);
      if (page?.limit) q.set('limit', String(page.limit));
      const res = await send(`/observers?${q}`, { cache: 'no-store', headers: { Accept: 'application/json' } }, OBSERVATIONS_BASE);
      if (!res.ok) throw await readError(res);
      return (await res.json()) as ObserverList;
    },
    async getObservationSnapshot(o) {
      need('observations');
      const q = new URLSearchParams({ scope: 'self' });
      if (o?.since) q.set('since', o.since);
      if (o?.limit) q.set('limit', String(o.limit));
      const res = await send(`/snapshot?${q}`, { cache: 'no-store', headers: { Accept: 'application/json' } }, OBSERVATIONS_BASE);
      if (!res.ok) throw await readError(res);
      return (await res.json()) as ObservationSnapshot;
    },
    async openObservationEvents({ lastEventId, cursor, signal }) {
      need('observations');
      const q = new URLSearchParams({ scope: 'self' });
      if (cursor && !lastEventId) q.set('cursor', cursor);
      return send(
        `/events?${q}`,
        {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
          },
          cache: 'no-store',
          signal,
        },
        OBSERVATIONS_BASE,
      );
    },
    async getPushKey() {
      need('web_push');
      return json<PushKey>('/push/key', { cache: 'no-store' });
    },
    async listPushSubscriptions() {
      need('web_push');
      return json<PushSubscriptionList>('/push/subscriptions', { cache: 'no-store' });
    },
    async createPushSubscription(body) {
      need('web_push');
      const res = await write('/push/subscriptions', {
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as PushSubscriptionRecord;
    },
    async deletePushSubscription(subscriptionId) {
      need('web_push');
      const res = await write(`/push/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) throw await readError(res);
    },
    async testPushSubscription(subscriptionId) {
      need('web_push');
      const res = await write(`/push/subscriptions/${encodeURIComponent(subscriptionId)}/test`, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw await readError(res);
    },
    async getPushPreferences() {
      need('web_push');
      return json<PushPreferences>('/push/preferences', { cache: 'no-store' });
    },
    async updatePushPreferences(body) {
      need('web_push');
      const res = await write('/push/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as PushPreferences;
    },
    async listAssignmentOffers() {
      need('assignment_offers');
      return json<AssignmentOfferList>('/assignment-offers', { cache: 'no-store' });
    },
    async acceptAssignmentOffer(offerId, key) {
      need('assignment_offers');
      return answerOffer(offerId, 'accept', key);
    },
    async declineAssignmentOffer(offerId, key) {
      need('assignment_offers');
      return answerOffer(offerId, 'decline', key);
    },
    async openEvents({ lastEventId, signal }) {
      need('messaging', 'events');
      return send('/events', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}),
        },
        cache: 'no-store',
        signal,
      });
    },
    csrfToken: () => csrfToken,
    reset() {
      csrfToken = null;
      capabilities = null;
    },
    sessionEnded() {
      unauthorized();
    },
  };
}
