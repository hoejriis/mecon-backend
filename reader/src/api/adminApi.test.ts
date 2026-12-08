import { AmbiguousSendError, ApiError } from './client';
import { ADMIN_BASE, AdminArgumentError, AdminNotServedError, createAdminApiClient } from './adminApi';
import { createBackend, json, type Backend } from '../test/backend';
import capabilities from '../../../contracts/admin-api/v1/fixtures/capabilities.json';
import errorForbidden from '../../../contracts/admin-api/v1/fixtures/error-forbidden.json';
import federation from '../../../contracts/admin-api/v1/fixtures/status-federation.json';
import nodes from '../../../contracts/admin-api/v1/fixtures/nodes.json';

function setup() {
  const b = createBackend();
  const onUnauthorized = vi.fn();
  const admin = createAdminApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized });
  return { b, admin, onUnauthorized };
}
const route = (b: Backend, path: string, ...r: Array<() => Response>) => b.on(`GET ${ADMIN_BASE}${path}`, ...r);
const text = (status: number, body = 'Not Found', type = 'text/plain') => () => new Response(body, { status, headers: { 'Content-Type': type } });
const notFound = { code: 'not_found', message: 'not found', request_id: 'req-4', retryable: false };
const brokers = {
  brokers: [{ id: 'node-3', label: 'Broker primary', role: 'primary', connectivity: 'connected', health: 'ok', last_report_at: 5, devices: { online: 1, unknown: 2, offline: 3 } }],
};
const proxies = {
  proxies: [{ id: 'node-6', label: 'Proxy one', connectivity: 'connected', health: 'ok', last_report_at: 5, tunnel: 'registered', routes: 4 }],
};

describe('admin api client: reads', () => {
  it('reads the inventory, uncached, same-origin, with GET only', async () => {
    const { b, admin } = setup();
    route(b, '/nodes', json(nodes));
    await expect(admin.listNodes()).resolves.toEqual(nodes);
    expect(b.calls[0]).toMatchObject({ method: 'GET', path: `${ADMIN_BASE}/nodes` });
    expect(b.fetchMock.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store', method: 'GET' });
  });

  it('reads one node by its id, escaped, and refuses an id that is not the contract\'s before any request', async () => {
    const { b, admin } = setup();
    route(b, '/nodes/node-1', json(nodes.nodes[0]));
    await expect(admin.getNode('node-1')).resolves.toEqual(nodes.nodes[0]);
    for (const bad of ['', '..', '.', 'a/b', 'a b', 'x'.repeat(65), 'n?x=1']) {
      expect(() => admin.getNode(bad)).toThrow(AdminArgumentError);
    }
    expect(b.calls).toHaveLength(1);
  });

  it('reads the federation, broker and Proxy status, and the capabilities, from their routes', async () => {
    const { b, admin } = setup();
    route(b, '/status/federation', json(federation));
    route(b, '/status/brokers', json(brokers));
    route(b, '/status/proxy', json(proxies));
    route(b, '/capabilities', json(capabilities));
    await expect(admin.getFederationStatus()).resolves.toEqual(federation);
    await expect(admin.getBrokerStatus()).resolves.toEqual(brokers);
    await expect(admin.getProxyStatus()).resolves.toEqual(proxies);
    await expect(admin.getCapabilities()).resolves.toEqual(capabilities);
    expect(b.calls.map((c) => c.path.replace(ADMIN_BASE, ''))).toEqual(['/status/federation', '/status/brokers', '/status/proxy', '/capabilities']);
    expect(b.calls.every((c) => c.method === 'GET')).toBe(true);
  });
});

describe('admin api client: not served is not a refusal and not an empty answer', () => {
  it.each([
    ['nodes', (a: ReturnType<typeof setup>['admin']) => a.listNodes()],
    ['status/federation', (a: ReturnType<typeof setup>['admin']) => a.getFederationStatus()],
    ['status/brokers', (a: ReturnType<typeof setup>['admin']) => a.getBrokerStatus()],
    ['status/proxy', (a: ReturnType<typeof setup>['admin']) => a.getProxyStatus()],
    ['capabilities', (a: ReturnType<typeof setup>['admin']) => a.getCapabilities()],
  ])('a 404 with no error body on %s means the Backend has no such route', async (path, read) => {
    const { b, admin } = setup();
    route(b, `/${path}`, text(404));
    await expect(read(admin)).rejects.toBeInstanceOf(AdminNotServedError);
  });

  it('a list route has no 404 in the contract: a 404 with an error body is still not served', async () => {
    const { b, admin } = setup();
    route(b, '/nodes', json(notFound, 404));
    await expect(admin.listNodes()).rejects.toBeInstanceOf(AdminNotServedError);
  });

  it('a node read answered 404 with no error body is not served (there is no such route), unlike one with the contract\'s body', async () => {
    const { b, admin } = setup();
    route(b, '/nodes/node-1', text(404));
    await expect(admin.getNode('node-1')).rejects.toBeInstanceOf(AdminNotServedError);
  });

  it('an index.html answered 200 is not an answer of this API', async () => {
    const { b, admin } = setup();
    route(b, '/nodes', text(200, '<!doctype html>', 'text/html'));
    await expect(admin.listNodes()).rejects.toMatchObject({ name: 'AdminNotServedError', reason: 'no_route' });
  });

  it('another major version of the contract is not served', async () => {
    const { b, admin } = setup();
    route(b, '/capabilities', json({ ...capabilities, contract: 'mecon-admin-api/2.0.0' }));
    await expect(admin.getCapabilities()).rejects.toMatchObject({ name: 'AdminNotServedError', reason: 'version' });
  });

  it('a node that is not there is a refusal with its request id, not "not served"', async () => {
    const { b, admin } = setup();
    route(b, '/nodes/node-9', json(notFound, 404));
    const e = await admin.getNode('node-9').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 404, code: 'not_found', requestId: 'req-4' });
  });
});

