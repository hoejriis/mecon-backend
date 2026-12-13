import { startEventStream } from '../api/eventStream';
import { envelope } from '../test/m2';
import { CursorStore } from './cursors';
import { MemoryKv } from './testkit.test-util';

function mkStream() {
  const enc = new TextEncoder();
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
  return {
    res: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    push: (s: string) => ctl.enqueue(enc.encode(s)),
  };
}
const frame = (id: string) => `id: ${id}\ndata: ${JSON.stringify(envelope('message', id))}\n\n`;

describe('cursors are kept per instance', () => {
  it('keeps one cursor for each instance and never reads another instance\'s', async () => {
    const store = new CursorStore(new MemoryKv());
    store.forInstance('L1').save('l1-event-9');
    store.forInstance('C1').save('c1-event-4');
    expect(store.forInstance('L1').load()).toBe('l1-event-9');
    expect(store.forInstance('C1').load()).toBe('c1-event-4');
    expect(store.forInstance('X9').load()).toBeNull();
    store.forInstance('L1').clear();
    expect(store.forInstance('L1').load()).toBeNull();
    expect(store.forInstance('C1').load()).toBe('c1-event-4');
  });

  it('persists across a restart, and sign-out drops every cursor', async () => {
    const kv = new MemoryKv();
    const a = new CursorStore(kv);
    a.forInstance('L1').save('e5');
    a.forInstance('C1').save('e6');
    await Promise.resolve();
    const b = new CursorStore(kv);
    await b.load();
    expect(b.get('L1')).toBe('e5');
    expect(b.get('C1')).toBe('e6');
    await b.clearAll();
    const c = new CursorStore(kv);
    await c.load();
    expect([c.get('L1'), c.get('C1')]).toEqual([null, null]);
  });
});

describe('an event stream resumes from the cursor of its own instance', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('opens with the saved cursor, saves each event id, and a stream of another instance does not see it', async () => {
    const store = new CursorStore(new MemoryKv());
    store.forInstance('L1').save('e7');
    const opens: Array<string | null> = [];
    const s = mkStream();
    const stop = startEventStream({
      cursor: store.forInstance('L1'),
      open: async ({ lastEventId }) => {
        opens.push(lastEventId);
        return s.res;
      },
      onEvent: () => {},
      onResync: () => {},
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(opens).toEqual(['e7']);
    s.push(frame('e8'));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get('L1')).toBe('e8');
    expect(store.get('C1')).toBeNull();
    stop();
    // The stream of the other instance starts with no cursor: it takes a snapshot, it is not handed e8.
    const other: Array<string | null> = [];
    const stop2 = startEventStream({
      cursor: store.forInstance('C1'),
      open: async ({ lastEventId }) => {
        other.push(lastEventId);
        return mkStream().res;
      },
      onEvent: () => {},
      onResync: () => {},
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(other).toEqual([null]);
    stop2();
  });

  it('a cursor the instance dropped (410) is cleared and asks for a resync', async () => {
    const store = new CursorStore(new MemoryKv());
    store.forInstance('L1').save('old');
    const resyncs: string[] = [];
    const stop = startEventStream({
      cursor: store.forInstance('L1'),
      open: async () => new Response('gone', { status: 410 }),
      onEvent: () => {},
      onResync: (r) => resyncs.push(r),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resyncs).toEqual(['cursor_expired']);
    expect(store.get('L1')).toBeNull();
    stop();
  });
});
