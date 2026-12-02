import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockCompanion, MockTransport, type MockCompanionOptions } from '../ble/mockCompanion';
import { CMD } from '../ble/protocol';
import { BleError } from '../ble/transport';
import { encodeMeconFrames } from './meconIface';
import { helloEnvelope } from './sim/hello';
import { detectBleDevice } from './detect';
import { authFor, companionRig, tryMapDirect, wait } from './rig.test-util';
import { DeviceSession, type SessionOptions } from './session';

const S = 'SIMULATED — not hardware verified: Bluetooth device session';
const sessions: DeviceSession[] = [];
afterEach(() => sessions.splice(0).forEach((s) => s.dispose()));

const OPTS: SessionOptions = { detect: { stepTimeoutMs: 120 }, companion: { responseTimeoutMs: 150, connectTimeoutMs: 150, nowSec: () => 1700000000 } };

function bleRig(mockOpts: MockCompanionOptions = {}, extra: { companion?: { writeTimeoutMs?: number } } = {}) {
  const mock = new MockCompanion(mockOpts);
  const transport = new MockTransport(mock);
  const backend = { post: vi.fn(async () => undefined) };
  const session = new DeviceSession(transport, { ...OPTS, companion: { ...OPTS.companion, ...extra.companion, backendPath: backend } });
  sessions.push(session);
  return { mock, transport, session, backend };
}
const MECON: MockCompanionOptions = { mecon: true };
const dm = (s: DeviceSession, id: string) => ({ clientDraftId: 'd1', clientAttemptId: id, mapping: tryMapDirect(s), text: 'hello dm', auth: authFor() });
const ifaceOps = (m: MockCompanion) => m.ifaceRequests.map((r) => r.op);