describe('admin api client: refusals and failures', () => {
  it('a refusal keeps its code and request id', async () => {
    const { b, admin } = setup();
    route(b, '/nodes', json(errorForbidden, 403));
    const e = await admin.listNodes().catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 403, code: 'forbidden', requestId: 'req-1', retryable: false });
  });

  it('a 401 ends the session, once', async () => {
    const { b, admin, onUnauthorized } = setup();
    route(b, '/nodes', json({ code: 'unauthenticated', message: 'no', request_id: 'req-2', retryable: false }, 401));
    await expect(admin.listNodes()).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('a failure is not repeated on its own', async () => {
    const { b, admin } = setup();
    route(b, '/nodes', json({ code: 'unavailable', message: 'down', request_id: 'req-3', retryable: true }, 503));
    await expect(admin.listNodes()).rejects.toMatchObject({ status: 503, requestId: 'req-3' });
    expect(b.calls).toHaveLength(1);
  });
});

describe('admin api client: actions', () => {
  const TOKEN = `ct_${'b'.repeat(32)}`;
  const result = { action: 'node.drain', action_id: 'act-1', target_id: 'node-3', result: 'applied', audit_id: 'aud-1', admin_rev: 1, replayed: false };
  const preview = { preview_id: 'prv-1', action: 'node.restart', target_id: 'node-3', admin_rev: 0, expires_at: 9, confirm_token: TOKEN, effects: { interrupts: true } };
  const post = (b: Backend, path: string, ...r: Array<() => Response>) => b.on(`POST ${ADMIN_BASE}${path}`, ...r);
  function writer(extra: { csrf?: string | null; refresh?: () => Promise<unknown> } = {}) {
    const b = createBackend();
    const csrf = vi.fn(() => (extra.csrf === undefined ? 'csrf-1' : extra.csrf));
    const admin = createAdminApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized: vi.fn(), csrfToken: csrf, refreshSession: extra.refresh });
    return { b, admin };
  }

  it('runAction posts the action and target with the CSRF token and the Idempotency-Key', async () => {
    const { b, admin } = writer();
    post(b, '/actions', json(result));
    await expect(admin.runAction('node.drain', 'node-3', 'adm-key-1')).resolves.toEqual(result);
    const c = b.calls[0]!;
    expect(c).toMatchObject({ method: 'POST', path: `${ADMIN_BASE}/actions` });
    expect(JSON.parse(c.body!)).toEqual({ action: 'node.drain', target_id: 'node-3' });
    expect(c.headers.get('Idempotency-Key')).toBe('adm-key-1');
    expect(c.headers.get('X-CSRF-Token')).toBe('csrf-1');
    expect(b.fetchMock.mock.calls[0]![1]).toMatchObject({ credentials: 'same-origin' });
  });

  it('previewAction sends no key and applyAction sends the token in the body under the key, to the preview\'s own path', async () => {
    const { b, admin } = writer();
    post(b, '/actions/previews', json(preview));
    post(b, '/actions/previews/prv-1/apply', json(result));
    await expect(admin.previewAction('node.restart', 'node-3')).resolves.toEqual(preview);
    await expect(admin.applyAction('prv-1', TOKEN, 'adm-key-2')).resolves.toEqual(result);
    expect(b.calls[0]!.headers.get('Idempotency-Key')).toBeNull();
    expect(JSON.parse(b.calls[0]!.body!)).toEqual({ action: 'node.restart', target_id: 'node-3' });
    expect(b.calls[1]!.path).toBe(`${ADMIN_BASE}/actions/previews/prv-1/apply`);
    expect(JSON.parse(b.calls[1]!.body!)).toEqual({ confirm_token: TOKEN });
    expect(b.calls[1]!.headers.get('Idempotency-Key')).toBe('adm-key-2');
  });

  it('refuses a malformed action, id, key, preview id or token before anything is sent', async () => {
    const { b, admin } = writer();
    const bad = async (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(AdminArgumentError);
    await bad(admin.runAction('node.explode' as never, 'node-3', 'k'));
    for (const id of ['', '..', '.', 'a/b', 'x'.repeat(65), 'n?x=1']) {
      await bad(admin.runAction('node.drain', id, 'k'));
      await bad(admin.previewAction('node.restart', id));
    }
    await bad(admin.runAction('node.drain', 'node-3', ''));
    await bad(admin.runAction('node.drain', 'node-3', 'k'.repeat(65)));
    for (const id of ['', 'prv-', 'prv-1/../x', 'prv-1?x', 'PRV-1']) await bad(admin.applyAction(id, TOKEN, 'k'));
    for (const t of ['', 'ct_', `ct_${'B'.repeat(32)}`, `ct_${'b'.repeat(31)}`, `xx_${'b'.repeat(32)}`]) await bad(admin.applyAction('prv-1', t, 'k'));
    await bad(admin.applyAction('prv-1', TOKEN, ''));
    expect(b.calls).toEqual([]);
  });

  it('a csrf_failed refetches the session once and sends again with the same key; nothing else is repeated', async () => {
    let n = 0;
    const refresh = vi.fn(async () => {
      n += 1;
    });
    const csrf = () => (n === 0 ? 'old' : 'new');
    const b = createBackend();
    const admin = createAdminApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized: vi.fn(), csrfToken: csrf, refreshSession: refresh });
    post(b, '/actions', json({ code: 'csrf_failed', message: 'x', request_id: 'req-1', retryable: false }, 403), json(result));
    await expect(admin.runAction('node.drain', 'node-3', 'adm-key-3')).resolves.toEqual(result);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(b.calls.map((c) => c.headers.get('X-CSRF-Token'))).toEqual(['old', 'new']);
    expect(b.calls.map((c) => c.headers.get('Idempotency-Key'))).toEqual(['adm-key-3', 'adm-key-3']);
  });

  it('a network error, a bad gateway and an unreadable answer are an unknown outcome, never repeated on their own', async () => {
    for (const responder of [
      () => {
        throw new TypeError('network');
      },
      () => new Response('bad gateway', { status: 502 }),
      () => new Response('{"code":"boom"}', { status: 500, headers: { 'Content-Type': 'application/json' } }),
      () => new Response('not json', { status: 200 }),
    ]) {
      const { b, admin } = writer();
      post(b, '/actions', responder);
      await expect(admin.runAction('node.drain', 'node-3', 'k')).rejects.toBeInstanceOf(AmbiguousSendError);
      expect(b.calls).toHaveLength(1);
    }
  });

  it('the contract\'s own refusals keep code, request id and status; its "unavailable" 503 made nothing and is not unknown', async () => {
    const { b, admin } = writer();
    post(b, '/actions', json({ code: 'invalid_state', message: 'draining', request_id: 'req-5', retryable: false }, 409), json({ code: 'unavailable', message: 'audit down', request_id: 'req-6', retryable: true }, 503));
    await expect(admin.runAction('node.drain', 'node-3', 'k')).rejects.toMatchObject({ status: 409, code: 'invalid_state', requestId: 'req-5' });
    const e = await admin.runAction('node.drain', 'node-3', 'k2').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 503, code: 'unavailable', requestId: 'req-6' });
  });

  it('a 404 with no error body is not served; a 401 ends the session', async () => {
    const b = createBackend();
    const onUnauthorized = vi.fn();
    const admin = createAdminApiClient({ fetchImpl: b.fetchMock as unknown as typeof fetch, onUnauthorized });
    post(b, '/actions/previews', text(404), json({ code: 'unauthenticated', message: 'no', request_id: 'req-2', retryable: false }, 401));
    await expect(admin.previewAction('node.restart', 'node-3')).rejects.toBeInstanceOf(AdminNotServedError);
    await expect(admin.previewAction('node.restart', 'node-3')).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
