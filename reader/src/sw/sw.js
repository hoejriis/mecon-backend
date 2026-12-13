/*
 * MECON Reader service worker (same-origin static file, no inline script).
 * The build plugin (src/sw/buildSw.ts) replaces the BUILD placeholder below
 * with this build's version and precache list and writes the result to /sw.js.
 *
 * Lifecycle rules (docs/DEVELOPMENT.md, "Safe updates"):
 *  - install downloads the whole build into a cache named by the build version
 *    and NEVER calls skipWaiting; activation happens only on a SKIP_WAITING
 *    message the page sends after the user confirmed.
 *  - a failed or interrupted install deletes only its own incomplete cache and
 *    leaves the running version and its cache untouched.
 *  - the previous version's cache is kept after activation until the new
 *    version's page reports it booted (BOOT_OK) and no other tab is open (an
 *    old tab may still need the previous version's files); only then is it deleted.
 *    Caches older than the previous one are deleted on activation.
 *  - /api/ is never answered by the worker: the browser goes to the network.
 *  - the endpoint-discovery routes (/.well-known/mecon/endpoints/v1/ and /api/endpoints/v1/) are left alone for
 *    every method and mode: never cached, never answered with the shell, never intercepted. A catalogue or an
 *    identity answer served from a cache would defeat the proof that the endpoint is alive now.
 *  - no draft or other private data passes through here. The one exception is
 *    a Web Push for a new message: it carries the sender label and the text
 *    (owner decision, 2026-12-05), which are shown in the notification and
 *    never stored.
 *
 * Web Push (Reader API, "Web Push"): a `push` shows one notification per
 * message, tagged by conversation so a newer one replaces an older one; while
 * a focused tab already shows that conversation it is shown silently and closed
 * at once (the browser requires a notification for every push). A click opens the
 * conversation, in an open tab when there is one.
 */
'use strict';

const BUILD = /*__SW_BUILD__*/ null;

const PREFIX = 'mecon-reader-shell-';
const META_CACHE = 'mecon-reader-meta';
const META_URL = '/__sw-meta';
const DONE_URL = '/__sw-complete';
const SHELL = '/index.html';
const CACHE = PREFIX + BUILD.version;
const ASSET_SET = new Set(BUILD.assets);

async function readMeta() {
  const empty = { current: null, previous: null, bootOk: false };
  try {
    const c = await caches.open(META_CACHE);
    const r = await c.match(META_URL);
    if (!r) return empty;
    const m = await r.json();
    return { current: m.current ?? null, previous: m.previous ?? null, bootOk: m.bootOk === true };
  } catch {
    return empty;
  }
}

async function writeMeta(meta) {
  const c = await caches.open(META_CACHE);
  await c.put(
    META_URL,
    new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }),
  );
}

async function precache() {
  if (await caches.has(CACHE)) {
    const existing = await caches.open(CACHE);
    if (await existing.match(DONE_URL)) return; // already complete
    await caches.delete(CACHE); // a leftover partial download
  }
  const cache = await caches.open(CACHE);
  try {
    await Promise.all(
      BUILD.assets.map(async (url) => {
        const res = await fetch(url, { cache: 'reload' });
        if (!res.ok) throw new Error('precache ' + url + ' -> ' + res.status);
        await cache.put(url, res);
      }),
    );
    await cache.put(DONE_URL, new Response('ok'));
  } catch (err) {
    // Interrupted or failed: drop only the incomplete cache of THIS version.
    await caches.delete(CACHE);
    throw err;
  }
}

async function activate() {
  const meta = await readMeta();
  let next = meta;
  if (meta.current !== CACHE) {
    next = { current: CACHE, previous: meta.current, bootOk: false };
    await writeMeta(next);
  }
  // Only now, after the new state is recorded, drop caches older than the previous one.
  const keep = new Set([next.current, next.previous]);
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && !keep.has(name)) await caches.delete(name);
  }
  await self.clients.claim();
}

async function bootOk(commit) {
  if (commit !== BUILD.commit) return; // an old page of another version must not vouch for this one
  const meta = await readMeta();
  if (meta.current !== CACHE || meta.bootOk) return;
  // Another open tab may still run the previous version and need its lazy chunks:
  // keep the rollback cache until the reporting page is the only one left.
  const open = await self.clients.matchAll({ type: 'window' });
  if (open.length > 1) return;
  const prev = meta.previous;
  await writeMeta({ current: CACHE, previous: null, bootOk: true });
  if (prev && prev !== CACHE) await caches.delete(prev);
}

