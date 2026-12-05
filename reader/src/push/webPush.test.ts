import { ApiError, type ApiClient } from '../api/client';
import { disablePush, enablePush, pushOnSignOut, pushSupport, syncPush, type BrowserSubscription, type PushEnv } from './webPush';

const b64url = (bytes: number[]) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const KEY1 = [4, ...Array.from({ length: 64 }, (_, i) => i + 1)];
const KEY2 = [4, ...Array.from({ length: 64 }, (_, i) => 200 - i)];

function fakeBrowser(permission: NotificationPermission | 'unsupported' = 'default', grant: NotificationPermission = 'granted') {
  const state = { permission, current: null as (BrowserSubscription & { key: number[] }) | null, unsubscribed: 0, subscribed: 0, n: 0 };
  const make = (key: number[]) => {
    const n = ++state.n;
    const sub = {
      key,
      endpoint: `https://push.example.test/send/${n}`,
      expirationTime: null,
      options: { applicationServerKey: new Uint8Array(key).buffer },
      getKey: (k: 'p256dh' | 'auth') => new Uint8Array(k === 'p256dh' ? KEY2 : Array(16).fill(n)).buffer,
      unsubscribe: async () => { state.unsubscribed++; if (state.current === sub) state.current = null; return true; },
    };
    return sub;
  };
  const env: PushEnv = {
    serviceWorker: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => state.current,
          subscribe: async ({ applicationServerKey }) => { state.subscribed++; state.current = make([...applicationServerKey]); return state.current; },
        },
      }),
    },
    notificationPermission: () => state.permission,
    requestPermission: async () => (state.permission = grant),
    isIos: false,
    isStandalone: false,
  };
  return { env, state, make };
}

function fakeApi(over: Partial<ApiClient> = {}) {
  const calls: string[] = [];
  const registered: unknown[] = [];
  let keyId = 'k1';
  let key = KEY1;
  const api = {
    getPushKey: async () => (calls.push('key'), { public_key: b64url(key), key_id: keyId }),
    createPushSubscription: async (b: { key_id?: string }) => {
      calls.push('create');
      registered.push(b);
      if (b.key_id !== keyId) throw new ApiError(422, { code: 'invalid' }, 'stale');
      return { id: 'psub_1', endpoint_origin: 'https://push.example.test', current: true, created_at: 'x', last_delivered_at: null };
    },
    listPushSubscriptions: async () => (calls.push('list'), { items: [{ id: 'psub_other', endpoint_origin: 'https://push.example.test', current: false, created_at: 'x', last_delivered_at: null }, { id: 'psub_1', endpoint_origin: 'https://push.example.test', current: true, created_at: 'x', last_delivered_at: null }], next_cursor: null, as_of: 'x' }),
    deletePushSubscription: async (id: string) => void calls.push(`delete:${id}`),
    ...over,
  } as unknown as ApiClient;
  return { api, calls, registered, rotate: () => { keyId = 'k2'; key = KEY2; } };
}

describe('Web Push in the Reader', () => {
  it('support: iPhone outside the home screen, no service worker, blocked, or supported', () => {
    expect(pushSupport({ ...fakeBrowser().env, isIos: true, isStandalone: false })).toBe('needs-install');
    expect(pushSupport({ ...fakeBrowser().env, isIos: true, isStandalone: true })).toBe('supported');
    expect(pushSupport({ ...fakeBrowser().env, serviceWorker: undefined })).toBe('unsupported');
    expect(pushSupport(fakeBrowser('unsupported').env)).toBe('unsupported');
    expect(pushSupport(fakeBrowser('denied').env)).toBe('denied');
  });

  it('turning on asks permission, subscribes with the Backend key and registers the endpoint, keys and key id', async () => {
    const b = fakeBrowser();
    const a = fakeApi();
    await enablePush(a.api, b.env);
    expect(b.state.permission).toBe('granted');
    expect(b.state.subscribed).toBe(1);
    expect(b.state.current!.key).toEqual(KEY1);
    expect(a.registered).toEqual([{ endpoint: 'https://push.example.test/send/1', keys: { p256dh: b64url(KEY2), auth: b64url(Array(16).fill(1)) }, expiration_time: null, key_id: 'k1' }]);
  });

  it('turning on stops when permission is refused, and never subscribes', async () => {
    const b = fakeBrowser('default', 'denied');
    const a = fakeApi();
    await expect(enablePush(a.api, b.env)).rejects.toThrow('not allowed');
    expect(b.state.subscribed).toBe(0);
    expect(a.calls).toEqual([]);
    await expect(enablePush(a.api, { ...fakeBrowser().env, isIos: true })).rejects.toThrow('home screen');
  });

  it('a subscription made with another key is replaced; one made with this key is reused', async () => {
    const b = fakeBrowser('granted');
    const a = fakeApi();
    b.state.current = b.make(KEY2);
    await enablePush(a.api, b.env);
    expect(b.state.unsubscribed).toBe(1);
    expect(b.state.current!.key).toEqual(KEY1);
    await enablePush(a.api, b.env);
    expect(b.state.subscribed).toBe(1);
  });

  it('a key that rotates between the two calls is retried once with the new key', async () => {
    const b = fakeBrowser('granted');
    const a = fakeApi();
    let first = true;
    const getPushKey = a.api.getPushKey;
    a.api.getPushKey = async () => { const k = await getPushKey(); if (first) { first = false; a.rotate(); } return k; };
    await enablePush(a.api, b.env);
    expect(a.calls.filter((c) => c === 'create')).toHaveLength(2);
    expect(b.state.current!.key).toEqual(KEY2);
  });

  it('on start, an existing subscription is registered again; none, or no permission, does nothing', async () => {
    const b = fakeBrowser('granted');
    const a = fakeApi();
    expect(await syncPush(a.api, b.env)).toBeNull();
    expect(a.calls).toEqual([]);
    b.state.current = b.make(KEY1);
    expect((await syncPush(a.api, b.env))!.id).toBe('psub_1');
    expect(a.calls).toEqual(['key', 'create']);
    const d = fakeBrowser('default');
    d.state.current = d.make(KEY1);
    expect(await syncPush(a.api, d.env)).toBeNull();
  });

  it('turning off deletes only the current subscription and unsubscribes the browser', async () => {
    const b = fakeBrowser('granted');
    const a = fakeApi();
    b.state.current = b.make(KEY1);
    await disablePush(a.api, b.env);
    expect(a.calls).toEqual(['list', 'delete:psub_1']);
    expect(b.state.current).toBeNull();
  });

  it('sign-out unsubscribes the browser even when the Backend fails, and never waits long', async () => {
    const b = fakeBrowser('granted');
    b.state.current = b.make(KEY1);
    const failing = fakeApi({ listPushSubscriptions: async () => { throw new Error('down'); } });
    await pushOnSignOut(failing.api, b.env);
    expect(b.state.current).toBeNull();
    const hung = fakeBrowser('granted');
    hung.state.current = hung.make(KEY1);
    const slow = fakeApi({ listPushSubscriptions: () => new Promise(() => undefined) });
    const t0 = Date.now();
    await pushOnSignOut(slow.api, hung.env, 50);
    expect(Date.now() - t0).toBeLessThan(1000);
    const none = fakeApi();
    await pushOnSignOut(none.api, fakeBrowser('granted').env);
    expect(none.calls).toEqual([]);
  });
});
