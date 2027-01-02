// The Reader's own event stream client (reader/src/api/client.ts and eventStream.ts, unchanged) in a Node process, for
// tests/test_reader_reconnect.py. Node strips the types; the hook below only adds the `.ts` the Reader's bundler adds.
// What the client does goes to stdout, one JSON object a line; the process ends when the client stops for good.
//
//   node --experimental-strip-types run.mjs <facade base URL> <reader/src/api directory>
//
// SESSION_COOKIE holds the session cookie's `name=value`, which a browser would send by itself. With DROP_CURSOR=1 the
// Last-Event-ID header is taken out of every request: the client a test must be able to tell from the real one.
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

register('data:text/javascript,' + encodeURIComponent(`export const resolve = (s, c, next) =>
  next(/^\\.{1,2}\\/[^.]+$/.test(s) ? s + '.ts' : s, c);`));

const [base, dir] = process.argv.slice(2);
const at = (f) => pathToFileURL(`${dir}/${f}`).href;
const { createApiClient } = await import(at('client.ts'));
const { startEventStream } = await import(at('eventStream.ts'));

const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');

async function browserFetch(path, init) {
  const headers = new Headers(init.headers);
  const cursor = headers.get('Last-Event-ID');
  if (process.env.DROP_CURSOR === '1') headers.delete('Last-Event-ID');
  headers.set('Cookie', process.env.SESSION_COOKIE);
  try {
    const res = await fetch(base + path, { ...init, headers });
    say({ open: res.status, cursor });
    return res;
  } catch (e) {
    say({ open: 'refused', cursor });
    throw e;
  }
}

// The core does not report messaging yet (Issue #137), and the client opens no stream without it: the test says so here.
const api = createApiClient({
  fetchImpl: browserFetch,
  initialCapabilities: { messaging: 'available', events: 'available' },
  onUnauthorized: () => say({ signed_out: true }),
});
startEventStream({
  open: (o) => api.openEvents(o),
  onEvent: (e) => say({ event: e.kind, id: e.event_id, resource: e.resource_id }),
  onResync: (reason) => say({ resync: reason }),
  onSessionRevoked: () => api.sessionEnded(),
  onStatus: (status) => say({ status }),
});
