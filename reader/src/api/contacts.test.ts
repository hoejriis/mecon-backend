import { AmbiguousSendError, ApiError, CapabilityError, createApiClient, type ApiClient } from './client';
import type { Capabilities, ContactAdd, ContactWrite, DeviceWrite } from './types';
import { createBackend, fx, json, sessionWith, type Backend } from '../test/backend';
import queuedWrite from '../../../contracts/reader-api/v1/fixtures/contact-write-queued.json';

const WRITES: Partial<Capabilities> = { messaging: 'available', contact_channel_writes: 'available' };
const CSRF = (fx.session as { csrf_token: string }).csrf_token;
const ADD: ContactAdd = { identity_id: 'ident_demo_0001', source: { kind: 'contact', contact_id: 'contact_demo_0001' } };
const written = queuedWrite as unknown as ContactWrite;
const contact = { ...written.contact!, revision: 3 };
const err = (code: string, status: number, message = 'Refused.') => json({ code, message, request_id: 'req_x', retryable: false }, status);

async function signedIn(b: Backend, caps: Partial<Capabilities>, extra: Partial<Parameters<typeof createApiClient>[0]> = {}) {
  b.on('GET /session', json(sessionWith(caps)));
  const c = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, ...extra });
  await c.getSession();
  b.calls.length = 0;
  return c;
}

const ops: Array<[string, (c: ApiClient) => Promise<unknown>]> = [
  ['addContact', (c) => c.addContact(ADD, 'key-1')],
  ['updateContact', (c) => c.updateContact('contact_demo_0001', { favourite: true, expected_revision: 0 })],
  ['removeContact', (c) => c.removeContact('contact_demo_0001', 'ident_demo_0001', 'key-1')],
  ['getDeviceWrite', (c) => c.getDeviceWrite('dwr_demo_0001')],
];

