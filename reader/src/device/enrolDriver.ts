import { SerialDeframer } from '../ble/serialFraming';
import { BleError } from '../ble/transport';
import type { DmBindRequest, DmConfirmRequest } from '../api/deviceManagement';
import type { EnrolDeviceSession, EnrolDriver, EnrolProvisioning, EnrolTransport } from '../fleet/enrol';
import { ENROL_NONCE, EnrolCapability, guardEnrolBytes, type EnrolCarriage } from './enrolGuard';
import { MECON_LINE_PREFIX, MeconReassembler, type Envelope } from './meconIface';
import type { ByteTransport } from './serialBytes';
import { WebSerialTransport } from './webSerialTransport';

/*
 * The device's side of an enrolment over a USB cable.
 *
 * SOURCES (hoejriis/mecon-firmware, public docs): docs/contract/DEVICE_INTERFACE.md (envelope,
 * `hello`, `deployment.provision` unsigned from the USB cable only for a first provisioning and
 * never over BLE, `0x7F` framing, the console line `mecon> <envelope>`, one request at a time with a
 * reply or about 8 s, the resend after `invalid`/`incomplete`), docs/contract/AUTHORITY.md
 * (3.4 signed results, 3.5 `hello` with `args.nonce` answering `nonce` and `device_id_sig_nonce`,
 * 6.1 `deployment.provision` and its read-back), docs/contract/schema/hello.result.json and
 * deployment.provision.result.json. The Backend's side is contracts/device-management/v1.
 *
 * Why USB only: a device with no Deployment record takes its first provisioning over the cable
 * only (AUTHORITY.md 6.1), and an enrolment is that first provisioning, so this driver offers no
 * Bluetooth.
 *
 * NOT DOCUMENTED, so refused rather than guessed (each is listed in the pull request):
 *  - what the Backend's `before` steps (a broker profile, a CA anchor) are as device requests;
 *  - the name of the `deployment.provision` argument that carries the deployment object
 *    (`args.deployment` is read from "arguments, as one `deployment` object");
 *  - whether a signed read-back is the whole result envelope or its `result` member (the whole
 *    envelope, exactly as received, is what is handed to the Backend);
 *  - that the Companion's serial accepts `0x7F` frames before `app start`, and what a Companion does
 *    with a console line.
 * UNVERIFIED on hardware: nothing here has talked to a board.
 */

export const NOT_DOCUMENTED = 'not documented';

export interface UsbEnrolOptions {
  nav?: unknown;
  /** A transport for tests; the browser's Web Serial one otherwise. */
  makeTransport?: () => ByteTransport;
  /** How long the console line gets to answer before the Companion framing is tried. */
  consoleTryMs?: number;
  /** How long a request may wait for its answer (the contract says about 8 s). */
  replyMs?: number;
  /** Quiet before a request is sent again after `invalid`/`incomplete` (about 800 ms). */
  retryQuietMs?: number;
}

/** A failure of the device step whose text names no secret. */
export class EnrolDeviceError extends Error {
  constructor(
    message: string,
    readonly kind: 'no_answer' | 'refused' | 'shape' | 'not_documented' | 'link' | 'closed' | 'size',
  ) {
    super(message);
    this.name = 'EnrolDeviceError';
  }
}

const B64_SIG = /^[A-Za-z0-9+/]{86}==$/;
const USIG_TAIL = /,"usig":"[A-Za-z0-9+/]{86}=="\}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CAP = /^[a-z0-9_.]{1,48}$/;
const ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const CODE = /^[a-z][a-z0-9_]{0,47}$/;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Answer {
  env: Envelope;
  raw: string;
}

