import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { makeBuild, renderSw } from './buildSw';

// The Web Push handlers of the real sw.js: what a push shows, when it shows nothing, and where a click goes.
const TEMPLATE = readFileSync(resolve(import.meta.dirname, 'sw.js'), 'utf8');
const ORIGIN = 'https://reader.test';

type Listener = (e: Record<string, unknown>) => void;
interface Win { url: string; focused: boolean; focus: () => Promise<Win>; navigate: (u: string) => Promise<Win> }

function loadWorker() {
  const listeners = new Map<string, Listener>();
  const shown: Array<{ title: string; options: { body: string; tag: string; data: { url: string }; silent?: boolean }; closed: boolean }> = [];
  const opened: string[] = [];
  const navigated: string[] = [];
  const windows: Win[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (t: string, cb: Listener) => void listeners.set(t, cb),
    skipWaiting: async () => undefined,
    registration: {
      showNotification: async (title: string, options: (typeof shown)[number]['options']) => void shown.push({ title, options, closed: false }),
      getNotifications: async ({ tag }: { tag: string }) => shown.filter((n) => n.options.tag === tag && !n.closed).map((n) => ({ close: () => void (n.closed = true) })),
    },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows,
      openWindow: async (u: string) => void opened.push(u),
    },
  };
  new Function('self', 'caches', 'fetch', renderSw(TEMPLATE, makeBuild('c0ffee', ['/index.html'])))(self, {}, async () => new Response(''));
  const window = (path: string, focused = false): Win => {
    const w: Win = {
      url: ORIGIN + path,
      focused,
      focus: async () => w,
      navigate: async (u: string) => (navigated.push(u), w),
    };
    windows.push(w);
    return w;
  };
  const push = async (payload: unknown, raw = false) => {
    let p: Promise<unknown> = Promise.resolve();
    const data = payload === undefined ? null : { json: () => (raw ? JSON.parse(payload as string) : payload) };
    listeners.get('push')!({ data, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  };
  const click = async (data: unknown) => {
    let p: Promise<unknown> = Promise.resolve();
    const close = vi.fn();
    listeners.get('notificationclick')!({ notification: { data, close }, waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
    return close;
  };
  return { shown, opened, navigated, window, push, click };
}

const message = (over: Record<string, unknown> = {}) => ({ v: 1, kind: 'message', conversation_id: 'cnv_1', conversation_kind: 'contact', sender_label: 'Bob', text: 'hello', truncated: false, sent_at: '2030-01-01T00:00:00Z', ...over });

describe('service worker: Web Push', () => {
  it('shows the sender and the text, tagged by conversation, opening that conversation', async () => {
    const w = loadWorker();
    await w.push(message());
    expect(w.shown).toEqual([{ title: 'Bob', options: { body: 'hello', tag: 'mecon-conv-cnv_1', data: { url: '/chats/c/cnv_1' } }, closed: false }]);
  });

  it('marks a cut text and keeps a long body bounded', async () => {
    const w = loadWorker();
    await w.push(message({ text: 'part', truncated: true }));
    await w.push(message({ text: 'é'.repeat(1000) }));
    expect(w.shown[0]!.options.body).toBe('part…');
    expect(Array.from(w.shown[1]!.options.body)).toHaveLength(401);
  });

  it('while a focused tab shows that conversation, shows it silently and closes it at once; otherwise shows it', async () => {
    const w = loadWorker();
    w.window('/chats/c/cnv_1', true);
    await w.push(message());
    expect(w.shown).toHaveLength(1);
    expect(w.shown[0]!.options.silent).toBe(true);
    expect(w.shown[0]!.closed).toBe(true);
    await w.push(message({ conversation_id: 'cnv_2' }));
    expect(w.shown[1]!.options.silent).toBeUndefined();
    expect(w.shown[1]!.closed).toBe(false);
    const v = loadWorker();
    v.window('/chats/c/cnv_1', false);
    await v.push(message());
    expect(v.shown[0]!.options.silent).toBeUndefined();
    expect(v.shown[0]!.closed).toBe(false);
  });

  it('shows a test push, and a generic notice for a payload it does not know, never nothing', async () => {
    const w = loadWorker();
    await w.push({ v: 1, kind: 'test', sent_at: '2030-01-01T00:00:00Z' });
    await w.push({ v: 2, kind: 'message' });
    await w.push(undefined);
    await w.push('not json', true);
    await w.push(message({ conversation_id: '' }));
    expect(w.shown.map((n) => n.options.body)).toEqual(['Notifications work on this device.', 'New message', 'New message', 'New message', 'New message']);
    expect(w.shown.map((n) => n.options.data.url)).toEqual(['/settings/app', '/chats', '/chats', '/chats', '/chats']);
  });

  it('escapes the conversation id in the path', async () => {
    const w = loadWorker();
    await w.push(message({ conversation_id: '../x?y' }));
    expect(w.shown[0]!.options.data.url).toBe('/chats/c/..%2Fx%3Fy');
  });

  it('a click closes the notification and navigates an open tab, or opens one', async () => {
    const w = loadWorker();
    const close = await w.click({ url: '/chats/c/cnv_1' });
    expect(close).toHaveBeenCalled();
    expect(w.opened).toEqual(['/chats/c/cnv_1']);
    w.window('/chats');
    await w.click({ url: '/chats/c/cnv_2' });
    expect(w.navigated).toEqual(['/chats/c/cnv_2']);
  });

  it('a click opens only a Reader path', async () => {
    const w = loadWorker();
    for (const url of ['https://evil.test/', '//evil.test', 'javascript:alert(1)', '/api/reader/v1/logout', undefined]) await w.click({ url });
    await w.click(null);
    expect(w.opened).toEqual(Array(6).fill('/chats'));
  });
});