describe('contact writes: capability gating', () => {
  it.each(['unavailable', 'forbidden'] as const)('makes no request for any contact write when contact_channel_writes is %s', async (state) => {
    const b = createBackend();
    const c = await signedIn(b, { messaging: 'available', send: 'available', contact_channel_writes: state });
    for (const [, op] of ops) await expect(op(c)).rejects.toMatchObject({ capability: 'contact_channel_writes', state });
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

describe('addContact', () => {
  it('POSTs the body with CSRF and the caller-minted Idempotency-Key; 201 is created, 200 a repeat', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /contacts', json(written, 201), json(written, 200));
    const r1 = await c.addContact(ADD, 'key-add-1');
    expect(r1).toEqual({ write: written, created: true });
    const r2 = await c.addContact(ADD, 'key-add-1');
    expect(r2.created).toBe(false);
    const [first, second] = b.callsTo('POST /contacts');
    expect(first!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(first!.headers.get('Idempotency-Key')).toBe('key-add-1');
    expect(second!.headers.get('Idempotency-Key')).toBe('key-add-1');
    expect(first!.headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(first!.body!)).toEqual(ADD);
  });

  it('after csrf_failed it refetches the session once and resends the same key and body', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /contacts', json(fx.error403, 403), json(written, 201));
    await c.addContact(ADD, 'key-csrf');
    const posts = b.callsTo('POST /contacts');
    expect(posts).toHaveLength(2);
    expect(posts.map((p) => p.headers.get('Idempotency-Key'))).toEqual(['key-csrf', 'key-csrf']);
    expect(posts[1]!.body).toBe(posts[0]!.body);
    expect(b.count('GET /session')).toBe(1);
  });

  it('a network error is ambiguous and is not retried inside the client', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /contacts', () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(c.addContact(ADD, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.count('POST /contacts')).toBe(1);
  });

  it.each([500, 502, 503])('a %i answer is ambiguous', async (status) => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /contacts', () => new Response('<html>bad gateway</html>', { status }));
    await expect(c.addContact(ADD, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
    expect(b.count('POST /contacts')).toBe(1);
  });

  it('an unreadable 2xx, or one without a device write, is ambiguous', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /contacts', () => new Response('not json', { status: 201 }));
    await expect(c.addContact(ADD, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
    b.on('POST /contacts', json({ contact: null }, 201));
    await expect(c.addContact(ADD, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
  });

  it('a timeout is ambiguous', async () => {
    const b = createBackend();
    b.on('GET /session', json(sessionWith(WRITES)));
    const hang = ((url: string, init?: RequestInit) =>
      url.endsWith('/session')
        ? b.fetchMock(url, init)
        : new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          })) as unknown as typeof fetch;
    const c = createApiClient({ fetchImpl: hang, sendTimeoutMs: 20 });
    await c.getSession();
    await expect(c.addContact(ADD, 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
  });

  it.each([
    ['invalid_link', 422],
    ['already_held', 409],
    ['identity_receive_only', 403],
    ['not_found', 404],
  ] as const)('%s (%i) is a definite refusal with the contract message', async (code, status) => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('POST /contacts', err(code, status, `Message for ${code}`));
    const e = await c.addContact(ADD, 'k').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).not.toBeInstanceOf(AmbiguousSendError);
    expect(e).toMatchObject({ status, code, message: `Message for ${code}` });
    expect(b.count('POST /contacts')).toBe(1);
  });
});

describe('updateContact', () => {
  it('PATCHes label, favourite and expected_revision with CSRF, and returns the contact', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('PATCH /contacts/cnt_demo_0007', json({ ...contact, label: 'Mine', revision: 4 }));
    const out = await c.updateContact('cnt_demo_0007', { label: 'Mine', expected_revision: 3 });
    expect(out).toMatchObject({ label: 'Mine', revision: 4 });
    const [call] = b.callsTo('PATCH /contacts/cnt_demo_0007');
    expect(call!.method).toBe('PATCH');
    expect(call!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(call!.headers.get('Idempotency-Key')).toBeNull();
    expect(JSON.parse(call!.body!)).toEqual({ label: 'Mine', expected_revision: 3 });
  });

  it('a 409 revision_conflict is an ApiError with its code, and is not retried', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('PATCH /contacts/cnt_demo_0007', err('revision_conflict', 409, 'The contact changed since you read it.'));
    const e = await c.updateContact('cnt_demo_0007', { favourite: true, expected_revision: 2 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 409, code: 'revision_conflict', message: 'The contact changed since you read it.' });
    expect(b.count('PATCH /contacts/cnt_demo_0007')).toBe(1);
  });

  it('label null is sent as null (clears it)', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    b.on('PATCH /contacts/cnt_demo_0007', json({ ...contact, label: null, revision: 4 }));
    await c.updateContact('cnt_demo_0007', { label: null, expected_revision: 3 });
    expect(JSON.parse(b.callsTo('PATCH /contacts/cnt_demo_0007')[0]!.body!)).toEqual({ label: null, expected_revision: 3 });
  });
});

describe('removeContact', () => {
  it('DELETEs with identity_id, CSRF and the Idempotency-Key, and no body', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    const removed: ContactWrite = { contact: null, device_write: { ...written.device_write, kind: 'contact_remove' } };
    b.on('DELETE /contacts/cnt_demo_0007?identity_id=ident_demo_0001', json(removed, 201));
    const r = await c.removeContact('cnt_demo_0007', 'ident_demo_0001', 'key-rm-1');
    expect(r).toEqual({ write: removed, created: true });
    const [call] = b.callsTo('DELETE /contacts/cnt_demo_0007?identity_id=ident_demo_0001');
    expect(call!.method).toBe('DELETE');
    expect(call!.headers.get('X-CSRF-Token')).toBe(CSRF);
    expect(call!.headers.get('Idempotency-Key')).toBe('key-rm-1');
    expect(call!.body).toBeNull();
  });

  it('409 not_held is a refusal; a 503 is ambiguous', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    const key = 'DELETE /contacts/cnt_demo_0007?identity_id=ident_demo_0001';
    b.on(key, err('not_held', 409, 'That Companion does not hold the contact.'));
    await expect(c.removeContact('cnt_demo_0007', 'ident_demo_0001', 'k')).rejects.toMatchObject({ code: 'not_held' });
    b.on(key, json({ code: 'unavailable', message: 'x', request_id: 'r', retryable: true }, 503));
    await expect(c.removeContact('cnt_demo_0007', 'ident_demo_0001', 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
  });
});

describe('getDeviceWrite', () => {
  it('GETs one write by id', async () => {
    const b = createBackend();
    const c = await signedIn(b, WRITES);
    const w: DeviceWrite = { ...written.device_write, status: 'applied' };
    b.on('GET /device-writes/dwr_demo_0001', json(w));
    await expect(c.getDeviceWrite('dwr_demo_0001')).resolves.toEqual(w);
    expect(b.callsTo('GET /device-writes/dwr_demo_0001')[0]!.method).toBe('GET');
  });
});
