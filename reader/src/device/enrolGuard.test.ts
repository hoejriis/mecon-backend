import { describe, expect, it } from 'vitest';
import { encodeCliLine } from './cliText';
import { classifyProbeWrite, guardBytes } from './guard';
import { EnrolCapability, guardEnrolBytes, hasDuplicateMember, validateEnrolRequest } from './enrolGuard';
import { encodeMeconFrames, encodeMeconLine } from './meconIface';
import { encodeSerialFrame } from '../ble/serialFraming';
import { encodeAppStart } from '../ble/protocol';
import type { ByteTransport } from './serialBytes';

const NONCE = 'a7c603e7cb78fcd546c63a0e7318f319';
const hello = (extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, id: 'e1', op: 'hello', args: { nonce: NONCE }, ...extra });
const get = () => JSON.stringify({ v: 1, id: 'e2', op: 'deployment.get' });
const prov = (dep: unknown = { contract_version: 1, node_public_key: 'k' }) => JSON.stringify({ v: 1, id: 'e3', op: 'deployment.provision', args: { deployment: dep } });

function stub(): ByteTransport & { wrote: Uint8Array[] } {
  const wrote: Uint8Array[] = [];
  return {
    kind: 'usb',
    support: 'supported',
    chosen: null,
    wrote,
    isOpen: () => true,
    requestDevice: async () => ({ id: 'p', name: null }),
    connect: async () => {},
    writeBytes: async (b) => void wrote.push(b.slice()),
    disconnect: async () => {},
    onBytes: () => () => {},
    onDisconnect: () => () => {},
  };
}
const rejects = async (p: Promise<unknown>) => {
  try {
    await p;
    return false;
  } catch {
    return true;
  }
};
const throws = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};

describe('enrolment request validation', () => {
  it('accepts exactly the three enrolment requests', () => {
    expect(validateEnrolRequest(hello())).toBe('hello');
    expect(validateEnrolRequest(get())).toBe('deployment.get');
    expect(validateEnrolRequest(prov())).toBe('deployment.provision');
  });

  it('refuses every other operation, including the other writes', () => {
    for (const op of ['config.apply', 'device.reboot', 'device.reset', 'deployment.reset', 'deployment.authority_update', 'identity.rotate', 'password.set', 'ble.pin.set', 'update.offer', 'message.send', 'advert.send', 'packet.transmit', 'log.erase', 'status.get', 'clock.get', 'sub.start', 'config.get'])
      expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op }))), op).toBe(true);
  });

  it('refuses a hello that carries anything but the nonce, and a nonce not in the contract form', () => {
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'hello' })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'hello', args: {} })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'hello', args: { nonce: NONCE, cursor: 1 } })))).toBe(true);
    for (const n of ['', 'A7C603E7CB78FCD546C63A0E7318F319', NONCE.slice(1), `${NONCE}0`, 'zz'.repeat(16), 5])
      expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'hello', args: { nonce: n } }))), String(n)).toBe(true);
  });

  it('refuses signed authority, another version, extra members and bad ids on every request', () => {
    expect(throws(() => validateEnrolRequest(hello({ auth: { sig: 'x' } })))).toBe(true);
    expect(throws(() => validateEnrolRequest(hello({ v: 2 })))).toBe(true);
    expect(throws(() => validateEnrolRequest(hello({ extra: 1 })))).toBe(true);
    expect(throws(() => validateEnrolRequest(hello({ id: '' })))).toBe(true);
    expect(throws(() => validateEnrolRequest(hello({ id: 'x'.repeat(33) })))).toBe(true);
    expect(throws(() => validateEnrolRequest(hello({ id: 'a b' })))).toBe(true);
    expect(throws(() => validateEnrolRequest('{"v":1,"id":"x","op":"hello"'))).toBe(true);
    expect(throws(() => validateEnrolRequest('[]'))).toBe(true);
  });

  it('deployment.get takes no arguments; deployment.provision takes exactly one deployment object', () => {
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'deployment.get', args: {} })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'deployment.provision' })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'deployment.provision', args: {} })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'deployment.provision', args: { deployment: [] } })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'deployment.provision', args: { deployment: 'text' } })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'deployment.provision', args: { deployment: {}, also: 1 } })))).toBe(true);
  });
});

