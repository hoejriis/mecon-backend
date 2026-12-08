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
const apply = (set: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ v: 1, id: 'e4', op: 'config.apply', args: { set, ...extra } });
const anchor = (args: Record<string, unknown>) => JSON.stringify({ v: 1, id: 'e5', op: 'mqtt.profile.anchor', args: { profile: 0, ...args } });
const BROKER = { 'mqtt.profile.0.type': 'mecon', 'mqtt.profile.0.host': 'broker.example.org', 'mqtt.profile.0.port': 8883, 'mqtt.profile.0.tls': true, 'mqtt.profile.0.transport': 'wss', 'mqtt.profile.0.path': '/mqtt', 'mqtt.profile.0.site': 'x', 'mqtt.profile.0.user': 'u', 'mqtt.profile.0.pwd': 'p', 'mqtt.profile.0.priority': 1 };
const HEX = 'ab'.repeat(32);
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
  it('accepts exactly the enrolment requests', () => {
    expect(validateEnrolRequest(hello())).toBe('hello');
    expect(validateEnrolRequest(get())).toBe('deployment.get');
    expect(validateEnrolRequest(apply(BROKER))).toBe('config.apply');
    expect(validateEnrolRequest(anchor({ ca: 'MIIB' }))).toBe('mqtt.profile.anchor');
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

describe('config.schema: an open read of which settings the build has', () => {
  const schema = (args?: unknown) => JSON.stringify(args === undefined ? { v: 1, id: 'e6', op: 'config.schema' } : { v: 1, id: 'e6', op: 'config.schema', args });

  it('takes no args, or exactly a cursor of 0 to 10,000', () => {
    expect(validateEnrolRequest(schema())).toBe('config.schema');
    for (const cursor of [0, 6, 36, 10000]) expect(validateEnrolRequest(schema({ cursor })), String(cursor)).toBe('config.schema');
  });

  it('refuses any other args', () => {
    for (const args of [{}, null, [], 0, 'x', { cursor: -1 }, { cursor: 10001 }, { cursor: 1.5 }, { cursor: '0' }, { cursor: null }, { cursor: 0, key: 'wifi.profile.0.pwd' }, { cursor: 0, set: {} }, { key: 'name' }, { keys: ['name'] }])
      expect(throws(() => validateEnrolRequest(schema(args))), JSON.stringify(args)).toBe(true);
    expect(throws(() => validateEnrolRequest('{"v":1,"id":"e6","op":"config.schema","args":{"cursor":0,"cursor":1}}'))).toBe(true);
  });

  it('is permitted through the capability, once', async () => {
    const inner = stub();
    const cap = new EnrolCapability();
    const guarded = guardEnrolBytes(inner, cap);
    const units = cap.permit(schema({ cursor: 24 }), 'companion-frames', { xid: 3 });
    for (const u of units) await guarded.writeBytes(u);
    expect(inner.wrote.length).toBe(units.length);
    expect(await rejects(guarded.writeBytes(units[0]!))).toBe(true);
    expect(throws(() => cap.permit(schema({ cursor: 24, extra: 1 }), 'companion-frames', { xid: 4 }))).toBe(true);
  });
});

describe('the setup steps before the provisioning', () => {
  it('config.apply: every Wi-Fi and broker profile key, a whole broker profile in one request, at indexes 0 to 99', () => {
    expect(validateEnrolRequest(apply(BROKER))).toBe('config.apply');
    expect(validateEnrolRequest(apply({ 'wifi.profile.0.ssid': 'home', 'wifi.profile.0.pwd': 'secret', 'wifi.profile.0.priority': 2 }))).toBe('config.apply');
    expect(validateEnrolRequest(apply({ 'mqtt.profile.99.host': 'h' }))).toBe('config.apply');
    expect(validateEnrolRequest(apply(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`mqtt.profile.${i}.port`, 1883]))))).toBe('config.apply');
  });

  it('config.apply: refuses any other setting, a bad index, too many or no keys, confirm, dry and other members', () => {
    for (const k of ['name', 'radio', 'tx', 'connectivity.mode', 'battery.guard', 'wifi.pwd', 'wifi.profile.0', 'wifi.profile.0.host', 'mqtt.profile.0.ssid', 'mqtt.profile.0.anchor', 'mqtt.profile.100.host', 'mqtt.profile.01.host', 'mqtt.profile.-1.host', 'mqtt.profile.a.host', 'MQTT.profile.0.host', 'mqtt.profile.0.host ', 'prv.key', 'password'])
      expect(throws(() => validateEnrolRequest(apply({ [k]: 'x' }))), k).toBe(true);
    expect(throws(() => validateEnrolRequest(apply({ ...BROKER, name: 'x' })))).toBe(true);
    expect(throws(() => validateEnrolRequest(apply({})))).toBe(true);
    expect(throws(() => validateEnrolRequest(apply(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`mqtt.profile.${i}.port`, 1883])))))).toBe(true);
    expect(throws(() => validateEnrolRequest(apply(BROKER, { confirm: { within_s: 300 } })))).toBe(true);
    expect(throws(() => validateEnrolRequest(apply(BROKER, { dry: true })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'config.apply' })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'config.apply', args: { set: [] } })))).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'config.apply', args: { writes: [] } })))).toBe(true);
  });

  it('config.apply: a value is a string, a whole number or a boolean, nothing else', () => {
    for (const v of [null, 1.5, [], {}, ['a'], { v: 1 }])
      expect(throws(() => validateEnrolRequest(apply({ 'mqtt.profile.0.port': v }))), JSON.stringify(v)).toBe(true);
    for (const v of ['', 'x', 0, 65535, true, false]) expect(validateEnrolRequest(apply({ 'mqtt.profile.0.port': v }))).toBe('config.apply');
    // A text value is at most ENROL_VALUE_MAX_CHARS (256) characters.
    expect(validateEnrolRequest(apply({ 'mqtt.profile.0.host': 'h'.repeat(256) }))).toBe('config.apply');
    expect(throws(() => validateEnrolRequest(apply({ 'mqtt.profile.0.host': 'h'.repeat(257) })))).toBe(true);
    expect(throws(() => validateEnrolRequest(apply({ 'wifi.profile.0.pwd': 'p'.repeat(257) })))).toBe(true);
  });

  it('mqtt.profile.anchor: each form the firmware takes, at its limits', () => {
    expect(validateEnrolRequest(anchor({ ca: 'A'.repeat(1920) }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca: 'QUJD=' }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ fingerprint: HEX }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca_begin: { size: 1, sha256: HEX } }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca_begin: { size: 1440, sha256: HEX } }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca_add: { offset: 0, data: 'A'.repeat(1024) } }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca_add: { offset: 1919, data: 'A' } }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca_add: { offset: 896, data: 'A'.repeat(1024) } }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ ca_end: true }))).toBe('mqtt.profile.anchor');
    expect(validateEnrolRequest(anchor({ profile: 99, ca_end: true }))).toBe('mqtt.profile.anchor');
  });

  it('mqtt.profile.anchor: refuses clear, two forms, no form, no profile and anything past the limits', () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['clear', { clear: true }],
      ['two forms', { ca: 'QUJD', fingerprint: HEX }],
      ['no form', {}],
      ['no profile', { profile: undefined, ca_end: true }],
      ['a profile that is text', { profile: '0', ca_end: true }],
      ['profile 100', { profile: 100, ca_end: true }],
      ['profile -1', { profile: -1, ca_end: true }],
      ['profile 0.5', { profile: 0.5, ca_end: true }],
      ['an empty CA', { ca: '' }],
      ['a CA over 1,920', { ca: 'A'.repeat(1921) }],
      ['a CA not base64', { ca: 'not base64!' }],
      ['a CA as PEM', { ca: '-----BEGIN CERTIFICATE-----' }],
      ['a short fingerprint', { fingerprint: 'ab'.repeat(31) }],
      ['a fingerprint not hex', { fingerprint: 'zz'.repeat(32) }],
      ['ca_begin size 0', { ca_begin: { size: 0, sha256: HEX } }],
      ['ca_begin size 1441', { ca_begin: { size: 1441, sha256: HEX } }],
      ['ca_begin without sha256', { ca_begin: { size: 10 } }],
      ['ca_begin with more', { ca_begin: { size: 10, sha256: HEX, x: 1 } }],
      ['ca_add offset 1921', { ca_add: { offset: 1921, data: 'A' } }],
      ['ca_add ending past 1,920 base64 characters', { ca_add: { offset: 1920, data: 'A' } }],
      ['ca_add of 1,024 at 897', { ca_add: { offset: 897, data: 'A'.repeat(1024) } }],
      ['ca_add offset -1', { ca_add: { offset: -1, data: 'A' } }],
      ['ca_add empty', { ca_add: { offset: 0, data: '' } }],
      ['ca_add over 1,024', { ca_add: { offset: 0, data: 'A'.repeat(1025) } }],
      ['ca_add not base64', { ca_add: { offset: 0, data: '%%' } }],
      ['ca_add with more', { ca_add: { offset: 0, data: 'A', x: 1 } }],
      ['ca_end false', { ca_end: false }],
      ['ca_end as text', { ca_end: 'true' }],
      ['another member', { ca_end: true, note: 'x' }],
    ];
    for (const [why, args] of bad) expect(throws(() => validateEnrolRequest(anchor(args))), why).toBe(true);
    expect(throws(() => validateEnrolRequest(JSON.stringify({ v: 1, id: 'x', op: 'mqtt.profile.anchor' })))).toBe(true);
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
      encodeMeconLine(apply(BROKER)), // a valid setup request that was not the one permitted
      encodeMeconLine(anchor({ ca_end: true })),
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
      ...encodeMeconFrames(1, apply(BROKER)).map((f) => encodeSerialFrame(f)),
      ...encodeMeconFrames(1, anchor({ ca: 'QUJD' })).map((f) => encodeSerialFrame(f)),
      encodeMeconLine(apply(BROKER)),
      encodeMeconLine(anchor({ ca: 'QUJD' })),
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