async function fromShellCaches(key) {
  if (await caches.has(CACHE)) {
    const hit = await (await caches.open(CACHE)).match(key);
    if (hit) return hit;
  }
  const meta = await readMeta();
  if (meta.previous && meta.previous !== CACHE && (await caches.has(meta.previous))) {
    const hit = await (await caches.open(meta.previous)).match(key);
    if (hit) return hit;
  }
  return undefined;
}

self.addEventListener('install', (event) => {
  // No skipWaiting here: a new version waits for the user.
  event.waitUntil(precache());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(activate());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  } else if (data.type === 'BOOT_OK') {
    event.waitUntil(bootOk(data.commit ?? null));
  } else if (data.type === 'GET_VERSION' && event.source) {
    event.source.postMessage({ type: 'VERSION', version: BUILD.version, commit: BUILD.commit });
  }
});

const CONVERSATION_PATH = '/chats/c/';
const TEXT_MAX = 400; // characters shown in a notification body

/** The notification for one push payload, or null when nothing is to be shown. */
function notificationFor(payload) {
  if (!payload || typeof payload !== 'object' || payload.v !== 1) {
    return { title: 'MECON Reader', options: { body: 'New message', tag: 'mecon-new', data: { url: '/chats' } } };
  }
  if (payload.kind === 'test') {
    return { title: 'MECON Reader', options: { body: 'Notifications work on this device.', tag: 'mecon-test', data: { url: '/settings/app' } } };
  }
  if (payload.kind !== 'message' || typeof payload.conversation_id !== 'string' || !payload.conversation_id) {
    return { title: 'MECON Reader', options: { body: 'New message', tag: 'mecon-new', data: { url: '/chats' } } };
  }
  const url = CONVERSATION_PATH + encodeURIComponent(payload.conversation_id);
  const title = typeof payload.sender_label === 'string' && payload.sender_label ? payload.sender_label : 'New message';
  let body = typeof payload.text === 'string' ? payload.text : '';
  const chars = Array.from(body);
  if (chars.length > TEXT_MAX) body = chars.slice(0, TEXT_MAX).join('') + '…';
  else if (payload.truncated === true) body += '…';
  return { title, options: { body, tag: 'mecon-conv-' + payload.conversation_id, data: { url } } };
}

function readPayload(data) {
  if (!data) return null;
  try {
    return data.json();
  } catch {
    return null;
  }
}

async function showPush(data) {
  const n = notificationFor(readPayload(data));
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  // A focused tab that already shows this conversation needs no notification. Skipping it would break the browser's
  // userVisibleOnly rule (Chromium then shows its own "updated in the background" notice), so it is shown silently
  // and closed at once.
  let quiet = false;
  if (n.options.data.url.startsWith(CONVERSATION_PATH)) {
    for (const c of windows) {
      if (c.focused && new URL(c.url).pathname === n.options.data.url) quiet = true;
    }
  }
  if (!quiet) {
    await self.registration.showNotification(n.title, n.options);
    return;
  }
  await self.registration.showNotification(n.title, { ...n.options, silent: true });
  for (const shown of await self.registration.getNotifications({ tag: n.options.tag })) shown.close();
}

/** Only a Reader path is opened from a notification; anything else opens the chat list. */
function safePath(url) {
  return typeof url === 'string' && /^\/(chats|settings)(\/|$)/.test(url) ? url : '/chats';
}

async function openFromNotification(url) {
  const path = safePath(url);
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const mine = windows.find((c) => new URL(c.url).origin === self.location.origin);
  if (mine) {
    const focused = await mine.focus();
    if (focused && 'navigate' in focused) await focused.navigate(path);
    return;
  }
  await self.clients.openWindow(path);
}

self.addEventListener('push', (event) => {
  event.waitUntil(showPush(event.data));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(openFromNotification(event.notification.data && event.notification.data.url));
});

/** The discovery routes: left to the network whatever the method, mode or origin. */
function isDiscoveryRoute(pathname) {
  return pathname.startsWith('/.well-known/mecon/endpoints/v1/') || pathname.startsWith('/api/endpoints/v1/');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (isDiscoveryRoute(new URL(req.url).pathname)) return;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Anything under /.well-known/ is the network's, a navigation to it included (it must never get the app shell).
  if (url.pathname.startsWith('/.well-known/')) return;
  // The API is network only: never cached, no offline fallback.
  if (url.pathname.startsWith('/api/')) return;

  if (ASSET_SET.has(url.pathname) && url.pathname !== SHELL) {
    event.respondWith(
      fromShellCaches(url.pathname).then((hit) => hit ?? fetch(req)),
    );
    return;
  }
  if (req.mode === 'navigate' && !url.pathname.endsWith('.json')) {
    event.respondWith(fromShellCaches(SHELL).then((hit) => hit ?? fetch(req)));
  }
  // Anything else (version.json, sw.js, unknown paths) goes to the network.
});