describe('duplicate member names', () => {
  it('refuses a request that names a member twice, at any depth and however the name is escaped', () => {
    const dupes = [
      `{"v":1,"id":"e1","op":"deployment.get","op":"device.reboot"}`,
      `{"v":1,"id":"e1","op":"hello","args":{"nonce":"${NONCE}","nonce":"${NONCE}"}}`,
      `{"v":1,"id":"e3","op":"deployment.provision","args":{"deployment":{"a":1,"a":2}}}`,
      `{"v":1,"id":"e1","op":"deployment.get","\\u006fp":"device.reboot"}`,
      `{"v":1,"id":"e3","op":"deployment.provision","args":{"deployment":{"list":[{"k":1,"k":2}]}}}`,
    ];
    for (const d of dupes) {
      expect(hasDuplicateMember(d)).toBe(true);
      expect(throws(() => validateEnrolRequest(d))).toBe(true);
    }
  });

  it('does not count the same name in sibling objects, array strings or values as a duplicate', () => {
    const fine = [
      hello(),
      prov({ a: { k: 1 }, b: { k: 2 }, list: ['k', 'k', { k: 'k' }], s: 'x,"k":"y"', e: 'a\\"b' }),
      get(),
    ];
    for (const f of fine) expect(hasDuplicateMember(f)).toBe(false);
    expect(validateEnrolRequest(prov({ a: { k: 1 }, b: { k: 2 }, list: ['k', 'k'] }))).toBe('deployment.provision');
  });
});