/** Accumulates device output into `mecon> {...}` lines. Bounded. */
class Lines {
  private buf = '';
  private readonly dec = new TextDecoder();
  feed(chunk: Uint8Array): string[] {
    this.buf += this.dec.decode(chunk, { stream: true });
    const out: string[] = [];
    let i: number;
    while ((i = this.buf.search(/[\r\n]/)) >= 0) {
      out.push(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
    if (this.buf.length > 8192) this.buf = '';
    return out;
  }
}

/** Reads a hello answer into what the bind carries. Throws EnrolDeviceError('shape'|'refused') with no secret in its text. */
export function readHelloAnswer(env: Envelope, nonce: string, deploymentState: 'none' | 'corrupt' | 'provisioned'): DmBindRequest['device'] {
  const shape = (what: string): never => {
    throw new EnrolDeviceError(`The device's answer is not the one expected (${what}).`, 'shape');
  };
  if (env.status !== 'ok') throw refusal(env, 'hello');
  const r = env.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return shape('no result');
  const o = r as Record<string, unknown>;
  if (o.nonce !== nonce) return shape('it did not return the enrolment code');
  if (typeof o.device_id !== 'string' || !HEX32.test(o.device_id)) return shape('device id');
  if (typeof o.node_key !== 'string' || !HEX64.test(o.node_key)) return shape('node key');
  if (typeof o.device_id_sig_nonce !== 'string' || !B64_SIG.test(o.device_id_sig_nonce)) return shape('signature');
  if (o.role !== 'companion' && o.role !== 'repeater') return shape('role is not one that can be enrolled');
  if (typeof o.hardware !== 'string' || !ID_PATTERN.test(o.hardware)) return shape('hardware');
  const fw = typeof o.firmware === 'string' ? /([0-9]+\.[0-9]+\.[0-9]+)/.exec(o.firmware.replace(/^.*-mecon\./, ''))?.[1] : undefined;
  if (!fw || !VERSION.test(fw)) return shape('firmware version');
  if (!Array.isArray(o.capabilities)) return shape('capabilities');
  const capabilities = o.capabilities.filter((c): c is string => typeof c === 'string' && CAP.test(c)).slice(0, 32);
  return {
    device_uid: o.device_id,
    node_key: o.node_key,
    device_id_sig_nonce: o.device_id_sig_nonce,
    hardware: o.hardware,
    role: o.role,
    deployment_state: deploymentState,
    firmware_version: fw,
    capabilities,
  };
}

function refusal(env: Envelope, what: string): EnrolDeviceError {
  const code = codeOf(env);
  return new EnrolDeviceError(`The device did not accept ${what}${code ? ` (${code})` : ''}.`, 'refused');
}

/** The device's refusal word in the Backend's code alphabet (`not-permitted` reads `not_permitted`). */
function codeOf(env: Envelope): string {
  const raw = typeof env.error === 'string' && env.error ? env.error : typeof env.status === 'string' ? env.status : '';
  const c = raw.toLowerCase().replace(/-/g, '_');
  return CODE.test(c) ? c : 'unknown';
}

function readState(env: Envelope): 'none' | 'corrupt' | 'provisioned' {
  const s = env.status === 'ok' && env.result && typeof env.result === 'object' ? (env.result as { state?: unknown }).state : undefined;
  if (s === 'none' || s === 'corrupt' || s === 'provisioned') return s;
  throw new EnrolDeviceError("The device's answer about its Deployment record is not the one expected.", 'shape');
}

class UsbEnrolSession implements EnrolDeviceSession {
  private carriage: EnrolCarriage | null = null;
  private nodeKey: string | null = null;
  private limits: { rxBytes: number | null; lineBytes: number } = { rxBytes: null, lineBytes: 1600 };
  private closed = false;
  private seq = 0;
  private xid = 0;
  private answers: Answer[] = [];
  private wake: Array<() => void> = [];
  private readonly lines = new Lines();
  private readonly deframer = new SerialDeframer();
  private readonly reasm = new MeconReassembler();
  private readonly offs: Array<() => void> = [];
  private lost = false;

  constructor(
    private readonly raw: ByteTransport,
    private readonly bytes: ByteTransport,
    private readonly cap: EnrolCapability,
    private readonly o: Required<Pick<UsbEnrolOptions, 'consoleTryMs' | 'replyMs' | 'retryQuietMs'>>,
  ) {
    this.offs.push(
      bytes.onBytes((c) => {
        for (const line of this.lines.feed(c)) {
          const t = line.trim();
          if (!t.startsWith(`${MECON_LINE_PREFIX}{`)) continue;
          this.take(t.slice(MECON_LINE_PREFIX.length));
        }
        for (const f of this.deframer.feed(c)) {
          const text = this.reasm.push(f);
          if (text !== null) this.take(text);
        }
      }),
      bytes.onDisconnect(() => {
        this.lost = true;
        this.poke();
      }),
    );
  }

  private take(text: string): void {
    try {
      const env = JSON.parse(text) as Envelope;
      if (env && typeof env === 'object' && !Array.isArray(env) && typeof env.status === 'string') {
        this.answers.push({ env, raw: text });
        if (this.answers.length > 16) this.answers.shift();
        this.poke();
      }
    } catch {
      /* not JSON: skipped, as the contract says of anything that is not a result line */
    }
  }

  private poke(): void {
    for (const w of this.wake.splice(0)) w();
  }

  private newId(): string {
    return `en${(++this.seq).toString(36)}`;
  }

  private assertOpen(): void {
    if (this.closed) throw new EnrolDeviceError('The connection to the device is closed.', 'closed');
    if (this.lost) throw new EnrolDeviceError('The connection to the device was lost.', 'link');
  }

  /** One request, one answer with its id, within `waitMs`; the writes are the permitted units and no others. */
  private async once(text: string, id: string, carriage: EnrolCarriage, waitMs: number): Promise<Answer | null> {
    this.assertOpen();
    const units = this.cap.permit(text, carriage, { xid: ++this.xid & 0xff, lineMax: this.limits.lineBytes });
    if (carriage === 'companion-frames' && this.limits.rxBytes !== null && units.reduce((n, u) => n + u.length, 0) > this.limits.rxBytes)
      throw new EnrolDeviceError('The request is longer than the device says it can take over the cable.', 'size');
    this.answers = this.answers.filter((a) => a.env.id !== id);
    try {
      for (const u of units) await this.bytes.writeBytes(u);
    } catch (e) {
      if (e instanceof BleError && e.code === 'bad_argument') throw e;
      throw new EnrolDeviceError('The request could not be written to the device.', 'link');
    } finally {
      this.cap.clear();
    }
    const deadline = Date.now() + waitMs;
    for (;;) {
      const hit = this.answers.find((a) => a.env.id === id);
      if (hit) return hit;
      if (this.lost || this.closed || Date.now() >= deadline) return null;
      await new Promise<void>((res) => {
        const t = setTimeout(res, Math.max(1, Math.min(50, deadline - Date.now())));
        this.wake.push(() => {
          clearTimeout(t);
          res();
        });
      });
    }
  }

  /** `once`, sent again after the quiet the contract asks for when the device answers `invalid`/`incomplete` (nothing ran). */
  private async ask(build: (id: string) => string, carriage: EnrolCarriage, waitMs: number): Promise<Answer | null> {
    for (let attempt = 0; ; attempt++) {
      const id = this.newId();
      const a = await this.once(build(id), id, carriage, waitMs);
      if (!a) return null;
      if (a.env.status === 'invalid' && a.env.error === 'incomplete' && attempt < 2) {
        await sleep(this.o.retryQuietMs);
        continue;
      }
      return a;
    }
  }

  async hello(nonce: string): Promise<DmBindRequest['device']> {
    this.assertOpen();
    if (!ENROL_NONCE.test(nonce)) throw new EnrolDeviceError('The enrolment code is not in the form the device takes.', 'shape');
    const build = (id: string) => JSON.stringify({ v: 1, id, op: 'hello', args: { nonce } });
    let carriage: EnrolCarriage = 'console-line';
    let a = await this.ask(build, carriage, this.o.consoleTryMs);
    if (!a) {
      carriage = 'companion-frames';
      a = await this.ask(build, carriage, this.o.replyMs);
    }
    if (!a) throw new EnrolDeviceError('The device did not answer. Nothing was bound.', 'no_answer');
    this.carriage = carriage;
    if (a.env.status === 'ok' && a.env.result && typeof a.env.result === 'object') {
      const lim = (a.env.result as { limits?: { rx_bytes?: unknown; line_bytes?: unknown } }).limits;
      if (lim && typeof lim.rx_bytes === 'number') this.limits.rxBytes = lim.rx_bytes;
      if (lim && typeof lim.line_bytes === 'number' && lim.line_bytes >= 1600) this.limits.lineBytes = lim.line_bytes + MECON_LINE_PREFIX.length;
    }
    // The signed hello does not say whether a Deployment record exists; the device's open read does.
    const got = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'deployment.get' }), carriage, this.o.replyMs);
    if (!got) throw new EnrolDeviceError('The device did not say whether it holds a Deployment record. Nothing was bound.', 'no_answer');
    if (got.env.status !== 'ok') throw refusal(got.env, 'to say whether it holds a Deployment record');
    const answer = readHelloAnswer(a.env, nonce, readState(got.env));
    this.nodeKey = answer.node_key;
    return answer;
  }

  async provision(p: EnrolProvisioning): Promise<DmConfirmRequest> {
    this.assertOpen();
    const carriage = this.carriage;
    if (!carriage || !this.nodeKey) throw new EnrolDeviceError('The device has not answered the hello of this enrolment.', 'closed');
    if (p.before.length > 0)
      throw new EnrolDeviceError(
        `The Backend asks for ${p.before.length} write(s) before the provisioning (broker profile, CA anchor). How the Reader writes them to the device is ${NOT_DOCUMENTED}, so nothing was written.`,
        'not_documented',
      );
    let dep: unknown;
    try {
      dep = JSON.parse(p.deployment_text);
    } catch {
      throw new EnrolDeviceError('The provisioning text is not JSON. Nothing was written.', 'shape');
    }
    if (!dep || typeof dep !== 'object' || Array.isArray(dep) || (dep as { node_public_key?: unknown }).node_public_key !== this.nodeKey)
      throw new EnrolDeviceError('The provisioning is not for the device on this cable. Nothing was written.', 'shape');
    // The deployment text goes in as the Backend wrote it, byte for byte: a repeated write must be identical.
    const build = (id: string) => JSON.stringify({ v: 1, id, op: 'deployment.provision', args: { deployment: '@@dep@@' } }).replace('"@@dep@@"', () => p.deployment_text);
    const a = await this.ask(build, carriage, this.o.replyMs);
    if (!a) throw new EnrolDeviceError('The device did not answer the provisioning. It is not shown as added.', 'no_answer');
    if (a.env.status !== 'ok') return { outcome: 'refused', code: codeOf(a.env) };
    const state = readState(a.env);
    if (state !== 'provisioned') return { outcome: 'not_provisioned', deployment_state: state };
    if (USIG_TAIL.test(a.raw)) return this.readBack(a.raw);
    // An unsigned read-back (a duplicate): the signed answer to deployment.get is what the Backend verifies.
    const got = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'deployment.get' }), carriage, this.o.replyMs);
    if (!got) throw new EnrolDeviceError('The device did not answer the read of its Deployment record. It is not shown as added.', 'no_answer');
    if (got.env.status !== 'ok' || !USIG_TAIL.test(got.raw)) throw new EnrolDeviceError('The device gave no signed answer about its Deployment record.', 'shape');
    return this.readBack(got.raw);
  }

  private readBack(raw: string): DmConfirmRequest {
    if (raw.length < 2 || raw.length > 4096) throw new EnrolDeviceError("The device's signed answer is longer than the Backend takes.", 'size');
    return { outcome: 'provisioned', read_back: raw };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cap.revoke();
    this.answers = [];
    this.poke();
    for (const off of this.offs.splice(0)) off();
    this.nodeKey = null;
    try {
      await this.raw.disconnect();
    } catch {
      /* already gone */
    }
  }
}

/** The USB cable driver. It offers USB only: a first provisioning goes over the cable only. */
export function createUsbEnrolDriver(o: UsbEnrolOptions = {}): EnrolDriver {
  const opts = { consoleTryMs: o.consoleTryMs ?? 3000, replyMs: o.replyMs ?? 8000, retryQuietMs: o.retryQuietMs ?? 800 };
  return {
    transports: ['usb'],
    async open(transport: EnrolTransport): Promise<EnrolDeviceSession> {
      if (transport !== 'usb') throw new EnrolDeviceError('Only the USB cable can carry a first provisioning.', 'not_documented');
      const raw = o.makeTransport ? o.makeTransport() : new WebSerialTransport(o.nav);
      const cap = new EnrolCapability();
      const bytes = guardEnrolBytes(raw, cap);
      // The chooser needs the user's gesture: nothing is awaited before it.
      const picking = bytes.requestDevice();
      try {
        await picking;
        await bytes.connect();
        return new UsbEnrolSession(raw, bytes, cap, opts);
      } catch (e) {
        cap.revoke();
        await raw.disconnect().catch(() => {});
        throw e;
      }
    },
  };
}
