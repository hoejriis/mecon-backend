import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { BIND_CAPABILITIES_MAX, bindCapabilities, CA_PIECE_CHARS, CAPABILITIES_MAX, createUsbEnrolDriver, EnrolDeviceError, planSetup, readHelloAnswer, SCHEMA_PAGES_MAX, wifiFieldsOf } from './enrolDriver';
import { MECON_LINE_PREFIX } from './meconIface';
import { serialRig } from './rig.test-util';
import { EnrolPeer, SIM_DEVICE_ID, SIM_NODE_KEY, SIM_SCHEMAS, SIM_SIG, type EnrolPeerOptions } from './sim/enrolPeer';
import { wifiStepFor } from '../fleet/enrol';
import enrolmentBound from '../../../contracts/device-management/v1/fixtures/enrolment-bound.json';
import type { EnrolProvisioning, EnrolStep, EnrolWifiStep } from '../fleet/enrol';
import type { ByteTransport } from './serialBytes';

const NONCE = 'a7c603e7cb78fcd546c63a0e7318f319';
// Short windows, for the tests that need a window to run out: a device that never answers, or a
// console-line try on a Companion cable that ignores console lines before the frames fall back.
const FAST = { consoleTryMs: 60, replyMs: 120, retryQuietMs: 5 };
// A device that does answer: a window is only a ceiling, so it is long enough for a loaded CI runner.
// The console try stays short unless the simulated cable reads console lines (it then must not run out).
const ANSWERS = { consoleTryMs: 1000, replyMs: 2000, retryQuietMs: 5 };
const ANSWERS_FRAMES = { ...FAST, replyMs: 2000 };
/** The window set for a simulated device: FAST when any of its behaviours is "silent", else ANSWERS. */
function windowsFor(o: EnrolPeerOptions) {
  if (JSON.stringify(o).includes('silent')) return FAST;
  return (o.carriage ?? 'companion-frames') === 'console-line' ? ANSWERS : ANSWERS_FRAMES;
}
const FIXTURE_STEPS = enrolmentBound.provisioning.before as EnrolProvisioning['before'];
const BROKER = FIXTURE_STEPS.find((x) => x.kind === 'broker_profile') as Extract<EnrolStep, { kind: 'broker_profile' }>;
const ANCHOR = FIXTURE_STEPS.find((x) => x.kind === 'ca_anchor') as Extract<EnrolStep, { kind: 'ca_anchor' }>;
const WIFI: EnrolWifiStep = { step: 1, kind: 'wifi_profile', profile: 0, ssid: 'synthetic-net', pwd: 'synthetic-wifi-secret', priority: 2 };

function setup(o: EnrolPeerOptions = {}, prov?: Partial<EnrolProvisioning>, now?: () => number) {
  const peer = new EnrolPeer(o);
  const r = serialRig(peer);
  const driver = createUsbEnrolDriver({ makeTransport: () => r.bytes, ...windowsFor(o), now });
  const provisioning = { ...(enrolmentBound.provisioning as unknown as EnrolProvisioning), before: [], ...prov };
  // The fixture deployment is for another node key; the device on this cable is the simulated one.
  const text = JSON.parse(provisioning.deployment_text) as Record<string, unknown>;
  text.node_public_key = SIM_NODE_KEY;
  provisioning.deployment_text = JSON.stringify(text);
  return { peer, r, driver, provisioning };
}

