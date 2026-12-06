import { ApiError } from './client';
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
