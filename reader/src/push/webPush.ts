// Web Push in the Reader (Reader API, "Web Push"): turning notifications on and off for this browser, keeping the
// Backend's record of this browser's subscription current, and dropping it on sign-out.
//
// - A subscription is bound to the session on the Backend, so the Reader registers it again on every start: that also
//   undoes a takeover of this endpoint by someone who learned it (the contract's residual risk), and picks up a
//   rotated VAPID key (a stale `key_id` is refused, and the browser then subscribes again).
// - Sign-out unregisters it on the Backend (bounded, best effort; the Backend also deletes it when the session ends)
//   and unsubscribes the browser, so the next person to sign in here is not notified for the last one.
import type { ApiClient } from '../api/client';
import { ApiError } from '../api/client';
import type { PushSubscriptionRecord } from '../api/types';

export type PushSupport = 'supported' | 'unsupported' | 'needs-install' | 'denied';

/** What the browser offers, injectable for tests. */
export interface PushEnv {
  serviceWorker?: { ready: Promise<{ pushManager: PushManagerLike }> };
  notificationPermission(): NotificationPermission | 'unsupported';
  requestPermission(): Promise<NotificationPermission>;
  /** True on iPhone or iPad, where Web Push works only for an app installed to the home screen. */
  isIos: boolean;
  /** True when running as an installed app (display-mode standalone). */
  isStandalone: boolean;
}

export interface PushManagerLike {
  getSubscription(): Promise<BrowserSubscription | null>;
  subscribe(opts: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }): Promise<BrowserSubscription>;
}

export interface BrowserSubscription {
  endpoint: string;
  expirationTime: number | null;
  options?: { applicationServerKey?: ArrayBuffer | null };
  getKey(name: 'p256dh' | 'auth'): ArrayBuffer | null;
  unsubscribe(): Promise<boolean>;
}

export function browserPushEnv(): PushEnv {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const hasPush = typeof window !== 'undefined' && 'PushManager' in window && !!nav && 'serviceWorker' in nav;
  const hasNotification = typeof Notification !== 'undefined';
  const ua = nav?.userAgent ?? '';
  const isIos = /iPad|iPhone|iPod/.test(ua) || (ua.includes('Macintosh') && (nav?.maxTouchPoints ?? 0) > 1);
  const isStandalone =
    (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches) ||
    (nav as unknown as { standalone?: boolean } | undefined)?.standalone === true;
  return {
    serviceWorker: hasPush ? (nav!.serviceWorker as unknown as PushEnv['serviceWorker']) : undefined,
    notificationPermission: () => (hasNotification ? Notification.permission : 'unsupported'),
    requestPermission: () => (hasNotification ? Notification.requestPermission() : Promise.resolve('denied' as NotificationPermission)),
    isIos,
    isStandalone: !!isStandalone,
  };
}

export function pushSupport(env: PushEnv): PushSupport {
  if (env.isIos && !env.isStandalone) return 'needs-install';
  if (!env.serviceWorker || env.notificationPermission() === 'unsupported') return 'unsupported';
  if (env.notificationPermission() === 'denied') return 'denied';
  return 'supported';
}

const b64urlToBytes = (s: string): Uint8Array => {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const bytesToB64url = (buf: ArrayBuffer): string => {
  let bin = '';
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) => {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
};

async function manager(env: PushEnv): Promise<PushManagerLike> {
  if (!env.serviceWorker) throw new Error('Notifications are not available in this browser.');
  return (await env.serviceWorker.ready).pushManager;
}

/** Subscribe the browser with the Backend's current key (replacing a subscription made with another) and register it. */
async function subscribeAndRegister(api: ApiClient, pm: PushManagerLike, retried = false): Promise<PushSubscriptionRecord> {
  const key = await api.getPushKey();
  const appKey = b64urlToBytes(key.public_key);
  let sub = await pm.getSubscription();
  if (sub && !sameKey(sub.options?.applicationServerKey, appKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await pm.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  const p256dh = sub.getKey('p256dh');
  const auth = sub.getKey('auth');
  if (!p256dh || !auth) throw new Error('The browser gave a subscription without keys.');
  try {
    return await api.createPushSubscription({
      endpoint: sub.endpoint,
      keys: { p256dh: bytesToB64url(p256dh), auth: bytesToB64url(auth) },
      expiration_time: sub.expirationTime ?? null,
      key_id: key.key_id,
    });
  } catch (e) {
    // The key rotated between the two calls: subscribe again once with the new one.
    if (!retried && e instanceof ApiError && e.status === 422 && e.code === 'invalid') {
      await sub.unsubscribe();
      return subscribeAndRegister(api, pm, true);
    }
    throw e;
  }
}

/** Turn notifications on for this browser. Call from a user gesture (the permission prompt needs one). */
export async function enablePush(api: ApiClient, env: PushEnv): Promise<PushSubscriptionRecord> {
  const support = pushSupport(env);
  if (support === 'needs-install') throw new Error('On iPhone and iPad, notifications work only when the Reader is added to the home screen.');
  if (support !== 'supported') throw new Error(support === 'denied' ? 'Notifications are blocked for this site in the browser settings.' : 'Notifications are not available in this browser.');
  if (env.notificationPermission() !== 'granted' && (await env.requestPermission()) !== 'granted') {
    throw new Error('Notifications were not allowed.');
  }
  return subscribeAndRegister(api, await manager(env));
}

/**
 * On every start with a session: when this browser already has a subscription and permission, register it again
 * (bound to this session, with the current key). Returns null when there is nothing to keep current.
 */
export async function syncPush(api: ApiClient, env: PushEnv): Promise<PushSubscriptionRecord | null> {
  if (pushSupport(env) !== 'supported' || env.notificationPermission() !== 'granted') return null;
  const pm = await manager(env);
  if (!(await pm.getSubscription())) return null;
  return subscribeAndRegister(api, pm);
}

/** Turn notifications off for this browser: unregister the current subscription and unsubscribe the browser. */
export async function disablePush(api: ApiClient, env: PushEnv): Promise<void> {
  const list = await api.listPushSubscriptions();
  const current = list.items.find((s) => s.current);
  if (current) await api.deletePushSubscription(current.id);
  if (env.serviceWorker) {
    const sub = await (await manager(env)).getSubscription();
    if (sub) await sub.unsubscribe();
  }
}

/**
 * Before a sign-out: unregister and unsubscribe, bounded so a sign-out never waits on it. A failure is ignored: the
 * Backend deletes the subscription when the session ends, and the browser's subscription goes with `unsubscribe()`.
 */
export async function pushOnSignOut(api: ApiClient, env: PushEnv, timeoutMs = 3000): Promise<void> {
  const work = (async () => {
    if (!env.serviceWorker) return;
    let sub: BrowserSubscription | null;
    try {
      sub = await (await manager(env)).getSubscription();
    } catch {
      return;
    }
    if (!sub) return;
    try {
      const current = (await api.listPushSubscriptions()).items.find((s) => s.current);
      if (current) await api.deletePushSubscription(current.id);
    } catch {
      /* best effort: the Backend deletes it when the session ends */
    }
    try {
      await sub.unsubscribe();
    } catch {
      /* best effort */
    }
  })();
  await Promise.race([work, new Promise<void>((r) => setTimeout(r, timeoutMs))]);
}
