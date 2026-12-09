import { ApiError, CapabilityError, createApiClient, isWellFormedLoginCode, normaliseLoginCode } from './client';
import { createBackend, fx, json } from '../test/backend';

describe('api client', () => {
  it('uses the same-origin base, credentials and parses the Error body', async () => {
    const b = createBackend();
    b.on('GET /devices', json(fx.error401, 401));
    const onUnauthorized = vi.fn();
    const client = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized });
    const err = await client.listDevices().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 401,
      code: 'unauthenticated',
      requestId: 'req_synthetic_401',
      retryable: false,
      message: 'Sign in to continue.',
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(b.fetchMock.mock.calls[0]![0]).toBe('/api/reader/v1/devices');
    expect(b.fetchMock.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin' });
  });

  it('sessionEnded takes the same sign-out path as a 401', async () => {
    const b = createBackend();
    b.on('GET /session', json(fx.session));
    const onUnauthorized = vi.fn();
    const client = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized });
    await client.getSession();
    client.sessionEnded();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    // Capabilities are forgotten, as on a 401: messaging calls are refused until a session is read again.
    await expect(client.listConversations()).rejects.toBeInstanceOf(CapabilityError);
  });

  it('survives a non-JSON error body', async () => {
    const b = createBackend();
    b.on('GET /health', () => new Response('<html>bad gateway</html>', { status: 502 }));
    const client = createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch });
    await expect(client.getHealth()).rejects.toMatchObject({ status: 502, code: 'unknown' });
  });
});

describe('Retry-After on an error response', () => {
  const failWith = async (headers: Record<string, string>) => {
    const api = createApiClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 'rate_limited', message: 'x', request_id: 'r', retryable: true }), { status: 429, headers }),
    });
    return (await api.getSession().catch((e: unknown) => e)) as ApiError;
  };
  it('is read in seconds and exposed in milliseconds', async () => {
    expect((await failWith({ 'Retry-After': '3' })).retryAfterMs).toBe(3000);
  });
  it('is null when absent or not a number', async () => {
    expect((await failWith({})).retryAfterMs).toBeNull();
    expect((await failWith({ 'Retry-After': 'soon' })).retryAfterMs).toBeNull();
  });
});

describe('confirmLogin (the typed confirmation code)', () => {
  const id = fx.loginStarted.request_id;
  const key = `POST /login/${id}/confirm`;
  const client = (b: ReturnType<typeof createBackend>) => createApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch });

  it('normalises the code: upper case, no spaces or hyphens', () => {
    expect(normaliseLoginCode(' abcd-2345 ')).toBe('ABCD2345');
    expect(normaliseLoginCode('ab cd\t23-45')).toBe('ABCD2345');
    expect(isWellFormedLoginCode('ABCD2345')).toBe(true);
    // Not the alphabet (0, 1, I, L, O) or not 8 characters.
    for (const bad of ['ABCD234', 'ABCD23456', 'ABCD2340', 'ABCD2341', 'ABCI2345', 'ABCL2345', 'ABCO2345', 'abcd2345']) {
      expect(isWellFormedLoginCode(bad)).toBe(false);
    }
  });

  it('posts the normalised code without a CSRF token and resolves on 204', async () => {
    const b = createBackend();
    b.on('GET /session', json(fx.session));
    b.on(key, () => new Response(null, { status: 204 }));
    const api = client(b);
    await api.getSession(); // a held token must still not be sent pre-session
    await api.confirmLogin(id, 'abcd-2345');
    const [call] = b.callsTo(key);
    expect(JSON.parse(call!.body!)).toEqual({ code: 'ABCD2345' });
    expect(call!.headers.get('X-CSRF-Token')).toBeNull();
    expect(call!.headers.get('Content-Type')).toBe('application/json');
  });

  it('a wrong code is an ApiError with attemptsLeft', async () => {
    const b = createBackend();
    b.on(key, json({ code: 'code_rejected', message: 'x', request_id: 'r', retryable: false, attempts_left: 3 }, 422));
    const err = (await client(b).confirmLogin(id, 'ABCD2345').catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 422, code: 'code_rejected', attemptsLeft: 3 });
  });

  it('attemptsLeft is null on any other error, and Retry-After is read on 429', async () => {
    const b = createBackend();
    b.on(key, () =>
      new Response(JSON.stringify({ code: 'throttled', message: 'x', request_id: 'r', retryable: true }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '20' },
      }),
    );
    const err = (await client(b).confirmLogin(id, 'ABCD2345').catch((e: unknown) => e)) as ApiError;
    expect(err).toMatchObject({ status: 429, code: 'throttled', attemptsLeft: null, retryAfterMs: 20_000 });
  });
});
