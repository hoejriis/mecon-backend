import { AmbiguousSendError, ApiError, CapabilityError, createApiClient, type ApiClient } from './client';
import type { Capabilities, ChannelAdd, ChannelWrite, DeviceWrite } from './types';
import { createBackend, fx, json, sessionWith, type Backend } from '../test/backend';
import catalogue from '../../../contracts/reader-api/v1/fixtures/channel-catalogue.json';
import invite from '../../../contracts/reader-api/v1/fixtures/channel-invite.json';

const WRITES: Partial<Capabilities> = { messaging: 'available', contact_channel_writes: 'available' };
const CSRF = (fx.session as { csrf_token: string }).csrf_token;
const SECRET = '9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f';
const BY_KEY: ChannelAdd = { identity_id: 'ident_demo_0001', source: { kind: 'key', name: 'Private Pals', key: SECRET } };
const JOIN: ChannelAdd = { identity_id: 'ident_demo_0001', source: { kind: 'catalogue', channel_id: 'chan_demo_0002' } };
const dw: DeviceWrite = {
  id: 'dwr_demo_0003', kind: 'channel_add', identity_id: 'ident_demo_0001', target: { kind: 'channel', id: 'chan_demo_0002' },
  status: 'queued', detail: null, slot: null, created_at: '2030-01-15T10:00:00Z', updated_at: '2030-01-15T10:00:00Z',
};
const written: ChannelWrite = { channel: { id: 'chan_demo_0002', name: 'Quiet Private Channel', visibility: 'private', can_share: false }, device_write: dw };
const err = (code: string, status: number, message = 'Refused.') => json({ code, message, request_id: 'req_x', retryable: false }, status);
const LEAVE = 'DELETE /channels/chan_demo_0002?identity_id=ident_demo_0001';
const INVITES = 'POST /channels/chan_demo_0002/invites';

async function signedIn(b: Backend, caps: Partial<Capabilities>, extra: Partial<Parameters<typeof createApiClient>[0]> = {}) {
  b.on('GET /session', json(sessionWith(caps)));
  const c = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, ...extra });
  await c.getSession();
  b.calls.length = 0;
  return c;
}

const ops: Array<[string, (c: ApiClient) => Promise<unknown>]> = [
  ['listChannelCatalogue', (c) => c.listChannelCatalogue()],
  ['addChannel', (c) => c.addChannel(JOIN, 'key-1')],
  ['leaveChannel', (c) => c.leaveChannel('chan_demo_0002', 'ident_demo_0001', 'key-1')],
  ['createChannelInvite', (c) => c.createChannelInvite('chan_demo_0002')],
];

describe('channel writes: capability gating', () => {
  it.each(['unavailable', 'forbidden'] as const)('makes no request for any channel write when contact_channel_writes is %s', async (state) => {
    const b = createBackend();
    const c = await signedIn(b, { messaging: 'available', send: 'available', contact_channel_writes: state });
    for (const [name, op] of ops) {
      const e = await op(c).catch((x: unknown) => x);
      expect(e, name).toBeInstanceOf(CapabilityError);
      expect(e, name).toMatchObject({ capability: 'contact_channel_writes', state });
    }
    expect(b.calls).toEqual([]);
  });

  it('an absent member is unavailable, and nothing is called before a session is known', async () => {
    const b = createBackend();
    const c = await signedIn(b, { messaging: 'available' });
    for (const [, op] of ops) await expect(op(c)).rejects.toBeInstanceOf(CapabilityError);
    const fresh = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch });
    for (const [, op] of ops) await expect(op(fresh)).rejects.toMatchObject({ state: 'unknown' });
    expect(b.calls).toEqual([]);
  });
});

describe('listChannelCatalogue', () => {
  it('GETs the catalogue', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('GET /channel-catalogue', json(catalogue));
    await expect(c.listChannelCatalogue()).resolves.toEqual(catalogue);
    expect(b.callsTo('GET /channel-catalogue')).toHaveLength(1);
  });
});