describe(`${S}: detection`, () => {
  it('MECON Companion: hello as 0x7F frames, then the device query; firmware, role and capabilities come from the answers', async () => {
    const r = bleRig(MECON);
    expect(await r.session.connect()).toEqual({ ok: true, error: null });
    const s = r.session.getSnapshot();
    expect(s.detected).toMatchObject({ transport: 'ble', trust: 'unknown', firmware: 'mecon', role: 'companion', roleSource: 'hello', carriage: 'companion-frames', companionBinary: true, interfaceRefused: false });
    expect(s.detected!.summary).toMatch(/^MECON firmware v1\.18\.0-mecon.*role companion.*interface 1\.0.*capabilities: identity\.read, status\.read, clock\.read/);
    expect(s.detected!.capabilities).toEqual(expect.arrayContaining(['identity.read', 'status.read', 'config.read', 'message.send.direct']));
    expect(s.detected!.commandsSent).toEqual(['frame-iface:hello', 'frame:22']); // hello first, no console step
    expect(s.trust).toBe('unknown');
    // The first bytes the device saw are detection's: 0x7F hello, then the device query. The adapter's own hello (app start, device query, contacts) follows.
    expect(r.mock.writes.map((w) => w[0])).toEqual([0x7f, CMD.DEVICE_QUERY, CMD.APP_START, CMD.DEVICE_QUERY, CMD.GET_CONTACTS]);
    expect(ifaceOps(r.mock)).toEqual(['hello']);
  });

  it('stock Companion: no interface answer, so not MECON; role only from answering Companion frames; messaging driver works', async () => {
    const r = bleRig({});
    expect(await r.session.connect()).toEqual({ ok: true, error: null });
    const s = r.session.getSnapshot();
    expect(s.detected).toMatchObject({ transport: 'ble', firmware: 'unknown', firmwareVersion: null, role: 'companion', roleSource: 'companion frames', companionBinary: true, interfaceVersion: null });
    expect(s.detected!.summary).toMatch(/^Not MECON firmware or older/);
    expect(s.companion!.helloComplete).toBe(true);
    expect(r.session.can('status.read')).toBe(false); // gated on capabilities: no interface, no status
    expect(r.session.can('message.send.direct')).toBe(true);
    const a = await r.session.sendDirect(dm(r.session, 'a1'));
    expect(a).toMatchObject({ path: 'ble', deviceAccepted: true, rfTransmitted: false });
    await wait(30);
    expect(r.session.getSnapshot().companion!.attempts[0]!.dmAck).toBe(true);
    expect(r.mock.sendWrites()).toHaveLength(1);
    expect(r.backend.post).not.toHaveBeenCalled();
  });

  it('contacts still loading or failed: connected, a contact destination is not ready (with the reason), a channel one is not blocked by it', async () => {
    const r = bleRig(MECON);
    const rx = r.mock.receive.bind(r.mock);
    r.mock.receive = (f) => {
      if (f[0] !== CMD.GET_CONTACTS) rx(f); // the contact list never answers
    };
    expect(await r.session.connect()).toEqual({ ok: true, error: null });
    expect(r.session.can('message.send.direct')).toBe(true);
    const dest = { kind: 'contact' as const, targetId: 't-1', prefix: 'a1a1a1' };
    expect(r.session.getSnapshot().companion!.contactsState).toBe('loading');
    expect(r.session.mapDestination(dest)).toMatchObject({ ok: false, code: 'not_ready', reason: expect.stringContaining('Loading the contacts') });
    await wait(260);
    expect(r.session.getSnapshot()).toMatchObject({ link: 'connected', phase: 'ready' });
    expect(r.session.getSnapshot().companion!.contactsState).toBe('failed');
    expect(r.session.mapDestination(dest)).toMatchObject({ ok: false, code: 'not_ready', reason: expect.stringContaining('could not be read') });
  });

  it('unknown device: nothing answers; unknown role, no capabilities, no driver, nothing sendable', async () => {
    const r = bleRig({ silent: true });
    expect(await r.session.connect()).toEqual({ ok: true, error: null });
    const s = r.session.getSnapshot();
    expect(s.detected).toMatchObject({ firmware: 'unknown', role: 'unknown', roleSource: null, companionBinary: false, capabilities: [] });
    expect(s.detected!.summary).toMatch(/^Unknown device/);
    expect(s.companion).toBeNull();
    expect(r.session.can('message.send.direct')).toBe(false);
    await expect(r.session.sendDirect(dm(r.session, 'x'))).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(r.mock.sendWrites()).toHaveLength(0);
  });

  it('the BLE device name never decides anything: role comes from hello, or stays unknown', async () => {
    const a = bleRig({ ...MECON, deviceName: 'Repeater-North', helloRole: 'companion' });
    await a.session.connect();
    expect(a.session.getSnapshot().detected).toMatchObject({ role: 'companion', roleSource: 'hello' });
    const b = bleRig({ ...MECON, deviceName: 'Companion-Alice', helloRole: 'room' });
    await b.session.connect();
    expect(b.session.getSnapshot().detected).toMatchObject({ role: 'room', roleSource: 'hello' });
    const c = bleRig({ silent: true, deviceName: 'MeshCore Repeater' });
    await c.session.connect();
    expect(c.session.getSnapshot().detected).toMatchObject({ role: 'unknown', roleSource: null });
    const d = bleRig({ deviceName: 'Room Server 1' }); // stock Companion with a misleading name
    await d.session.connect();
    expect(d.session.getSnapshot().detected).toMatchObject({ role: 'companion', roleSource: 'companion frames', firmware: 'unknown' });
  });

  it('a hello the device refuses (a link it does not trust) is not an identification, and is reported as refused', async () => {
    const r = bleRig({ ...MECON, helloRefused: true });
    expect(await r.session.connect()).toEqual({ ok: true, error: null });
    const d = r.session.getSnapshot().detected!;
    expect(d).toMatchObject({ firmware: 'unknown', interfaceRefused: true, companionBinary: true, role: 'companion', roleSource: 'companion frames', capabilities: expect.not.arrayContaining(['status.read']) });
    expect(d.summary).toMatch(/^Untrusted link \(default PIN or Hardened device\)/);
    expect(d.summary).toMatch(/Pair with the device.s own PIN/);
    expect(d.evidence.join(' ')).toMatch(/refused by the device \(untrusted-transport\)/);
    expect(r.session.can('status.read')).toBe(false);
  });

  it('detection sends the hello: skipping it leaves a MECON Companion unidentified (guards the step order)', async () => {
    const mock = new MockCompanion(MECON);
    const t = new MockTransport(mock);
    await t.requestDevice();
    await t.connect();
    const d = await detectBleDevice(t, { stepTimeoutMs: 100 });
    expect(d.firmware).toBe('mecon');
    expect(d.commandsSent[0]).toBe('frame-iface:hello');
    expect(ifaceOps(mock)).toEqual(['hello']);
    expect(mock.writes[0]![0]).toBe(0x7f);
  });

  it('detection waits as long as the probe: a hello whose answer takes 3.7 s is still identified by default', async () => {
    vi.useFakeTimers();
    try {
      const mock = new MockCompanion(MECON);
      class Slow extends MockTransport {
        override onFrame(cb: (f: Uint8Array) => void): () => void {
          return super.onFrame((f) => void setTimeout(() => cb(f), 3700));
        }
      }
      const t = new Slow(mock);
      await t.requestDevice();
      await t.connect();
      const p = detectBleDevice(t);
      await vi.advanceTimersByTimeAsync(12_000);
      const d = await p;
      expect(d).toMatchObject({ firmware: 'mecon', role: 'companion', carriage: 'companion-frames', companionBinary: true });
      expect(d.interfaceOps.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('detection with a first write that waits for pairing', () => {
    /** The first write is held until released; the frame reaches the device only when the write resolves (nothing is delivered earlier or later). */
    class PairingTransport extends MockTransport {
      held: Array<() => void> = [];
      holdFirst = true;
      override async write(frame: Uint8Array): Promise<void> {
        if (this.holdFirst) {
          this.holdFirst = false;
          await new Promise<void>((res) => this.held.push(res));
        }
        return super.write(frame);
      }
    }
    async function rigPairing(mockOpts: MockCompanionOptions, opts: { stepTimeoutMs?: number; writeTimeoutMs?: number } = {}) {
      const mock = new MockCompanion(mockOpts);
      const t = new PairingTransport(mock);
      await t.requestDevice();
      await t.connect();
      return { mock, t, run: () => detectBleDevice(t, opts) };
    }

    it('the first write pending 12 s, then done: the hello is answered and MECON firmware is identified', async () => {
      vi.useFakeTimers();
      try {
        const r = await rigPairing(MECON);
        const p = r.run();
        await vi.advanceTimersByTimeAsync(12_000);
        r.t.held.forEach((h) => h());
        await vi.advanceTimersByTimeAsync(12_000);
        const d = await p;
        expect(d).toMatchObject({ firmware: 'mecon', role: 'companion', carriage: 'companion-frames', companionBinary: true });
        expect(ifaceOps(r.mock)).toEqual(['hello']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the answer comes 3 s after a write that took 12 s: the reply wait is counted from the write completing, so it is still identified', async () => {
      vi.useFakeTimers();
      try {
        const mock = new MockCompanion(MECON);
        class SlowPairing extends PairingTransport {
          override onFrame(cb: (f: Uint8Array) => void): () => void {
            return super.onFrame((f) => void setTimeout(() => cb(f), 3000));
          }
        }
        const t = new SlowPairing(mock);
        await t.requestDevice();
        await t.connect();
        const p = detectBleDevice(t);
        await vi.advanceTimersByTimeAsync(12_000);
        t.held.forEach((h) => h());
        await vi.advanceTimersByTimeAsync(20_000);
        const d = await p;
        expect(d).toMatchObject({ firmware: 'mecon', carriage: 'companion-frames' });
        expect(d.evidence.join(' ')).not.toMatch(/re-sent/); // found by the first hello, not rescued by the retry
        expect(ifaceOps(mock)).toEqual(['hello']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the write completed but nothing answers: the step still gives up 8 s after the write completed, and detection falls through', async () => {
      vi.useFakeTimers();
      try {
        const r = await rigPairing({ ...MECON, silent: true });
        const p = r.run();
        let settled = false;
        void p.then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(12_000);
        r.t.held.forEach((h) => h()); // the write completes at 12 s
        await vi.advanceTimersByTimeAsync(7_900);
        expect(settled).toBe(false); // 7.9 s after the write: still waiting for the hello answer
        await vi.advanceTimersByTimeAsync(20_000);
        const d = await p;
        expect(d.firmware).toBe('unknown');
        expect(d.evidence.join(' ')).toMatch(/hello over Companion frames got no interface answer/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a write that never completes fails the step at the pairing bound (60 s) with the reason, not earlier', async () => {
      vi.useFakeTimers();
      try {
        const r = await rigPairing(MECON);
        const p = r.run();
        let settled = false;
        void p.then(() => (settled = true));
        await vi.advanceTimersByTimeAsync(59_000);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(2_000);
        const d = await p;
        expect(d.evidence.join(' ')).toMatch(/interface hello.*write not completed within 60000 ms \(pairing not finished\?\)/);
        expect(d.firmware).toBe('unknown');
        expect(d.evidence).toContain('write timed out; remaining detection steps skipped (a GATT write is still pending)');
        expect(d.commandsSent).toEqual(['frame-iface:hello']); // no query, no re-send
        expect(r.mock.writes).toEqual([]);
        expect(d.evidence.join(' ')).not.toMatch(/re-sent/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('after a write timeout no later write is attempted, on a transport that rejects any write while one is pending', async () => {
      vi.useFakeTimers();
      try {
        const mock = new MockCompanion(MECON);
        let pending = 0;
        const attempts: number[] = [];
        class OneAtATime extends MockTransport {
          override async write(frame: Uint8Array): Promise<void> {
            attempts.push(frame[0]!);
            if (pending > 0) throw new BleError('write_failed', 'GATT operation already in progress');
            pending++;
            await new Promise<void>(() => undefined); // the first write never completes
            return super.write(frame);
          }
        }
        const t = new OneAtATime(mock);
        await t.requestDevice();
        await t.connect();
        const p = detectBleDevice(t);
        await vi.advanceTimersByTimeAsync(61_000);
        const d = await p;
        expect(attempts).toEqual([0x7f]);
        expect(d.evidence.join(' ')).not.toMatch(/write failed/);
        expect(d.evidence).toContain('write timed out; remaining detection steps skipped (a GATT write is still pending)');
      } finally {
        vi.useRealTimers();
      }
    });

    it('the write bound is the option when given', async () => {
      vi.useFakeTimers();
      try {
        const r = await rigPairing(MECON, { writeTimeoutMs: 5_000 });
        const p = r.run();
        await vi.advanceTimersByTimeAsync(5_100);
        const d = await p;
        expect(d.evidence.join(' ')).toMatch(/write not completed within 5000 ms/);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('detection when the first hello is written before pairing and never reaches the device', () => {
    /** Swallows the first `drop` hello writes (0x7F frames): the write completes, the device never sees it. Queries pass. */
    class DroppingTransport extends MockTransport {
      constructor(
        peer: MockCompanion,
        public drop: number,
      ) {
        super(peer);
      }
      override async write(frame: Uint8Array): Promise<void> {
        if (frame[0] === 0x7f && this.drop > 0) {
          this.drop--;
          return;
        }
        return super.write(frame);
      }
    }
    async function rigDrop(mockOpts: MockCompanionOptions, drop: number) {
      const mock = new MockCompanion(mockOpts);
      const t = new DroppingTransport(mock, drop);
      await t.requestDevice();
      await t.connect();
      return { mock, t };
    }

    it('hello dropped, query answered: the hello is re-sent once with a new id and MECON firmware is identified', async () => {
      const r = await rigDrop(MECON, 1);
      const d = await detectBleDevice(r.t, { stepTimeoutMs: 100 });
      expect(d).toMatchObject({ firmware: 'mecon', role: 'companion', carriage: 'companion-frames', companionBinary: true });
      expect(d.evidence).toContain('hello re-sent after the link answered (first write likely before pairing)');
      expect(ifaceOps(r.mock)).toEqual(['hello']);
      expect(r.mock.ifaceRequests.map((q) => q.id)).toEqual(['rd-ble-2']);
    });

    it('the re-sent hello is dropped too: one retry only, then it falls through as unknown', async () => {
      vi.useFakeTimers();
      try {
        const r = await rigDrop(MECON, 99);
        const p = detectBleDevice(r.t);
        await vi.advanceTimersByTimeAsync(60_000);
        const d = await p;
        expect(d.firmware).toBe('unknown');
        expect(r.t.drop).toBe(97); // exactly two hello writes were made
        expect(d.evidence.filter((e) => e.startsWith('hello re-sent'))).toHaveLength(1);
        expect(d.evidence).toContain('re-sent hello got no interface answer');
      } finally {
        vi.useRealTimers();
      }
    });

    it('after a re-send the capabilities and the summary equal a first-time hello-then-query run', async () => {
      const first = await rigDrop(MECON, 0);
      const normal = await detectBleDevice(first.t, { stepTimeoutMs: 100 });
      const resent = await rigDrop(MECON, 1);
      const d = await detectBleDevice(resent.t, { stepTimeoutMs: 100 });
      expect(d.evidence).toContain('hello re-sent after the link answered (first write likely before pairing)');
      expect(normal.capabilities).toEqual(expect.arrayContaining(['message.send.direct', 'identity.read']));
      expect(d.capabilities).toEqual(normal.capabilities);
      expect(d.summary).toBe(normal.summary);
      expect(d).toMatchObject({ role: normal.role, roleSource: normal.roleSource, companionBinary: true, firmware: 'mecon' });
    });

    it('the re-sent hello uses its own transfer id, and a late fragment of the first answer during the re-send does not spoil it', async () => {
      const mock = new MockCompanion(MECON);
      const stale = encodeMeconFrames(1, JSON.stringify(helloEnvelope('rd-ble-1', 'companion', {})));
      expect(stale.length).toBeGreaterThan(1);
      class Late extends DroppingTransport {
        override onFrame(cb: (f: Uint8Array) => void): () => void {
          let injected = false;
          return super.onFrame((f) => {
            cb(f);
            if (f[0] === 0x7f && f[1] === 2 && !injected) {
              injected = true;
              cb(stale[0]!); // a late fragment of the first answer, between the re-sent answer's frames
            }
          });
        }
      }
      const t = new Late(mock, 1);
      const sentHelloXids: number[] = [];
      const w = t.write.bind(t);
      t.write = async (f: Uint8Array) => {
        if (f[0] === 0x7f) sentHelloXids.push(f[1]!);
        return w(f);
      };
      await t.requestDevice();
      await t.connect();
      const d = await detectBleDevice(t, { stepTimeoutMs: 100 });
      expect(sentHelloXids).toEqual([1, 2]);
      expect(d).toMatchObject({ firmware: 'mecon', carriage: 'companion-frames', companionBinary: true });
    });

    it('an error-frame answer (stock firmware) is not retried', async () => {
      const r = await rigDrop({}, 0);
      const d = await detectBleDevice(r.t, { stepTimeoutMs: 100 });
      expect(d.firmware).toBe('unknown');
      expect(d.companionBinary).toBe(true);
      expect(d.evidence.join(' ')).not.toMatch(/re-sent/);
      expect(r.mock.writes.filter((w) => w[0] === 0x7f)).toHaveLength(1);
    });

    it('the query fails too: no retry', async () => {
      const r = await rigDrop({ ...MECON, silent: true }, 0);
      const writes: number[] = [];
      const orig = r.t.write.bind(r.t);
      r.t.write = async (f: Uint8Array) => {
        writes.push(f[0]!);
        return orig(f);
      };
      const d = await detectBleDevice(r.t, { stepTimeoutMs: 100 });
      expect(d.firmware).toBe('unknown');
      expect(writes.filter((b) => b === 0x7f)).toHaveLength(1);
      expect(d.evidence.join(' ')).not.toMatch(/re-sent/);
    });
  });

  it('the link drops during detection: reported, not hung', async () => {
    const mock = new MockCompanion({ ...MECON, silent: true });
    const t = new MockTransport(mock);
    const s = new DeviceSession(t, OPTS);
    sessions.push(s);
    const p = s.connect();
    await wait(40);
    mock.dropLink();
    expect(await p).toEqual({ ok: false, error: 'disconnected' });
    expect(s.getSnapshot()).toMatchObject({ link: 'disconnected', phase: 'closed' });
  });

  it('chooser cancelled and Web Bluetooth missing keep the shared states', async () => {
    const c = bleRig({});
    c.mock.faults.requestDevice = 'cancel';
    expect(await c.session.connect()).toEqual({ ok: false, error: 'chooser_cancelled' });
    expect(c.session.getSnapshot()).toMatchObject({ link: 'idle', phase: 'idle' });
    const mock = new MockCompanion();
    const u = new DeviceSession(new MockTransport(mock, { unsupported: true }), OPTS);
    sessions.push(u);
    expect(u.getSnapshot().link).toBe('unsupported');
    expect(await u.connect()).toEqual({ ok: false, error: 'unsupported' });
  });

  it('reconnect after a loss detects again without a chooser', async () => {
    const r = bleRig(MECON);
    await r.session.connect();
    r.mock.dropLink();
    await wait(10);
    expect(r.session.getSnapshot().link).toBe('disconnected');
    expect(await r.session.reconnect()).toEqual({ ok: true, error: null });
    expect(r.session.getSnapshot().detected).toMatchObject({ firmware: 'mecon', role: 'companion' });
    expect(r.session.getSnapshot().companion!.helloComplete).toBe(true);
    expect(ifaceOps(r.mock)).toEqual(['hello', 'hello']);
  });
});

describe(`${S}: one session surface for USB and BLE`, () => {
  it('the same MECON Companion detected over USB and over BLE gives the same result apart from the link facts', async () => {
    const usb = companionRig();
    sessions.push(usb.session);
    await usb.session.connect();
    const ble = bleRig(MECON);
    await ble.session.connect();
    const u = usb.session.getSnapshot().detected!;
    const b = ble.session.getSnapshot().detected!;
    const link = (d: typeof u) => ({ ...d, transport: 'x', trust: 'x', commandsSent: [], evidence: [], summary: '', deviceInfo: null });
    expect(link(b)).toEqual(link(u));
    expect(u).toMatchObject({ transport: 'usb', trust: 'trusted' });
    expect(b).toMatchObject({ transport: 'ble', trust: 'unknown' });
    for (const cap of ['status.read', 'message.send.direct', 'message.send.channel'] as const) expect(ble.session.can(cap)).toBe(usb.session.can(cap));
    expect(Object.keys(ble.session.getSnapshot()).sort()).toEqual(Object.keys(usb.session.getSnapshot()).sort());
  });
});

describe(`${S}: link trust (read-only on an unknown link)`, () => {
  const refusedCode = async (r: ReturnType<typeof bleRig>, op: string) => r.session.request(op).then(() => 'sent', (e: { code?: string }) => e.code);

  it('a BLE link is trust unknown and says so before and after connecting', async () => {
    const r = bleRig(MECON);
    expect(r.session.getSnapshot().trust).toBe('unknown');
    await r.session.connect();
    expect(r.session.getSnapshot().trust).toBe('unknown');
  });

  it('never requests a non-read operation, even one the device lists as a capability: refused before anything is written', async () => {
    const r = bleRig({ ...MECON, capabilities: ['hello', 'status.get', 'clock.get', 'config.apply', 'device.reboot', 'device.reset', 'message.send', 'identity.rotate', 'update.offer', 'ble.pin.get'] });
    await r.session.connect();
    const before = r.mock.writes.length;
    for (const op of ['config.apply', 'device.reboot', 'device.reset', 'message.send', 'identity.rotate', 'update.offer', 'ble.pin.get', 'channel.put', 'contact.put', 'nonsense.op']) {
      expect(await refusedCode(r, op), op).toBe('link_not_trusted');
    }
    expect(r.mock.writes.length).toBe(before);
    expect(ifaceOps(r.mock)).toEqual(['hello']);
  });

  it('a read operation the device lists is requested and answered', async () => {
    const r = bleRig(MECON);
    await r.session.connect();
    const hello = await r.session.request('hello');
    expect(hello.status).toBe('ok');
    const st = await r.session.request('status.get');
    expect(st).toMatchObject({ status: 'ok', result: { uptime_s: 12 } });
    expect(ifaceOps(r.mock)).toEqual(['hello', 'hello', 'status.get']);
  });

  /** Replaces the session's transport write: it resolves after writeMs, and the device sees the frame replyAfterMs after that. */
  const slowWrite = (r: ReturnType<typeof bleRig>, writeMs: number, replyAfterMs: number) => {
    const t = (r.session as unknown as { adapterTransport: { write(f: Uint8Array): Promise<void> } }).adapterTransport;
    const real = t.write.bind(t);
    t.write = async (f: Uint8Array) => {
      await new Promise((res) => setTimeout(res, writeMs));
      setTimeout(() => void real(f), replyAfterMs);
    };
  };

  it('request: a write that takes longer than the request timeout, then a prompt reply, succeeds', async () => {
    const r = bleRig(MECON);
    await r.session.connect();
    slowWrite(r, 250, 5);
    expect(await r.session.request('status.get', 100)).toMatchObject({ status: 'ok' });
  });

  it('request: a reply later than the timeout after the write fails, naming the op', async () => {
    const r = bleRig(MECON);
    await r.session.connect();
    slowWrite(r, 20, 400);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(r.session.request('status.get', 100)).rejects.toMatchObject({ code: 'response_timeout', message: 'no answer to status.get' });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('request: a write that never resolves fails write_timeout after the write bound, naming the op', async () => {
    const r = bleRig(MECON, { companion: { writeTimeoutMs: 80 } });
    await r.session.connect();
    const t = (r.session as unknown as { adapterTransport: { write(f: Uint8Array): Promise<void> } }).adapterTransport;
    t.write = () => new Promise<void>(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(r.session.request('status.get', 100)).rejects.toMatchObject({ code: 'write_timeout', message: 'write of status.get not completed' });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('a read the device did not list is gated on capabilities, not sent', async () => {
    const r = bleRig({ ...MECON, capabilities: ['hello'] });
    await r.session.connect();
    expect(await refusedCode(r, 'status.get')).toBe('unsupported_capability');
    expect(ifaceOps(r.mock)).toEqual(['hello']);
  });

  it('a stock Companion has no interface at all: nothing to request', async () => {
    const r = bleRig({});
    await r.session.connect();
    expect(await refusedCode(r, 'status.get')).toBe('unsupported_capability');
    expect(r.mock.ifaceRequests).toHaveLength(0);
  });

  it('an unconnected session writes nothing', async () => {
    const r = bleRig(MECON);
    expect(await refusedCode(r, 'status.get')).toBe('not_connected');
    expect(r.mock.writes).toHaveLength(0);
  });
});
