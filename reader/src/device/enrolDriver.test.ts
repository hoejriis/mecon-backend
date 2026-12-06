import { describe, expect, it, vi } from 'vitest';
import { createUsbEnrolDriver, EnrolDeviceError, NOT_DOCUMENTED, readHelloAnswer } from './enrolDriver';
import { serialRig } from './rig.test-util';
import { EnrolPeer, SIM_DEVICE_ID, SIM_NODE_KEY, SIM_SIG, type EnrolPeerOptions } from './sim/enrolPeer';
import enrolmentBound from '../../../contracts/device-management/v1/fixtures/enrolment-bound.json';
import type { EnrolProvisioning } from '../fleet/enrol';
import type { ByteTransport } from './serialBytes';

const NONCE = 'a7c603e7cb78fcd546c63a0e7318f319';
const FAST = { consoleTryMs: 60, replyMs: 120, retryQuietMs: 5 };

function setup(o: EnrolPeerOptions = {}, prov?: Partial<EnrolProvisioning>) {
  const peer = new EnrolPeer(o);
  const r = serialRig(peer);
  const driver = createUsbEnrolDriver({ makeTransport: () => r.bytes, ...FAST });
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
      expect(a).toMatchObject({ device_uid: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, device_id_sig_nonce: SIM_SIG, role: 'companion', deployment_state: 'none', hardware: 'Synthetic_Board', firmware_version: '0.3.20' });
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

  it('writes none of the Backend steps before the provisioning, and says so: it is not documented', async () => {
    const { peer, driver, provisioning } = setup();
    const s = await driver.open('usb');
    await s.hello(NONCE);
    const before = peer.writes.length;
    await expect(s.provision({ ...provisioning, before: enrolmentBound.provisioning.before as EnrolProvisioning['before'] })).rejects.toMatchObject({ kind: 'not_documented' });
    await expect(s.provision({ ...provisioning, before: enrolmentBound.provisioning.before as EnrolProvisioning['before'] })).rejects.toThrow(new RegExp(NOT_DOCUMENTED));
    expect(peer.writes.length).toBe(before);
    await s.close();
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

describe('reading a hello answer', () => {
  const base = { v: 1, id: 'x', status: 'ok', result: { nonce: NONCE, device_id: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, device_id_sig_nonce: SIM_SIG, role: 'repeater', hardware: 'hw-a', firmware: 'v1.18.0-mecon.0.3.20', capabilities: ['hello', 'Bad Cap', 'deployment.get'] } };
  it('takes the fields the Backend asks for and drops a capability that is not in its alphabet', () => {
    expect(readHelloAnswer(base, NONCE, 'none')).toEqual({ device_uid: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, device_id_sig_nonce: SIM_SIG, role: 'repeater', hardware: 'hw-a', deployment_state: 'none', firmware_version: '0.3.20', capabilities: ['hello', 'deployment.get'] });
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