describe('the enrolment write guard', () => {
  it('lets through exactly the units permitted for a request, over frames and over the console', async () => {
    for (const carriage of ['companion-frames', 'console-line'] as const) {
      const cap = new EnrolCapability();
      const t = stub();
      const log: string[] = [];
      const g = guardEnrolBytes(t, cap, log);
      for (const u of cap.permit(hello(), carriage, { xid: 1 })) await g.writeBytes(u);
      expect(t.wrote.length).toBeGreaterThan(0);
      expect(log.every((l) => l === 'enrol:hello')).toBe(true);
      expect(JSON.stringify(log)).not.toContain(NONCE);
    }
  });

  it('carries a long provisioning in several permitted units', async () => {
    const cap = new EnrolCapability();
    const t = stub();
    const g = guardEnrolBytes(t, cap);
    const big = prov({ pad: 'x'.repeat(1500) });
    const units = cap.permit(big, 'companion-frames', { xid: 2 });
    expect(units.length).toBeGreaterThan(5);
    for (const u of units) await g.writeBytes(u);
    expect(t.wrote.length).toBe(units.length);
    const line = cap.permit(big, 'console-line', { xid: 2, lineMax: 4103 });
    expect(line.length).toBeGreaterThan(2);
    for (const u of line) await g.writeBytes(u);
  });

  it('refuses a write nobody permitted, and every other write, even with a live capability', async () => {
    const cap = new EnrolCapability();
    const t = stub();
    const g = guardEnrolBytes(t, cap);
    cap.permit(hello(), 'companion-frames', { xid: 1 });
    const other = [
      encodeCliLine('reboot'),
      encodeCliLine('erase'),
      encodeCliLine('set name x'),
      encodeCliLine('ver'),
      encodeMeconLine(JSON.stringify({ v: 1, id: 'x', op: 'device.reboot' })),
      encodeMeconLine(JSON.stringify({ v: 1, id: 'x', op: 'config.apply', args: { writes: [] } })),
      encodeMeconLine(hello()), // the right request on the other carriage was not permitted
      encodeSerialFrame(encodeAppStart()),
      ...encodeMeconFrames(1, JSON.stringify({ v: 1, id: 'x', op: 'device.reset' })).map((f) => encodeSerialFrame(f)),
      new Uint8Array([0x3c, 0, 0]),
      new Uint8Array(0),
    ];
    for (const b of other) expect(await rejects(g.writeBytes(b))).toBe(true);
    expect(t.wrote.length).toBe(0);
  });

  it('refuses a permitted unit that was changed, cut or joined to another', async () => {
    const cap = new EnrolCapability();
    const t = stub();
    const g = guardEnrolBytes(t, cap);
    const [u] = cap.permit(hello(), 'companion-frames', { xid: 1 });
    const changed = u!.slice();
    changed[changed.length - 3] = changed[changed.length - 3]! ^ 1;
    for (const b of [changed, u!.slice(0, -1), new Uint8Array([...u!, ...u!])]) expect(await rejects(g.writeBytes(b))).toBe(true);
    expect(t.wrote.length).toBe(0);
  });

  it('lets each permitted unit through once and only in its turn', async () => {
    const cap = new EnrolCapability();
    const t = stub();
    const g = guardEnrolBytes(t, cap);
    const big = prov({ blob: 'x'.repeat(3000) });
    const units = cap.permit(big, 'companion-frames', { xid: 2 });
    expect(units.length).toBeGreaterThan(1);
    // Out of order: the second unit before the first is refused.
    expect(await rejects(g.writeBytes(units[1]!))).toBe(true);
    await g.writeBytes(units[0]!);
    // The same unit again is refused: it was taken.
    expect(await rejects(g.writeBytes(units[0]!))).toBe(true);
    for (const u of units.slice(1)) await g.writeBytes(u);
    // The whole request again is refused until a new permit.
    for (const u of units) expect(await rejects(g.writeBytes(u))).toBe(true);
    expect(t.wrote.length).toBe(units.length);
    const [h] = cap.permit(hello(), 'companion-frames', { xid: 3 });
    await g.writeBytes(h!);
    expect(await rejects(g.writeBytes(h!))).toBe(true);
    expect(t.wrote.length).toBe(units.length + 1);
  });

  it('permits nothing after clear or revoke, and nothing permitted by another capability', async () => {
    const t = stub();
    const a = new EnrolCapability();
    const b = new EnrolCapability();
    const ga = guardEnrolBytes(t, a);
    const gb = guardEnrolBytes(t, b);
    const [u] = a.permit(hello(), 'companion-frames', { xid: 1 });
    expect(await rejects(gb.writeBytes(u!))).toBe(true);
    a.clear();
    expect(await rejects(ga.writeBytes(u!))).toBe(true);
    const [v] = a.permit(hello(), 'companion-frames', { xid: 1 });
    a.revoke();
    expect(await rejects(ga.writeBytes(v!))).toBe(true);
    expect(throws(() => a.permit(hello(), 'companion-frames', { xid: 1 }))).toBe(true);
    expect(t.wrote.length).toBe(0);
  });

  it('does not make the probe guard any wider: a non-enrolment caller still cannot send these requests', async () => {
    const units = [
      ...encodeMeconFrames(1, hello()).map((f) => encodeSerialFrame(f)),
      ...encodeMeconFrames(1, prov()).map((f) => encodeSerialFrame(f)),
      ...encodeMeconFrames(1, get()).map((f) => encodeSerialFrame(f)),
      encodeMeconLine(hello()),
      encodeMeconLine(prov()),
      encodeMeconLine(get()),
    ];
    const t = stub();
    const g = guardBytes(t);
    for (const u of units) {
      expect(throws(() => classifyProbeWrite(u))).toBe(true);
      expect(await rejects(g.writeBytes(u))).toBe(true);
    }
    expect(t.wrote.length).toBe(0);
  });
});