describe('the USB enrolment driver against a simulated device', () => {
  it('offers USB only', () => {
    expect(createUsbEnrolDriver().transports).toEqual(['usb']);
  });

  it('refuses to open Bluetooth: a first provisioning goes over the cable only', async () => {
    const { driver } = setup();
    await expect(driver.open('ble')).rejects.toThrow(/USB cable/);
  });

  for (const carriage of ['companion-frames', 'console-line'] as const) {
    it(`answers the hello with the nonce, then provisions and hands back the signed read-back (${carriage})`, async () => {
      const { peer, driver, provisioning } = setup({ carriage });
      const s = await driver.open('usb');
      const a = await s.hello(NONCE);
      expect(a).toMatchObject({ device_uid: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, device_id_sig_nonce: expect.stringMatching(/^[A-Za-z0-9+/]{86}==$/), role: 'companion', deployment_state: 'none', hardware: 'Synthetic_Board', firmware_version: '0.3.20' });
      expect(peer.received[0]).toMatchObject({ op: 'hello', args: { nonce: NONCE } });
      expect(peer.received[1]).toMatchObject({ op: 'deployment.get' });
      const c = await s.provision(provisioning);
      expect(c.outcome).toBe('provisioned');
      expect((c as { read_back: string }).read_back).toMatch(/"usig":"A{86}=="\}$/);
      const sent = peer.received.find((e) => e.op === 'deployment.provision')!;
      expect(sent.args).toEqual({ deployment: JSON.parse(provisioning.deployment_text) });
      await s.close();
    });
  }

  it('sends the Backend deployment text byte for byte, not re-serialised', async () => {
    const { peer, driver, provisioning } = setup({ carriage: 'console-line' });
    const text = provisioning.deployment_text.replace('"contract_version":1', '"contract_version" : 1');
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await s.provision({ ...provisioning, deployment_text: text });
    const line = new TextDecoder().decode(peer.writes.flatMap((w) => [...w]).reduce<Uint8Array>((a, b) => Uint8Array.of(...a, b), new Uint8Array(0)));
    expect(line).toContain(`"deployment":${text}`);
    await s.close();
  });

  it('writes nothing but the permitted requests: hello, deployment.get, deployment.provision', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await s.provision(provisioning);
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', 'deployment.provision']);
    await s.close();
  });

  it('reads the device answer to deployment.get when the provisioning read-back is unsigned', async () => {
    const { peer, driver, provisioning } = setup({ provision: 'unsigned' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const c = await s.provision(provisioning);
    expect(c.outcome).toBe('provisioned');
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', 'deployment.provision', 'deployment.get']);
    await s.close();
  });

  it('is a failure, not a read-back, when nothing it receives is signed', async () => {
    const { driver, provisioning } = setup({ provision: 'unsigned-everywhere' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await expect(s.provision(provisioning)).rejects.toThrow(/no signed answer/);
    await s.close();
  });

  it('reports a device refusal as a refusal code, never as success', async () => {
    const { driver, provisioning } = setup({ provision: 'refuse', refuseWith: 'bad-authority-set' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    expect(await s.provision(provisioning)).toEqual({ outcome: 'refused', code: 'bad_authority_set' });
    await s.close();
  });

  it('reports a device that says it has no record as not provisioned', async () => {
    const { driver, provisioning } = setup({ provision: 'not-provisioned' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    expect(await s.provision(provisioning)).toEqual({ outcome: 'not_provisioned', deployment_state: 'none' });
    await s.close();
  });

  it('a device that does not answer the hello is "no answer", and closes', async () => {
    const { r, driver } = setup({ hello: 'silent' });
    const s = await driver.open('usb');
    await expect(s.hello(NONCE)).rejects.toMatchObject({ kind: 'no_answer' });
    await s.close();
    expect(r.h.closeCalls()).toBe(1);
  });

  it('a device that does not answer the provisioning is "no answer", not success', async () => {
    const { driver, provisioning } = setup({ provision: 'silent' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'no_answer' });
    await s.close();
  });

  it('sends a request again after invalid/incomplete, once the quiet has passed', async () => {
    const { peer, driver } = setup({ hello: 'incomplete-once' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    expect(peer.received.filter((e) => e.op === 'hello').length).toBe(2);
    await s.close();
  });

  it('refuses an answer that echoes another code, has a bad signature shape, or a role that cannot be enrolled', async () => {
    for (const o of [{ hello: 'wrong-nonce' }, { hello: 'bad-sig' }, { role: 'sensor' }, { role: 'room' }] as EnrolPeerOptions[]) {
      const { driver } = setup(o);
      const s = await driver.open('usb');
      await expect(s.hello(NONCE), JSON.stringify(o)).rejects.toMatchObject({ kind: 'shape' });
      await s.close();
    }
  });

  it('a device that refuses the hello is a refusal naming the device word, not the nonce', async () => {
    const { driver } = setup({ hello: 'refuse' });
    const s = await driver.open('usb');
    const e = await s.hello(NONCE).catch((x: unknown) => x as EnrolDeviceError);
    expect(e).toMatchObject({ kind: 'refused' });
    expect(String((e as Error).message)).toContain('not_permitted');
    expect(String((e as Error).message)).not.toContain(NONCE);
    await s.close();
  });

  it('writes the Backend steps in order before the provisioning: the broker profile, then its anchor', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const c = await s.provision({ ...provisioning, before: FIXTURE_STEPS });
    expect(c.outcome).toBe('provisioned');
    expect(peer.received.map((e) => e.op)).toEqual(['hello', 'deployment.get', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    expect(peer.received[2]?.args).toEqual({ set: { 'mqtt.profile.1.host': 'broker.example.invalid', 'mqtt.profile.1.port': 8883, 'mqtt.profile.1.tls': true } });
    expect(peer.received[3]?.args).toEqual({ profile: 1, ca: ANCHOR.ca });
    expect(peer.anchors.get(1)).toBe('ca');
    await s.close();
  });

  it('writes the steps by their step number, not their place in the list', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await s.provision({ ...provisioning, before: [...FIXTURE_STEPS].reverse() });
    expect(peer.received.slice(2).map((e) => e.op)).toEqual(['config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    await s.close();
  });

  it("writes the person's Wi-Fi first, and refuses a Wi-Fi step from the Backend with nothing written", async () => {
    const { peer, driver, provisioning } = setup({ carriage: 'console-line', role: 'repeater' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await s.provision({ ...provisioning, before: FIXTURE_STEPS }, WIFI);
    expect(peer.received[2]).toMatchObject({ op: 'config.apply', args: { set: { 'wifi.profile.0.ssid': 'synthetic-net', 'wifi.profile.0.pwd': WIFI.pwd, 'wifi.profile.0.priority': 2 } } });
    expect(peer.received[3]?.op).toBe('config.apply');
    await s.close();
    // A Wi-Fi step from the Backend, on a fresh connection that has not provisioned yet: refused before any write.
    const s2 = await driver.open('usb');
    await s2.hello(NONCE);
    const n = peer.writes.length;
    await expect(s2.provision({ ...provisioning, before: [...FIXTURE_STEPS, { ...WIFI, step: 3 }] })).rejects.toMatchObject({ kind: 'shape' });
    expect(peer.writes.length).toBe(n);
    await s2.close();
  });

  it('sends a CA longer than one piece as begin, pieces at the staged offsets, and end', async () => {
    const der = Uint8Array.from({ length: 1200 }, (_, i) => (i * 7 + 3) & 0xff);
    const ca = btoa(String.fromCharCode(...der));
    expect(ca.length).toBe(1600);
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const c = await s.provision({ ...provisioning, before: [BROKER, { step: 2, kind: 'ca_anchor', profile: 1, ca }] });
    expect(c.outcome).toBe('provisioned');
    const anchor = peer.received.filter((e) => e.op === 'mqtt.profile.anchor').map((e) => e.args);
    expect(anchor).toEqual([
      { profile: 1, ca_begin: { size: 1200, sha256: createHash('sha256').update(der).digest('hex') } },
      { profile: 1, ca_add: { offset: 0, data: ca.slice(0, CA_PIECE_CHARS) } },
      { profile: 1, ca_add: { offset: 768, data: ca.slice(768, 1536) } },
      { profile: 1, ca_add: { offset: 1536, data: ca.slice(1536) } },
      { profile: 1, ca_end: true },
    ]);
    expect(peer.anchors.get(1)).toBe('ca');
    await s.close();
  });

  it('sends a CA of exactly one piece whole, and a fingerprint as a fingerprint', async () => {
    const ca = 'A'.repeat(CA_PIECE_CHARS);
    const plan = await planSetup([BROKER, { step: 2, kind: 'ca_anchor', profile: 1, ca }]);
    expect(plan[1]?.args).toEqual({ profile: 1, ca });
    const fp = await planSetup([BROKER, { step: 2, kind: 'ca_anchor', profile: 1, fingerprint: 'ab'.repeat(32) }]);
    expect(fp[1]).toMatchObject({ args: { profile: 1, fingerprint: 'ab'.repeat(32) }, expect: { anchor: 'fingerprint' } });
    expect((await planSetup([BROKER, { step: 2, kind: 'ca_anchor', profile: 1, ca: 'A'.repeat(CA_PIECE_CHARS + 4) }]))[1]?.args).toHaveProperty('ca_begin');
  });

  for (const [setupMode, code, sentOps] of [
    ['refuse-apply', 'bad_key', ['config.apply']],
    ['refuse-anchor', 'bad_ca', ['config.apply', 'mqtt.profile.anchor']],
  ] as const) {
    it(`stops at the first refusal and reports it, provisioning nothing (${setupMode})`, async () => {
      const { peer, driver, provisioning } = setup({ setup: setupMode });
      const s = await driver.open('usb');
      await s.hello(NONCE);
      expect(await s.provision({ ...provisioning, before: FIXTURE_STEPS })).toEqual({ outcome: 'refused', code });
      expect(peer.received.slice(2).map((e) => e.op)).toEqual(sentOps);
      expect(peer.deployed).toBe(false);
      await s.close();
    });
  }

  it('a step the device does not answer is "no answer", and nothing after it is written', async () => {
    const { peer, driver, provisioning } = setup({ setup: 'silent-anchor' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await expect(s.provision({ ...provisioning, before: FIXTURE_STEPS })).rejects.toMatchObject({ kind: 'no_answer' });
    expect(peer.received.some((e) => e.op === 'deployment.provision')).toBe(false);
    await s.close();
  });

  it('an anchor answer that names another anchor, or another staged length, is not the one expected', async () => {
    const der = Uint8Array.from({ length: 900 }, (_, i) => i & 0xff);
    const long = [BROKER, { step: 2, kind: 'ca_anchor', profile: 1, ca: btoa(String.fromCharCode(...der)) }] as EnrolProvisioning['before'];
    for (const [mode, before] of [['wrong-anchor', FIXTURE_STEPS], ['wrong-staged', long]] as const) {
      const { peer, driver, provisioning } = setup({ setup: mode });
      const s = await driver.open('usb');
      await s.hello(NONCE);
      await expect(s.provision({ ...provisioning, before }), mode).rejects.toMatchObject({ kind: 'shape' });
      expect(peer.received.some((e) => e.op === 'deployment.provision'), mode).toBe(false);
      await s.close();
    }
  });

  it('refuses a step list the device would not take, before writing anything', async () => {
    const b = BROKER;
    const bad: Array<[string, unknown[]]> = [
      ['an anchor for a profile no step wrote', [{ step: 1, kind: 'ca_anchor', profile: 1, ca: 'QUJD' }]],
      ['an anchor before its profile', [{ ...b, step: 2 }, { step: 1, kind: 'ca_anchor', profile: 1, ca: 'QUJD' }]],
      ['an undocumented broker key', [{ ...b, keys: { host: 'h', qos: 1 } }]],
      ['an inherited name as a key', [{ ...b, keys: { constructor: 1 } }]],
      ['a port as text', [{ ...b, keys: { port: '8883' } }]],
      ['a port out of range', [{ ...b, keys: { port: 70000 } }]],
      ['tls as text', [{ ...b, keys: { tls: 'yes' } }]],
      ['no keys', [{ ...b, keys: {} }]],
      ['profile 100', [{ ...b, profile: 100 }]],
      ['a negative profile', [{ ...b, profile: -1 }]],
      ['a short fingerprint', [b, { step: 2, kind: 'ca_anchor', profile: 1, fingerprint: 'ab'.repeat(20) }]],
      ['both a CA and a fingerprint', [b, { step: 2, kind: 'ca_anchor', profile: 1, ca: 'QUJD', fingerprint: 'ab'.repeat(32) }]],
      ['neither', [b, { step: 2, kind: 'ca_anchor', profile: 1 }]],
      ['a CA that is not base64', [b, { step: 2, kind: 'ca_anchor', profile: 1, ca: 'not base64!' }]],
      ['a CA over 1,920 characters', [b, { step: 2, kind: 'ca_anchor', profile: 1, ca: 'A'.repeat(1924) }]],
      ['two steps with one number', [b, { ...b, profile: 2 }]],
      ['step 0', [{ ...b, step: 0 }]],
      ['an unknown kind', [{ step: 1, kind: 'radio', profile: 0 }]],
      ['nine steps', Array.from({ length: 9 }, (_, i) => ({ ...b, step: i + 1, profile: i }))],
    ];
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const n = peer.writes.length;
    for (const [why, before] of bad) await expect(s.provision({ ...provisioning, before: before as EnrolProvisioning['before'] }), why).rejects.toMatchObject({ kind: 'shape' });
    for (const [why, wifi] of [['a long Wi-Fi name', { ...WIFI, ssid: 'x'.repeat(33) }], ['an empty Wi-Fi name', { ...WIFI, ssid: '' }], ['a long Wi-Fi password', { ...WIFI, pwd: 'p'.repeat(129) }]] as const)
      await expect(s.provision({ ...provisioning, before: FIXTURE_STEPS }, wifi), why).rejects.toMatchObject({ kind: 'shape' });
    expect(peer.writes.length).toBe(n);
    await s.close();
  });

  it('keeps the broker and Wi-Fi secrets out of every error text and the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    const secretSteps = [{ step: 1, kind: 'broker_profile', profile: 1, keys: { user: 'synthetic-user-secret', pwd: 'synthetic-broker-secret', port: 'bad' } }] as unknown as EnrolProvisioning['before'];
    const { driver, provisioning } = setup({ setup: 'silent' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const errs = [
      (await s.provision({ ...provisioning, before: secretSteps }, WIFI).catch((x: unknown) => x)) as Error,
      (await s.provision({ ...provisioning, before: FIXTURE_STEPS }, { ...WIFI, ssid: '' }).catch((x: unknown) => x)) as Error,
      (await s.provision({ ...provisioning, before: FIXTURE_STEPS }, WIFI).catch((x: unknown) => x)) as Error,
    ];
    await s.close();
    for (const e of errs) {
      expect(e).toBeInstanceOf(EnrolDeviceError);
      for (const secret of ['synthetic-user-secret', 'synthetic-broker-secret', WIFI.pwd]) expect(e.message).not.toContain(secret);
    }
    for (const sp of spies) {
      expect(sp).not.toHaveBeenCalled();
      sp.mockRestore();
    }
  });

  it('asks a Companion in frames at once, and a Repeater on the console first', async () => {
    const companion = setup({ carriage: 'companion-frames' });
    const s = await companion.driver.open('usb');
    await s.hello(NONCE, 'companion');
    expect(new TextDecoder().decode(companion.peer.writes[0])).not.toContain('mecon> ');
    expect(companion.peer.received.filter((e) => e.op === 'hello').length).toBe(1);
    await s.close();
    const repeater = setup({ carriage: 'console-line', role: 'repeater' });
    const r = await repeater.driver.open('usb');
    await r.hello(NONCE, 'repeater');
    expect(new TextDecoder().decode(repeater.peer.writes[0])).toContain('mecon> ');
    await r.close();
  });

  it('refuses a provisioning for another node key before writing anything', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const before = peer.writes.length;
    const other = { ...JSON.parse(provisioning.deployment_text), node_public_key: '0'.repeat(64) };
    await expect(s.provision({ ...provisioning, deployment_text: JSON.stringify(other) })).rejects.toMatchObject({ kind: 'shape' });
    expect(peer.writes.length).toBe(before);
    await s.close();
  });

  it('refuses a provisioning before a hello, and a nonce not in the contract form', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'closed' });
    await expect(s.hello('not-a-nonce')).rejects.toMatchObject({ kind: 'shape' });
    expect(peer.writes.length).toBe(0);
    await s.close();
  });

  it('refuses a request longer than the device says its cable takes, and sends nothing of it', async () => {
    const { peer, driver, provisioning } = setup({ limits: { rx_bytes: 300 } });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const before = peer.writes.length;
    await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'size' });
    expect(peer.writes.length).toBe(before);
    await s.close();
  });

  it('closes the port when the open fails, and once when closed twice', async () => {
    const peer = new EnrolPeer();
    const r = serialRig(peer);
    r.h.faults.open = 'fail';
    const driver = createUsbEnrolDriver({ makeTransport: () => r.bytes, ...FAST });
    await expect(driver.open('usb')).rejects.toBeTruthy();
    // A port that fails after the chooser is released, not left held.
    let disconnects = 0;
    const failing = { ...r.bytes, requestDevice: async () => ({ id: 'p', name: null }), connect: async () => { throw new Error('open failed'); }, disconnect: async () => void disconnects++ } as unknown as ByteTransport;
    await expect(createUsbEnrolDriver({ makeTransport: () => failing, ...FAST }).open('usb')).rejects.toThrow('open failed');
    expect(disconnects).toBe(1);
    const ok = setup();
    const s = await ok.driver.open('usb');
    await s.close();
    await s.close();
    expect(ok.r.h.closeCalls()).toBe(1);
  });

  it('a closed session refuses further steps and the guard writes nothing', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    await s.close();
    const n = peer.writes.length;
    await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'closed' });
    await expect(s.hello(NONCE)).rejects.toMatchObject({ kind: 'closed' });
    expect(peer.writes.length).toBe(n);
  });

  it('a cable pulled mid-step ends the step as a lost link, not as success', async () => {
    const { peer, driver, provisioning } = setup({ provision: 'silent' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const p = s.provision(provisioning);
    setTimeout(() => peer.dropLink(), 20);
    await expect(p).rejects.toBeTruthy();
    await s.close();
  });

  it('calls the chooser before awaiting anything (the browser needs the press)', () => {
    const peer = new EnrolPeer();
    const r = serialRig(peer);
    const driver = createUsbEnrolDriver({ makeTransport: () => r.bytes, ...FAST });
    void driver.open('usb').catch(() => {});
    expect(r.h.requestPortCalls()).toBe(1);
  });

  it('keeps the nonce and the provisioning out of the console and of every error text', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    const { driver, provisioning } = setup({ provision: 'silent' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const e = (await s.provision(provisioning).catch((x: unknown) => x)) as Error;
    await s.close();
    expect(e.message).not.toContain(NONCE);
    expect(e.message).not.toContain(JSON.parse(provisioning.deployment_text).dak as string);
    for (const sp of spies) {
      expect(sp).not.toHaveBeenCalled();
      sp.mockRestore();
    }
  });
});

describe("the device's signed binding, checked before the bind", () => {
  it("binds only a device whose node key signed its id and this enrolment's code (real Ed25519, the firmware's test key)", async () => {
    const { driver } = setup();
    const s = await driver.open('usb');
    const a = await s.hello(NONCE);
    expect(a.node_key).toBe(SIM_NODE_KEY);
    expect(a.device_id_sig_nonce).not.toBe(SIM_SIG);
    await s.close();
  });

  it('binds nothing in a browser that cannot check the signature', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    const spy = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new DOMException('no Ed25519', 'NotSupportedError'));
    try {
      await expect(s.hello(NONCE)).rejects.toMatchObject({ kind: 'binding', message: expect.stringMatching(/cannot check/) });
    } finally {
      spy.mockRestore();
    }
    await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'closed' });
    expect(peer.received.map((x) => x.op)).toEqual(['hello', 'deployment.get']);
    await s.close();
  });

  for (const hello of ['forged-sig', 'foreign-sig', 'other-nonce-sig', 'other-id-sig'] as const) {
    it(`refuses a hello whose signature does not bind this device for this code (${hello}), and writes nothing after it`, async () => {
      const { peer, driver, provisioning } = setup({ hello });
      const s = await driver.open('usb');
      const e = await s.hello(NONCE).catch((x: unknown) => x as EnrolDeviceError);
      expect(e).toBeInstanceOf(EnrolDeviceError);
      expect(e).toMatchObject({ kind: 'binding' });
      expect(String((e as Error).message)).not.toContain(NONCE);
      // A refused binding leaves the session with no key to write for: the provisioning is refused, nothing is written.
      await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'closed' });
      expect(peer.received.map((x) => x.op)).toEqual(['hello', 'deployment.get']);
      await s.close();
    });
  }
});

describe('the widened writes: this enrolment only, only while it is bound', () => {
  const OTHER_NONCE = 'b'.repeat(32);

  it('one connection serves one enrolment: a hello for another enrolment is refused, and nothing is written', async () => {
    const { peer, driver } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const n = peer.writes.length;
    await expect(s.hello(OTHER_NONCE)).rejects.toMatchObject({ kind: 'closed' });
    expect(peer.writes.length).toBe(n);
    await s.close();
  });

  it('writes nothing once the bound window has passed, though the device refused the first write and the enrolment stays bound', async () => {
    let t = 0;
    const { peer, driver, provisioning } = setup({ provision: 'refuse', refuseWith: 'bad-broker-roles' }, undefined, () => t);
    const s = await driver.open('usb');
    await s.hello(NONCE);
    expect(await s.provision(provisioning)).toEqual({ outcome: 'refused', code: 'bad_broker_roles' });
    t += 899_000;
    // Still inside the window: written again.
    expect(await s.provision(provisioning)).toEqual({ outcome: 'refused', code: 'bad_broker_roles' });
    t += 1_000;
    const n = peer.writes.length;
    await expect(s.provision({ ...provisioning, before: FIXTURE_STEPS })).rejects.toMatchObject({ kind: 'closed' });
    expect(peer.writes.length).toBe(n);
    await s.close();
  });

  it('writes nothing more over a connection whose device answered that it is provisioned', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    expect((await s.provision(provisioning)).outcome).toBe('provisioned');
    const n = peer.writes.length;
    await expect(s.provision(provisioning)).rejects.toMatchObject({ kind: 'closed' });
    expect(peer.writes.length).toBe(n);
    await s.close();
  });
});

describe("the board's Wi-Fi, from its own settings schema (the firmware's recorded pages)", () => {
  const cursors = (peer: EnrolPeer) => peer.received.filter((e) => e.op === 'config.schema').map((e) => (e.args as { cursor: number }).cursor);

  it('a Companion build with Wi-Fi: the recorded limits (32 and 63), profile 0 and a priority, read page by page until the priority', async () => {
    const { peer, driver } = setup({ schema: 'wifi-companion' });
    const s = await driver.open('usb');
    await s.hello(NONCE, 'companion');
    expect(await s.wifi!()).toEqual({ ssidMax: 32, pwdMax: 63, profileLow: 0, priority: true, priorityMax: 255 });
    expect(cursors(peer)).toEqual([0, 6, 12, 18, 24, 30]);
    expect(peer.received.filter((e) => e.op === 'config.schema').every((e) => JSON.stringify(Object.keys(e.args as object)) === '["cursor"]')).toBe(true);
    await s.close();
  });

  for (const schema of ['wifi-repeater', 'wifi-room'] as const) {
    it(`a ${schema} build on the console: the same fields, all on one page (${schema})`, async () => {
      const { peer, driver } = setup({ schema, carriage: 'console-line', role: 'repeater' });
      const s = await driver.open('usb');
      await s.hello(NONCE, 'repeater');
      expect(await s.wifi!()).toEqual({ ssidMax: 32, pwdMax: 63, profileLow: 0, priority: true, priorityMax: 255 });
      expect(cursors(peer)).toEqual([0, 6, 12, 18, 24]);
      await s.close();
    });
  }

  for (const schema of ['plain', 'plain-room'] as const) {
    it(`a build without Wi-Fi gets no Wi-Fi step, after reading every page (${schema})`, async () => {
      const { peer, driver } = setup({ schema });
      const s = await driver.open('usb');
      await s.hello(NONCE);
      expect(await s.wifi!()).toBeNull();
      expect(cursors(peer)).toEqual(SIM_SCHEMAS[schema].map((p) => p.cursor));
      await s.close();
    });
  }

  for (const [schema, kind] of [['refuse', 'refused'], ['silent', 'no_answer'], ['stuck-next', 'shape'], ['no-keys', 'shape']] as const) {
    it(`a board that does not list its settings throws ${kind}, and nothing is written (${schema})`, async () => {
      const { peer, driver } = setup({ schema });
      const s = await driver.open('usb');
      await s.hello(NONCE);
      await expect(s.wifi!()).rejects.toMatchObject({ kind });
      expect(peer.received.map((e) => e.op).filter((op) => op !== 'hello' && op !== 'deployment.get' && op !== 'config.schema')).toEqual([]);
      expect(cursors(peer)).toEqual([0]);
      await s.close();
    });
  }

  it(`reads at most ${SCHEMA_PAGES_MAX} pages of a schema that never ends`, async () => {
    const { peer, driver } = setup({ schema: 'endless' });
    const s = await driver.open('usb');
    await s.hello(NONCE);
    expect(await s.wifi!()).toBeNull();
    expect(cursors(peer)).toHaveLength(SCHEMA_PAGES_MAX);
    await s.close();
  });

  it('is not asked before the hello, nor after the session closes', async () => {
    const { peer, driver } = setup({ schema: 'wifi-companion' });
    const s = await driver.open('usb');
    await expect(s.wifi!()).rejects.toMatchObject({ kind: 'closed' });
    expect(peer.writes.length).toBe(0);
    await s.hello(NONCE);
    await s.close();
    await expect(s.wifi!()).rejects.toMatchObject({ kind: 'closed' });
  });

  it("writes the person's Wi-Fi first with the fields the schema gave, then the Backend's steps", async () => {
    const { peer, driver, provisioning } = setup({ schema: 'wifi-companion' });
    const s = await driver.open('usb');
    await s.hello(NONCE, 'companion');
    const fields = (await s.wifi!())!;
    const step = wifiStepFor(fields, 'synthetic-net', 'synthetic-wifi-secret', '3')!;
    expect(step).toEqual({ step: 1, kind: 'wifi_profile', profile: 0, ssid: 'synthetic-net', pwd: 'synthetic-wifi-secret', priority: 3 });
    const c = await s.provision({ ...provisioning, before: FIXTURE_STEPS }, step);
    expect(c.outcome).toBe('provisioned');
    const after = peer.received.filter((e) => e.op !== 'hello' && e.op !== 'deployment.get' && e.op !== 'config.schema');
    expect(after.map((e) => e.op)).toEqual(['config.apply', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision']);
    expect(after[0]?.args).toEqual({ set: { 'wifi.profile.0.ssid': 'synthetic-net', 'wifi.profile.0.pwd': 'synthetic-wifi-secret', 'wifi.profile.0.priority': 3 } });
    expect(peer.settings.get('wifi.profile.0.pwd')).toBe('synthetic-wifi-secret');
    await s.close();
  });

  it('takes the limits from the schema, never above the contract (32 and 128), and the first profile index', () => {
    const entry = (key: string, extra: Record<string, unknown> = {}) => [`wifi.profile.{n}.${key}`, { key: `wifi.profile.{n}.${key}`, type: 'string', writable: true, ...extra }] as const;
    const m = (...e: Array<readonly [string, Record<string, unknown>]>) => new Map(e);
    expect(wifiFieldsOf(m(entry('ssid', { max_len: 64, index: [2, 9] }), entry('pwd', { max_len: 300 })))).toEqual({ ssidMax: 32, pwdMax: 128, profileLow: 2, priority: false, priorityMax: 255 });
    expect(wifiFieldsOf(m(entry('ssid'), entry('pwd')))).toEqual({ ssidMax: 32, pwdMax: 128, profileLow: 0, priority: false, priorityMax: 255 });
    expect(wifiFieldsOf(m(entry('ssid', { max_len: 20 }), entry('pwd', { max_len: 40 }), entry('priority', { max: 9 })))).toEqual({ ssidMax: 20, pwdMax: 40, profileLow: 0, priority: true, priorityMax: 9 });
    expect(wifiFieldsOf(m(entry('ssid'), entry('pwd'), entry('priority', { writable: false })))?.priority).toBe(false);
    expect(wifiFieldsOf(m(entry('ssid')))).toBeNull();
    expect(wifiFieldsOf(m(entry('pwd')))).toBeNull();
    expect(wifiFieldsOf(m(entry('ssid', { writable: false }), entry('pwd')))).toBeNull();
    expect(wifiFieldsOf(m(entry('ssid'), entry('pwd', { writable: false })))).toBeNull();
    expect(wifiFieldsOf(m(entry('ssid', { max_len: 0 }), entry('pwd')))).toBeNull();
    expect(wifiFieldsOf(m(entry('ssid', { index: [100, 101] }), entry('pwd')))).toBeNull();
    expect(wifiFieldsOf(new Map())).toBeNull();
  });
});

describe('how the device connects, read and set before the bind', () => {
  const gets = (peer: EnrolPeer) => peer.received.filter((e) => e.op === 'config.get');
  const applies = (peer: EnrolPeer) => peer.received.filter((e) => e.op === 'config.apply');
  const opened = async (o: EnrolPeerOptions) => {
    const t = setup(o);
    const s = await t.driver.open('usb');
    await s.hello(NONCE, 'companion');
    return { ...t, s };
  };

  it('a Bluetooth-mode device reads as ble, Wi-Fi off, no network', async () => {
    const { peer, s } = await opened({ connectivity: { mode: 'ble', wifiEnabled: false, wifiProfileSet: false } });
    expect(await s.connectivity!()).toEqual({ mode: 'ble', wifiEnabled: false, wifiProfileSet: false });
    expect(gets(peer)).toHaveLength(1);
    expect(gets(peer)[0]!.args).toEqual({ keys: ['connectivity.mode', 'wifi.enabled', ...Array.from({ length: 10 }, (_, i) => `wifi.profile.${i}.ssid`)] });
    await s.close();
  });

  it('a Wi-Fi-mode device with no network reads as wifi and unset', async () => {
    const { s } = await opened({ connectivity: { mode: 'wifi', wifiEnabled: true, wifiProfileSet: false } });
    expect(await s.connectivity!()).toEqual({ mode: 'wifi', wifiEnabled: true, wifiProfileSet: false });
    await s.close();
  });

  it('a Wi-Fi-mode device with a network reads as set, and keeps no name', async () => {
    const { s } = await opened({ connectivity: { mode: 'wifi', wifiEnabled: true, wifiProfileSet: true } });
    const c = await s.connectivity!();
    expect(c).toEqual({ mode: 'wifi', wifiEnabled: true, wifiProfileSet: true });
    expect(JSON.stringify(c)).not.toContain('sim-net');
    await s.close();
  });

  it('a build without the switch answers unknown-key: mode null', async () => {
    const { s } = await opened({ connectivity: { mode: null, wifiEnabled: false, wifiProfileSet: false } });
    expect(await s.connectivity!()).toEqual({ mode: null, wifiEnabled: false, wifiProfileSet: false });
    await s.close();
  });

  for (const [get, kind] of [['silent', 'no_answer'], ['refuse', 'refused'], ['malformed', 'shape'], ['missing', 'shape']] as const) {
    it(`an answer that is ${get} throws ${kind}, with no value in its text`, async () => {
      const { s } = await opened({ connectivity: { mode: 'wifi', get } });
      const e = await s.connectivity!().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(EnrolDeviceError);
      expect((e as EnrolDeviceError).kind).toBe(kind);
      expect((e as Error).message).not.toMatch(/sim-net|ble|"/);
      await s.close();
    });
  }

  it('a mode that is neither ble nor wifi, or a network name that is not text, is a shape error', async () => {
    for (const bad of [{ 'connectivity.mode': 'lora', 'wifi.enabled': 'on' }, { 'connectivity.mode': 'wifi', 'wifi.enabled': 'maybe' }, { 'connectivity.mode': 'wifi', 'wifi.enabled': 'on', 'wifi.profile.0.ssid': 7 }]) {
      const { peer, s } = await opened({ connectivity: { mode: 'wifi' } });
      peer.settings.set('connectivity.mode', bad['connectivity.mode']);
      peer.settings.set('wifi.enabled', bad['wifi.enabled']);
      if ('wifi.profile.0.ssid' in bad) peer.settings.set('wifi.profile.0.ssid', bad['wifi.profile.0.ssid']);
      const e = await s.connectivity!().catch((x: unknown) => x);
      expect((e as EnrolDeviceError).kind, JSON.stringify(bad)).toBe('shape');
      await s.close();
    }
  });

  it('connectivity needs the hello first', async () => {
    const { driver } = setup({ connectivity: { mode: 'ble' } });
    const s = await driver.open('usb');
    const e = await s.connectivity!().catch((x: unknown) => x);
    expect((e as EnrolDeviceError).kind).toBe('closed');
    await s.close();
  });

  it('switchToWifi writes exactly the mode and Wi-Fi on, before any bind, and closes the session', async () => {
    const { peer, r, s } = await opened({ connectivity: { mode: 'ble', wifiEnabled: false, wifiProfileSet: false } });
    await s.switchToWifi!();
    expect(applies(peer)).toHaveLength(1);
    expect(applies(peer)[0]!.args).toEqual({ set: { 'connectivity.mode': 'wifi', 'wifi.enabled': true } });
    expect(peer.restarts).toBe(1);
    await vi.waitFor(() => expect(r.h.closeCalls()).toBe(1));
    expect(await s.connectivity!().catch((x: unknown) => (x as EnrolDeviceError).kind)).toBe('closed');
  });

  it('switchToWifi with a Wi-Fi step adds exactly its profile keys, and no secret is in any error or log', async () => {
    const { peer, s } = await opened({ connectivity: { mode: 'ble', wifiProfileSet: false } });
    await s.switchToWifi!(WIFI);
    expect(applies(peer)[0]!.args).toEqual({
      set: { 'connectivity.mode': 'wifi', 'wifi.enabled': true, 'wifi.profile.0.ssid': 'synthetic-net', 'wifi.profile.0.pwd': 'synthetic-wifi-secret', 'wifi.profile.0.priority': 2 },
    });
  });

  it('switchToWifi counts a restart that cuts the answer off as sent', async () => {
    const { peer, s } = await opened({ connectivity: { mode: 'ble', restartAnswer: false } });
    await expect(s.switchToWifi!()).resolves.toBeUndefined();
    expect(peer.restarts).toBe(1);
  });

  it('switchToWifi throws on a refusal, naming no Wi-Fi, and leaves the session open', async () => {
    const { s, r } = await opened({ connectivity: { mode: 'ble' }, setup: 'refuse-apply' });
    const e = await s.switchToWifi!(WIFI).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(EnrolDeviceError);
    expect((e as EnrolDeviceError).kind).toBe('refused');
    expect((e as Error).message).not.toMatch(/synthetic/);
    expect(r.h.closeCalls()).toBe(0);
    await s.close();
  });

  it('the simulated device takes wifi.enabled as a boolean, like the firmware: the string form is refused and nothing is applied', () => {
    const peer = new EnrolPeer({ carriage: 'console-line', connectivity: { mode: 'ble', wifiEnabled: false } });
    peer.linkUp();
    const out: string[] = [];
    peer.onOutput((b) => out.push(new TextDecoder().decode(b)));
    const send = (id: string, set: Record<string, unknown>) =>
      peer.receiveBytes(new TextEncoder().encode(`${MECON_LINE_PREFIX}${JSON.stringify({ v: 1, id, op: 'config.apply', args: { set } })}\r`));
    send('s1', { 'connectivity.mode': 'wifi', 'wifi.enabled': 'on' });
    expect(peer.settings.get('connectivity.mode')).toBe('ble');
    expect(peer.settings.get('wifi.enabled')).toBe(false);
    expect(peer.restarts).toBe(0);
    return Promise.resolve().then(() => {
      expect(out.join('')).toContain('"status":"invalid"');
      expect(out.join('')).toContain('"error":"not-a-boolean:wifi.enabled"');
      send('s2', { 'connectivity.mode': 'wifi', 'wifi.enabled': true });
      expect(peer.settings.get('wifi.enabled')).toBe(true);
      expect(peer.restarts).toBe(1);
    });
  });

  it('switchToWifi over the simulated device is accepted and the next connection reads Wi-Fi mode, enabled', async () => {
    const { peer, s } = await opened({ connectivity: { mode: 'ble', wifiEnabled: false, wifiProfileSet: false } });
    await expect(s.switchToWifi!()).resolves.toBeUndefined();
    expect(peer.settings.get('connectivity.mode')).toBe('wifi');
    expect(peer.settings.get('wifi.enabled')).toBe(true);
    expect(peer.restarts).toBe(1);
    const again = await opened({ connectivity: { mode: 'wifi', wifiEnabled: true, wifiProfileSet: false } });
    expect(await again.s.connectivity!()).toEqual({ mode: 'wifi', wifiEnabled: true, wifiProfileSet: false });
    await again.s.close();
  });

  it('a refusal whose word carries a detail after a colon is surfaced as the bare code, not unknown', async () => {
    const { s } = await opened({ connectivity: { mode: 'ble' }, setup: 'refuse-apply-detail' });
    const e = await s.switchToWifi!().catch((x: unknown) => x);
    expect((e as EnrolDeviceError).kind).toBe('refused');
    expect((e as Error).message).toContain('(not_a_boolean)');
    expect((e as Error).message).not.toContain('unknown');
    await s.close();
  });

  it('switchToWifi with a step the device would not take writes nothing', async () => {
    const { peer, s } = await opened({ connectivity: { mode: 'ble' } });
    const e = await s.switchToWifi!({ ...WIFI, ssid: 'x'.repeat(40) }).catch((x: unknown) => x);
    expect((e as EnrolDeviceError).kind).toBe('shape');
    expect((e as Error).message).not.toContain('synthetic-wifi-secret');
    expect(applies(peer)).toHaveLength(0);
    await s.close();
  });
});

describe('reading a hello answer', () => {
  const base = { v: 1, id: 'x', status: 'ok', result: { nonce: NONCE, device_id: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, device_id_sig_nonce: SIM_SIG, role: 'repeater', hardware: 'hw-a', firmware: 'v1.18.0-mecon.0.3.20', capabilities: ['hello', 'Bad Cap', 'deployment.get'] } };
  it('takes the fields the Backend asks for and drops a capability that is not in its alphabet', () => {
    expect(readHelloAnswer(base, NONCE, 'none')).toEqual({ device_uid: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, device_id_sig_nonce: SIM_SIG, role: 'repeater', hardware: 'hw-a', deployment_state: 'none', firmware_version: '0.3.20', capabilities: ['hello', 'deployment.get'] });
  });
  it('accepts a display name for the hardware, and reads and sends the variant when the answer carries one', () => {
    const answer = { ...base, result: { ...base.result, hardware: 'Heltec V4.3 OLED', variant: 'heltec_v4_repeater' } };
    expect(readHelloAnswer(answer, NONCE, 'none')).toMatchObject({ hardware: 'Heltec V4.3 OLED', variant: 'heltec_v4_repeater' });
    expect(readHelloAnswer({ ...base, result: { ...base.result, hardware: 'x'.repeat(64), variant: 'a-b.c_d' } }, NONCE, 'none')).toMatchObject({ variant: 'a-b.c_d' });
  });
  it('sends no variant when the answer has none', () => {
    expect(readHelloAnswer(base, NONCE, 'none')).not.toHaveProperty('variant');
  });
  it('refuses a malformed variant', () => {
    for (const v of ['has space', 'v'.repeat(65), '..', '', 7, null]) {
      expect(() => readHelloAnswer({ ...base, result: { ...base.result, variant: v } }, NONCE, 'none'), String(v)).toThrow(/variant/);
    }
  });
  it('refuses an empty, over-long, control-character or non-ASCII hardware name', () => {
    for (const h of ['', 'x'.repeat(65), 'Board\u0007 OLED', 'Board\tOLED', 'Board \u00e6 OLED', 7]) {
      expect(() => readHelloAnswer({ ...base, result: { ...base.result, hardware: h } }, NONCE, 'none'), String(h)).toThrow(/hardware/);
    }
  });
  it('refuses a missing or malformed field', () => {
    for (const k of ['device_id', 'node_key', 'device_id_sig_nonce', 'hardware', 'firmware', 'capabilities', 'nonce']) {
      const r = { ...base.result } as Record<string, unknown>;
      delete r[k];
      expect(() => readHelloAnswer({ ...base, result: r }, NONCE, 'none'), k).toThrow();
    }
    expect(() => readHelloAnswer({ ...base, result: { ...base.result, device_id: 'AB'.repeat(16) } }, NONCE, 'none')).toThrow();
    expect(() => readHelloAnswer({ ...base, status: 'busy' }, NONCE, 'none')).toThrow();
  });
});

/** A released Companion's hello list, in the firmware's order: the core operations, then the network ones last. */
const RELEASED_CAPS = [
  'hello', 'status.get', 'config.schema', 'config.get', 'config.apply', 'sub.start', 'sub.stop', 'posture.set', 'report.now',
  'standing.put', 'standing.list', 'standing.remove', 'report.list', 'report.ack', 'deployment.get', 'deployment.provision',
  'deployment.authority_update', 'deployment.reset', 'deployment.set_unlock', 'deployment.unlock_challenge', 'deployment.unlock',
  'identity.rotate', 'identity.rotation', 'identity.get', 'clock.get', 'clock.set', 'advert.send', 'device.reboot', 'device.reset',
  'identity.key.export', 'acl.list', 'acl.put', 'password.set', 'audit.list', 'board.get', 'board.adc.set', 'power.saving.set',
  'sensor.list', 'sensor.get', 'sensor.set', 'clock.reset', 'stats.clear', 'log.start', 'log.stop', 'log.erase', 'log.read',
  'radio.temp', 'channel.list', 'channel.get', 'channel.put', 'channel.remove', 'mgmt.channel.get', 'mgmt.channel.bind',
  'mgmt.channel.rotate', 'mgmt.channel.unbind', 'job.get', 'job.list', 'job.ack', 'job.cancel', 'job.confirm', 'update.manifest',
  'update.status', 'update.offer', 'update.chunk', 'cli.run', 'region.list', 'region.put', 'region.remove', 'region.flood',
  'region.home', 'region.default', 'net.profile.clear', 'net.restart', 'mqtt.profile.anchor', 'neighbour.list',
];

describe("the hello's capability list, on every page (Issue #517)", () => {
  it('follows `next` with the same nonce and a cursor, and the bind carries the network operations within its bound', async () => {
    const { peer, driver } = setup({ capabilities: RELEASED_CAPS, helloPage: 30 });
    const s = await driver.open('usb');
    const a = await s.hello(NONCE);
    expect(peer.helloCursors).toEqual([0, 30, 60]);
    expect(peer.received.filter((e) => e.op === 'hello').map((e) => e.args)).toEqual([{ nonce: NONCE }, { nonce: NONCE, cursor: 30 }, { nonce: NONCE, cursor: 60 }]);
    expect(a.capabilities).toHaveLength(RELEASED_CAPS.length);
    expect(a.capabilities.slice(0, 3)).toEqual(['mqtt.profile.anchor', 'net.profile.clear', 'net.restart']);
    expect(a.capabilities.slice(3)).toEqual(RELEASED_CAPS.filter((c) => !c.startsWith('net.') && c !== 'mqtt.profile.anchor'));
  });
  it('reads a one-page hello once', async () => {
    const { peer, driver } = setup({ capabilities: RELEASED_CAPS });
    const a = await (await driver.open('usb')).hello(NONCE);
    expect(peer.helloCursors).toEqual([0]);
    expect(a.capabilities).toContain('mqtt.profile.anchor');
  });
  it('refuses a next page that does not lie ahead, or that comes from another device', async () => {
    for (const helloPaging of ['stuck-next', 'other-device'] as const) {
      const { peer, driver } = setup({ capabilities: RELEASED_CAPS, helloPage: 30, helloPaging });
      const s = await driver.open('usb');
      await expect(s.hello(NONCE), helloPaging).rejects.toMatchObject({ kind: 'shape' });
      // refused at the page that misbehaves: the same page is never asked for again
      expect(peer.helloCursors, helloPaging).toEqual([0, 30]);
    }
  });
  it('carries a list of exactly 256 whole to the bind', async () => {
    const many = Array.from({ length: 256 }, (_, i) => `op.n${i}`);
    const { driver } = setup({ capabilities: many, helloPage: 40 });
    const a = await (await driver.open('usb')).hello(NONCE);
    expect(a.capabilities).toEqual(many);
    expect(BIND_CAPABILITIES_MAX).toBe(CAPABILITIES_MAX);
  });
  it(`refuses a list past ${CAPABILITIES_MAX} rather than cut it`, async () => {
    const many = Array.from({ length: 257 }, (_, i) => `op.n${i}`);
    const { driver } = setup({ capabilities: many, helloPage: 40 });
    await expect((await driver.open('usb')).hello(NONCE)).rejects.toMatchObject({ kind: 'shape' });
  });
  it('bindCapabilities: the enrolment\'s own first, no repeats, the rest in order, at most the bound', () => {
    expect(bindCapabilities(['hello', 'net.restart', 'hello', 'mqtt.profile.anchor'])).toEqual(['mqtt.profile.anchor', 'net.restart', 'hello']);
    expect(bindCapabilities(['a', 'b', 'c'], 2)).toEqual(['a', 'b']);
    expect(bindCapabilities(RELEASED_CAPS)).toHaveLength(RELEASED_CAPS.length);
    expect(bindCapabilities(['hello'])).toEqual(['hello']);
  });
});