describe('addChannel', () => {
  it('POSTs with CSRF and the caller-minted Idempotency-Key; 201 is created, 200 a repeat', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /channels', json(written, 201), json(written, 200));
    expect(await c.addChannel(JOIN, 'key-join-1')).toEqual({ write: written, created: true });
    expect((await c.addChannel(JOIN, 'key-join-1')).created).toBe(false);
    const [first, second] = b.callsTo('POST /channels');
    expect(first!.method).toBe('POST');
    expect(first!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(first!.headers.get('Idempotency-Key')).toBe('key-join-1');
    expect(second!.headers.get('Idempotency-Key')).toBe('key-join-1');
    expect(first!.headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(first!.body!)).toEqual(JOIN);
  });

  it('sends a key only in the body, never in the URL', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /channels', json(written, 201));
    await c.addChannel(BY_KEY, 'key-k');
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.path).toBe('/channels');
    expect(JSON.parse(b.calls[0]!.body!)).toEqual(BY_KEY);
    for (const call of b.calls) {
      expect(call.path).not.toContain(SECRET);
      for (const [, v] of call.headers) expect(v).not.toContain(SECRET);
    }
    const urls = b.fetchMock.mock.calls.map(([u]) => String(u));
    for (const u of urls) expect(u).not.toContain(SECRET);
  });

  it('after csrf_failed it refetches the session once and resends the same key and body', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /channels', json(fx.error403, 403), json(written, 201));
    await c.addChannel(BY_KEY, 'key-csrf');
    const posts = b.callsTo('POST /channels');
    expect(posts.map((p) => p.headers.get('Idempotency-Key'))).toEqual(['key-csrf', 'key-csrf']);
    expect(posts[1]!.body).toBe(posts[0]!.body);
    expect(b.count('GET /session')).toBe(1);
  });

  it('a network error, a 5xx or an answer without a device write is ambiguous and not retried', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /channels', () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(c.addChannel(JOIN, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
    b.on('POST /channels', () => new Response('bad gateway', { status: 502 }));
    await expect(c.addChannel(JOIN, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
    b.on('POST /channels', json({ channel: null }, 201));
    await expect(c.addChannel(JOIN, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.count('POST /channels')).toBe(3);
  });

  it.each([
    ['already_member', 409],
    ['invalid_link', 422],
    ['not_found', 404],
    ['identity_receive_only', 403],
  ] as const)('%s (%i) is a definite refusal with the contract message', async (code, status) => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /channels', err(code, status, `Message for ${code}`));
    const e = await c.addChannel(JOIN, 'k').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).not.toBeInstanceOf(AmbiguousSendError);
    expect(e).toMatchObject({ status, code, message: `Message for ${code}` });
    expect(b.count('POST /channels')).toBe(1);
  });
});

describe('leaveChannel', () => {
  it('DELETEs with identity_id, CSRF and the Idempotency-Key, and no body', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    const left: ChannelWrite = { channel: null, device_write: { ...dw, kind: 'channel_leave', status: 'applied' } };
    b.on(LEAVE, json(left, 201));
    expect(await c.leaveChannel('chan_demo_0002', 'ident_demo_0001', 'key-leave')).toEqual({ write: left, created: true });
    const [call] = b.callsTo(LEAVE);
    expect(call!.method).toBe('DELETE');
    expect(call!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(call!.headers.get('Idempotency-Key')).toBe('key-leave');
    expect(call!.body).toBeNull();
  });

  it('403 public_channel_fixed is a refusal; a timeout is ambiguous', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on(LEAVE, err('public_channel_fixed', 403, 'The public channel stays.'));
    await expect(c.leaveChannel('chan_demo_0002', 'ident_demo_0001', 'k')).rejects.toMatchObject({ code: 'public_channel_fixed' });

    const hb = createBackend();
    hb.on('GET /session', json(sessionWith(WRITES)));
    const hang = ((url: string, init?: RequestInit) =>
      url.endsWith('/session')
        ? hb.fetchMock(url, init)
        : new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          })) as unknown as typeof fetch;
    const slow = createApiClient({ fetchImpl: hang, sendTimeoutMs: 20 });
    await slow.getSession();
    await expect(slow.leaveChannel('chan_demo_0002', 'ident_demo_0001', 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
  });
});

describe('createChannelInvite', () => {
  it('POSTs with CSRF and no Idempotency-Key, no body by default, and returns the invite', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on(INVITES, json(invite, 201));
    await expect(c.createChannelInvite('chan_demo_0002')).resolves.toEqual(invite);
    const [call] = b.callsTo(INVITES);
    expect(call!.method).toBe('POST');
    expect(call!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(call!.headers.get('Idempotency-Key')).toBeNull();
    expect(call!.body).toBeNull();
  });

  it('sends the asked limits as JSON', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on(INVITES, json({ ...invite, max_uses: 2 }, 201));
    await c.createChannelInvite('chan_demo_0002', { max_uses: 2, expires_in_s: 3600 });
    const [call] = b.callsTo(INVITES);
    expect(call!.headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(call!.body!)).toEqual({ max_uses: 2, expires_in_s: 3600 });
  });

  it.each([
    ['channel_not_shareable', 403],
    ['throttled', 429],
    ['not_found', 404],
  ] as const)('%s (%i) is a refusal with the contract message, not retried', async (code, status) => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on(INVITES, err(code, status, `Message for ${code}`));
    const e = await c.createChannelInvite('chan_demo_0002').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status, code, message: `Message for ${code}` });
    expect(b.count(INVITES)).toBe(1);
  });

  it('a network error, a 5xx, or an answer that is not an invite link is ambiguous', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on(INVITES, () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(c.createChannelInvite('chan_demo_0002')).rejects.toBeInstanceOf(AmbiguousSendError);
    b.on(INVITES, () => new Response('oops', { status: 500 }));
    await expect(c.createChannelInvite('chan_demo_0002')).rejects.toBeInstanceOf(AmbiguousSendError);
    b.on(INVITES, json({ ...invite, invite: 'https://example.test/?invite=x' }, 201));
    await expect(c.createChannelInvite('chan_demo_0002')).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.count(INVITES)).toBe(3);
  });
});
