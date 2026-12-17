import { SerialDeframer } from '../ble/serialFraming';
import { BleError } from '../ble/transport';
import type { DmBindRequest, DmConfirmRequest } from '../api/deviceManagement';
import type { EnrolConnectivity, EnrolDeviceSession, EnrolDriver, EnrolProvisioning, EnrolRole, EnrolStep, EnrolTransport, EnrolWifiFields, EnrolWifiStep } from '../fleet/enrol';
import { ENROL_CA_MAX_CHARS, ENROL_CA_MAX_DER, ENROL_HELLO_CURSOR_MAX, ENROL_NONCE, ENROL_SCHEMA_CURSOR_MAX, EnrolCapability, guardEnrolBytes, type EnrolCarriage } from './enrolGuard';
import { MECON_LINE_PREFIX, MeconReassembler, type Envelope } from './meconIface';
import { verifyDeviceIdBinding } from './deviceIdBinding';
import type { ByteTransport } from './serialBytes';
import { WebSerialTransport } from './webSerialTransport';

/*
 * The device's side of an enrolment over a USB cable.
 *
 * SOURCES (hoejriis/mecon-firmware, public docs): docs/INTEGRATION.md "Enrolling over the cable, step
 * by step" (a Companion takes `0x7F` frames at once and ignores a console line; Wi-Fi, then the broker
 * profiles by `config.apply`, then `mqtt.profile.anchor`, then `deployment.provision`, whose
 * `broker_roles` must name profiles that exist by then), docs/contract/OPERATIONS.md (`config.apply`
 * checked all-or-none and applied at once over the cable; `mqtt.profile.anchor` whole or in pieces, and
 * its answers), docs/contract/DEVICE_INTERFACE.md (envelope,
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
 * The Backend's `before` steps arrive typed (device management draft.9) and each becomes the request
 * the firmware documents: `broker_profile` a `config.apply` of `mqtt.profile.<n>.*`, `wifi_profile` (the
 * person's, never the Backend's) one of `wifi.profile.<n>.*`, and `ca_anchor` an `mqtt.profile.anchor`,
 * in pieces (`ca_begin`, `ca_add`, `ca_end`) when the CA is longer than one advised piece. They are all
 * checked before the first is written, and the first refusal ends the provisioning.
 *
 * Whether to ask for the person's Wi-Fi at all comes from the board: `config.schema` (paged, `{cursor}` in,
 * `next` out; DEVICE_INTERFACE.md section 5 and schema/config.schema.result.json) lists no `wifi.*` key on a
 * build without Wi-Fi, and a `config.apply` of one would be refused `invalid`, ending the enrolment. So a Wi-Fi
 * step is offered only for a build that lists a writable `wifi.profile.{n}.ssid` and `.pwd`, within the limits
 * it gives. Tested against the firmware's recorded pages (fixtures/config_schema*.recorded.json).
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
  /** A monotonic clock in milliseconds for the bound window; `performance.now` otherwise. For tests. */
  now?: () => number;
}

/** A failure of the device step whose text names no secret. */
export class EnrolDeviceError extends Error {
  constructor(
    message: string,
    readonly kind: 'no_answer' | 'refused' | 'shape' | 'not_documented' | 'link' | 'closed' | 'size' | 'binding',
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
/** The board's display name: printable ASCII, 1 to 64 characters. Never parsed, never an identifier, not stable per board. */
const HARDWARE_PATTERN = /^[\x20-\x7e]{1,64}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const CODE = /^[a-z][a-z0-9_]{0,47}$/;

/** Device management `before`: at most eight steps. */
const MAX_STEPS = 8;
/** The profile indexes the enrolment guard lets through. */
const PROFILE_MAX = 99;
/** The firmware's advised `ca_add` piece; a CA longer than this goes in pieces. */
export const CA_PIECE_CHARS = 768;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const FINGERPRINT = /^[0-9a-fA-F]{64}$/;
type KeyType = 'text' | 'port' | 'flag' | 'whole';
const BROKER_KEYS: Readonly<Record<string, KeyType>> = {
  type: 'text', host: 'text', port: 'port', tls: 'flag', transport: 'text', path: 'text', site: 'text', user: 'text', pwd: 'text', priority: 'whole',
};

/** Most capabilities read from a device and carried by a bind: every page of its `hello` joined in order (device management draft.18). */
export const CAPABILITIES_MAX = 256;
/**
 * Most capabilities a bind carries: the device's whole list, which a Backend serving draft.18 takes up to CAPABILITIES_MAX.
 * Those the Backend's enrolment answer depends on still go first (`mqtt.profile.anchor` decides whether it sends broker
 * steps), then the rest in the device's order.
 */
export const BIND_CAPABILITIES_MAX = CAPABILITIES_MAX;
/** The capabilities the enrolment itself reads, sent ahead of the rest. */
export const BIND_CAPABILITIES_FIRST: readonly string[] = ['mqtt.profile.anchor', 'net.profile.clear', 'net.restart'];

/** The device's capabilities as a bind carries them: the enrolment's own first, then the rest in order, at most `max`. */
export function bindCapabilities(all: readonly string[], max = BIND_CAPABILITIES_MAX): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of [...BIND_CAPABILITIES_FIRST.filter((f) => all.includes(f)), ...all]) {
    if (out.length >= max) break;
    if (!seen.has(c)) { seen.add(c); out.push(c); }
  }
  return out;
}
/** Most `hello` pages read (a released build lists its capabilities in one or two). */
export const HELLO_PAGES_MAX = 8;
/** Most `config.schema` pages read for the Wi-Fi fields (the recorded builds have at most 7). */
export const SCHEMA_PAGES_MAX = 32;
/** The contract's own bounds on the person's Wi-Fi (device management WifiProfileStep): a schema may only narrow them. */
export const WIFI_SSID_MAX = 32;
export const WIFI_PWD_MAX = 128;
const MODE_KEY = 'connectivity.mode';
const ENABLED_KEY = 'wifi.enabled';
const WIFI_SSID_KEY = 'wifi.profile.{n}.ssid';
const WIFI_PWD_KEY = 'wifi.profile.{n}.pwd';
const WIFI_PRIORITY_KEY = 'wifi.profile.{n}.priority';
const WIFI_KEYS: ReadonlySet<string> = new Set([WIFI_SSID_KEY, WIFI_PWD_KEY, WIFI_PRIORITY_KEY]);

/** One device request a setup step becomes, and what its answer must say. */
export interface SetupRequest {
  op: 'config.apply' | 'mqtt.profile.anchor';
  args: Record<string, unknown>;
  /** Names the step for a message: never a value. */
  label: string;
  /** What an anchor answer must carry: the profile, and the anchor held or the characters staged. */
  expect?: { profile: number; anchor?: 'ca' | 'fingerprint'; staged?: number };
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const isWhole = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;

function notTaken(what: string): never {
  throw new EnrolDeviceError(`The setup steps are not ones the device takes (${what}). Nothing was written.`, 'shape');
}

function keyValueOk(t: KeyType, v: unknown): boolean {
  if (t === 'text') return typeof v === 'string';
  if (t === 'flag') return typeof v === 'boolean';
  if (t === 'port') return isWhole(v, 1, 65535);
  return isWhole(v, 0, Number.MAX_SAFE_INTEGER);
}

function profileOf(step: { profile?: unknown }, label: string): number {
  if (!isWhole(step.profile, 0, PROFILE_MAX)) notTaken(`${label} names a profile outside 0 to ${PROFILE_MAX}`);
  return step.profile as number;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function anchorRequests(step: Record<string, unknown>, profile: number, label: string): SetupRequest[] | Promise<SetupRequest[]> {
  const hasCa = 'ca' in step;
  const hasFp = 'fingerprint' in step;
  if (hasCa === hasFp) notTaken(`${label} must carry exactly one of a CA and a fingerprint`);
  if (hasFp) {
    if (typeof step.fingerprint !== 'string' || !FINGERPRINT.test(step.fingerprint)) notTaken(`${label} has a fingerprint that is not 64 hex characters`);
    return [{ op: 'mqtt.profile.anchor', args: { profile, fingerprint: step.fingerprint }, label, expect: { profile, anchor: 'fingerprint' } }];
  }
  const ca = step.ca;
  if (typeof ca !== 'string' || ca.length < 1 || ca.length > ENROL_CA_MAX_CHARS || !BASE64.test(ca)) notTaken(`${label} has a CA that is not base64 of 1 to ${ENROL_CA_MAX_CHARS} characters`);
  if (ca.length <= CA_PIECE_CHARS) return [{ op: 'mqtt.profile.anchor', args: { profile, ca }, label, expect: { profile, anchor: 'ca' } }];
  let der: Uint8Array<ArrayBuffer>;
  try {
    der = Uint8Array.from(atob(ca), (c) => c.charCodeAt(0));
  } catch {
    return notTaken(`${label} has a CA that is not base64`);
  }
  if (der.length < 1 || der.length > ENROL_CA_MAX_DER) notTaken(`${label} has a CA larger than the device stages`);
  return sha256Hex(der).then((sha256) => {
    const out: SetupRequest[] = [{ op: 'mqtt.profile.anchor', args: { profile, ca_begin: { size: der.length, sha256 } }, label: `${label} (begin)`, expect: { profile, staged: 0 } }];
    const pieces = Math.ceil(ca.length / CA_PIECE_CHARS);
    for (let i = 0, offset = 0; offset < ca.length; i++, offset += CA_PIECE_CHARS) {
      const data = ca.slice(offset, offset + CA_PIECE_CHARS);
      out.push({ op: 'mqtt.profile.anchor', args: { profile, ca_add: { offset, data } }, label: `${label} (piece ${i + 1} of ${pieces})`, expect: { profile, staged: offset + data.length } });
    }
    out.push({ op: 'mqtt.profile.anchor', args: { profile, ca_end: true }, label: `${label} (end)`, expect: { profile, anchor: 'ca' } });
    return out;
  });
}

/**
 * The setup steps as device requests, in the order they are written: the person's Wi-Fi first, then the
 * Backend's `before` by `step`. Everything is checked before anything is written, so a step the device
 * would not take ends the provisioning with nothing on the device. A message names a step, never a value.
 */
export async function planSetup(before: readonly EnrolStep[], wifi?: EnrolWifiStep): Promise<SetupRequest[]> {
  if (!Array.isArray(before) || before.length > MAX_STEPS) notTaken(`more than ${MAX_STEPS} steps`);
  const seen = new Set<number>();
  for (const s of before as readonly unknown[]) {
    if (!isObj(s) || !isWhole(s.step, 1, Number.MAX_SAFE_INTEGER) || seen.has(s.step)) notTaken('the step numbers are not distinct whole numbers from 1');
    seen.add((s as { step: number }).step);
  }
  const out: SetupRequest[] = [];
  if (wifi !== undefined) {
    const w = wifi as unknown as Record<string, unknown>;
    const profile = profileOf(w, 'the Wi-Fi step');
    if (typeof w.ssid !== 'string' || w.ssid.length < 1 || w.ssid.length > 32) notTaken('the Wi-Fi name is not 1 to 32 characters');
    if (typeof w.pwd !== 'string' || w.pwd.length > 128) notTaken('the Wi-Fi password is longer than 128 characters');
    const set: Record<string, unknown> = { [`wifi.profile.${profile}.ssid`]: w.ssid, [`wifi.profile.${profile}.pwd`]: w.pwd };
    if (w.priority !== undefined) {
      if (!isWhole(w.priority, 0, Number.MAX_SAFE_INTEGER)) notTaken('the Wi-Fi priority is not a whole number');
      set[`wifi.profile.${profile}.priority`] = w.priority;
    }
    out.push({ op: 'config.apply', args: { set }, label: `Wi-Fi profile ${profile}` });
  }
  const written = new Set<number>();
  for (const s of [...before].sort((a, b) => a.step - b.step)) {
    const step = s as unknown as Record<string, unknown>;
    const label = `step ${s.step}`;
    if (s.kind === 'wifi_profile') notTaken(`${label} is a Wi-Fi step: Wi-Fi is the person's own, never the Backend's`);
    if (s.kind === 'broker_profile') {
      const profile = profileOf(step, label);
      const keys = step.keys;
      if (!isObj(keys) || Object.keys(keys).length < 1) notTaken(`${label} sets no broker key`);
      const set: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(keys)) {
        const t = BROKER_KEYS[k];
        if (t === undefined || !Object.hasOwn(BROKER_KEYS, k)) notTaken(`${label} names a broker key the firmware does not document`);
        if (!keyValueOk(t, v)) notTaken(`${label} has a broker value of the wrong type`);
        set[`mqtt.profile.${profile}.${k}`] = v;
      }
      written.add(profile);
      out.push({ op: 'config.apply', args: { set }, label: `${label} (broker profile ${profile})` });
    } else if (s.kind === 'ca_anchor') {
      const profile = profileOf(step, label);
      if (!written.has(profile)) notTaken(`${label} anchors a profile no earlier step wrote`);
      out.push(...(await anchorRequests(step, profile, `${label} (the anchor of profile ${profile})`)));
    } else if (s.kind !== 'wifi_profile') notTaken(`${label} is of a kind the Reader does not know`);
  }
  return out;
}

/**
 * The Wi-Fi fields from a build's `config.schema` entries (by key), or null when the build lists no writable
 * Wi-Fi network name and password. A `max_len` may narrow the contract's limits, never widen them.
 */
export function wifiFieldsOf(entries: ReadonlyMap<string, Record<string, unknown>>): EnrolWifiFields | null {
  const ssid = entries.get(WIFI_SSID_KEY);
  const pwd = entries.get(WIFI_PWD_KEY);
  if (!ssid || !pwd || ssid.writable !== true || pwd.writable !== true) return null;
  const limit = (x: unknown, cap: number) => (isWhole(x, 0, Number.MAX_SAFE_INTEGER) ? Math.min(x, cap) : cap);
  const ssidMax = limit(ssid.max_len, WIFI_SSID_MAX);
  if (ssidMax < 1) return null;
  let profileLow = 0;
  if (ssid.index !== undefined) {
    if (!Array.isArray(ssid.index) || !isWhole(ssid.index[0], 0, PROFILE_MAX)) return null;
    profileLow = ssid.index[0] as number;
  }
  const prio = entries.get(WIFI_PRIORITY_KEY);
  const priority = !!prio && prio.writable === true;
  return { ssidMax, pwdMax: limit(pwd.max_len, WIFI_PWD_MAX), profileLow, priority, priorityMax: priority && isWhole(prio.max, 0, 65535) ? prio.max : 255 };
}

/** An anchor answer names the profile and what the device now holds; any other answer is not the one expected. */
function checkSetupAnswer(env: Envelope, r: SetupRequest): void {
  const e = r.expect;
  if (!e) return;
  const res = env.result;
  const ok = isObj(res) && res.profile === e.profile && (e.anchor === undefined || res.anchor === e.anchor) && (e.staged === undefined || res.staged === e.staged);
  if (!ok) throw new EnrolDeviceError(`The device's answer to ${r.label} is not the one expected. The provisioning was not written.`, 'shape');
}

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
  if (typeof o.hardware !== 'string' || !HARDWARE_PATTERN.test(o.hardware)) return shape('hardware');
  // the firmware build name; an older firmware does not send it, and one that sends a malformed one is refused
  if (o.variant !== undefined && (typeof o.variant !== 'string' || !ID_PATTERN.test(o.variant))) return shape('variant');
  const fw = typeof o.firmware === 'string' ? /([0-9]+\.[0-9]+\.[0-9]+)/.exec(o.firmware.replace(/^.*-mecon\./, ''))?.[1] : undefined;
  if (!fw || !VERSION.test(fw)) return shape('firmware version');
  // What the Backend may offer the device is computed from this list, so the enrolment's own go first (bindCapabilities).
  if (!Array.isArray(o.capabilities) || o.capabilities.length > CAPABILITIES_MAX) return shape('capabilities');
  const capabilities = bindCapabilities(o.capabilities.filter((c): c is string => typeof c === 'string' && CAP.test(c)));
  return {
    device_uid: o.device_id,
    node_key: o.node_key,
    device_id_sig_nonce: o.device_id_sig_nonce,
    hardware: o.hardware,
    ...(o.variant === undefined ? {} : { variant: o.variant }),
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
  const c = raw.split(':')[0]!.toLowerCase().replace(/-/g, '_');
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

  async hello(nonce: string, role?: EnrolRole): Promise<DmBindRequest['device']> {
    this.assertOpen();
    if (!ENROL_NONCE.test(nonce)) throw new EnrolDeviceError('The enrolment code is not in the form the device takes.', 'shape');
    // This session serves one enrolment: a hello for another one is refused before anything is written.
    try {
      this.cap.scope(nonce);
    } catch {
      throw new EnrolDeviceError('This connection is for another enrolment. Nothing was written.', 'closed');
    }
    const build = (id: string) => JSON.stringify({ v: 1, id, op: 'hello', args: { nonce } });
    // A Companion's cable reads only frames and ignores a console line, so it is asked in frames at once.
    let carriage: EnrolCarriage = role === 'companion' ? 'companion-frames' : 'console-line';
    let a = await this.ask(build, carriage, carriage === 'console-line' ? this.o.consoleTryMs : this.o.replyMs);
    if (!a && carriage === 'console-line') {
      carriage = 'companion-frames';
      a = await this.ask(build, carriage, this.o.replyMs);
    }
    if (!a) throw new EnrolDeviceError('The device did not answer. Nothing was bound.', 'no_answer');
    this.carriage = carriage;
    const first = await this.helloPages(a.env, nonce, carriage);
    if (a.env.status === 'ok' && a.env.result && typeof a.env.result === 'object') {
      const lim = (a.env.result as { limits?: { rx_bytes?: unknown; line_bytes?: unknown } }).limits;
      if (lim && typeof lim.rx_bytes === 'number') this.limits.rxBytes = lim.rx_bytes;
      if (lim && typeof lim.line_bytes === 'number' && lim.line_bytes >= 1600) this.limits.lineBytes = lim.line_bytes + MECON_LINE_PREFIX.length;
    }
    // The signed hello does not say whether a Deployment record exists; the device's open read does.
    const got = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'deployment.get' }), carriage, this.o.replyMs);
    if (!got) throw new EnrolDeviceError('The device did not say whether it holds a Deployment record. Nothing was bound.', 'no_answer');
    if (got.env.status !== 'ok') throw refusal(got.env, 'to say whether it holds a Deployment record');
    const answer = readHelloAnswer(first, nonce, readState(got.env));
    // The device must prove it holds the node key it presented, for this enrolment's nonce, before it is bound.
    let proven: boolean;
    try {
      proven = await verifyDeviceIdBinding(answer.device_uid, answer.node_key, nonce, answer.device_id_sig_nonce);
    } catch {
      throw new EnrolDeviceError("This browser cannot check the device's signature, so the device is not bound.", 'binding');
    }
    if (!proven) throw new EnrolDeviceError("The device's signature over its id, its key and the enrolment's code does not verify. Nothing was bound.", 'binding');
    this.cap.verified(answer.node_key);
    this.nodeKey = answer.node_key;
    return answer;
  }

  /**
   * The board's Wi-Fi fields, read from its settings schema page by page on the hello's carriage: null for a
   * build that lists no Wi-Fi. A refusal, no answer or a page not in the contract's shape throws, with no value
   * in its text; the caller then asks for no Wi-Fi.
   */
  async wifi(): Promise<EnrolWifiFields | null> {
    this.assertOpen();
    const carriage = this.carriage;
    if (!carriage) throw new EnrolDeviceError('The device has not answered the hello of this enrolment.', 'closed');
    const found = new Map<string, Record<string, unknown>>();
    let cursor = 0;
    for (let page = 0; page < SCHEMA_PAGES_MAX; page++) {
      const at = cursor;
      const a = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'config.schema', args: { cursor: at } }), carriage, this.o.replyMs);
      if (!a) throw new EnrolDeviceError('The device did not list its settings.', 'no_answer');
      if (a.env.status !== 'ok') throw refusal(a.env, 'the request to list its settings');
      const r = a.env.result;
      // A next page must lie ahead of this one, so a device cannot keep the Reader reading the same page.
      if (!isObj(r) || !Array.isArray(r.keys) || !(r.next === null || isWhole(r.next, at + 1, ENROL_SCHEMA_CURSOR_MAX)))
        throw new EnrolDeviceError("The device's list of its settings is not the one expected.", 'shape');
      for (const k of r.keys) if (isObj(k) && typeof k.key === 'string' && WIFI_KEYS.has(k.key)) found.set(k.key, k);
      if (r.next === null || [...WIFI_KEYS].every((k) => found.has(k))) break;
      cursor = r.next;
    }
    return wifiFieldsOf(found);
  }

  /**
   * How the device reaches a network, read with `config.get` on the hello's carriage before the bind: `connectivity.mode`,
   * `wifi.enabled` and the network name of each Wi-Fi profile (only whether any is set is kept). A key the build lacks
   * (`unknown-key`) reads as null (mode, enabled) or unset (a profile). A refusal, no answer or an answer not in the
   * contract's shape throws, with no value in its text.
   */
  async connectivity(): Promise<EnrolConnectivity> {
    this.assertOpen();
    const carriage = this.carriage;
    if (!carriage) throw new EnrolDeviceError('The device has not answered the hello of this enrolment.', 'closed');
    const keys = [MODE_KEY, ENABLED_KEY, ...Array.from({ length: 10 }, (_, i) => `wifi.profile.${i}.ssid`)];
    const a = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'config.get', args: { keys } }), carriage, this.o.replyMs);
    if (!a) throw new EnrolDeviceError('The device did not say how it connects.', 'no_answer');
    if (a.env.status !== 'ok') throw refusal(a.env, 'the request for how it connects');
    const bad = (): never => {
      throw new EnrolDeviceError("The device's answer about how it connects is not the one expected.", 'shape');
    };
    const r = a.env.result;
    if (!isObj(r) || !isObj(r.values) || (r.errors !== undefined && !isObj(r.errors))) return bad();
    const values = r.values;
    const errors = (r.errors ?? {}) as Record<string, unknown>;
    const missing = (k: string): boolean => {
      if (Object.hasOwn(values, k)) return false;
      if (errors[k] === 'unknown-key') return true;
      return bad();
    };
    let mode: EnrolConnectivity['mode'] = null;
    if (!missing(MODE_KEY)) {
      const m = values[MODE_KEY];
      if (m !== 'ble' && m !== 'wifi') return bad();
      mode = m;
    }
    let wifiEnabled: boolean | null = null;
    if (!missing(ENABLED_KEY)) {
      const e = values[ENABLED_KEY];
      if (e === 'on' || e === true) wifiEnabled = true;
      else if (e === 'off' || e === false) wifiEnabled = false;
      else return bad();
    }
    let wifiProfileSet = false;
    for (const k of keys.slice(2)) {
      if (missing(k)) continue;
      const v = values[k];
      if (v === null || v === '') continue;
      if (typeof v !== 'string') return bad();
      wifiProfileSet = true;
    }
    return { mode, wifiEnabled, wifiProfileSet };
  }

  /**
   * Sets the device to Wi-Fi mode before the bind, while it still takes unsigned cable writes: one `config.apply` of
   * `connectivity.mode` `wifi` and `wifi.enabled` boolean `true` (the firmware refuses the string `on`), with the person's Wi-Fi profile keys when a step is given
   * (planned like the setup keys). The device saves and restarts, so no answer may come: an answer or none counts as
   * sent, a refusal throws. Either way the session is closed afterwards.
   */
  async switchToWifi(wifi?: EnrolWifiStep): Promise<void> {
    this.assertOpen();
    const carriage = this.carriage;
    if (!carriage) throw new EnrolDeviceError('The device has not answered the hello of this enrolment.', 'closed');
    const [request] = wifi === undefined ? [] : await planSetup([], wifi);
    const set = { [MODE_KEY]: 'wifi', [ENABLED_KEY]: true, ...((request?.args.set as Record<string, unknown> | undefined) ?? {}) };
    const a = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'config.apply', args: { set } }), carriage, this.o.replyMs);
    // The restart may cut the answer off: no answer is not a failure, a refusal is.
    if (a && a.env.status !== 'ok') throw refusal(a.env, 'the switch to Wi-Fi');
    await this.close();
  }

  /**
   * The hello's capability list on every page (`cursor` in, `next` out), joined in order into the first page's answer.
   * Each next page must lie ahead of the last and come from the same device; a refused or malformed page is a shape error.
   */
  private async helloPages(env: Envelope, nonce: string, carriage: EnrolCarriage): Promise<Envelope> {
    if (env.status !== 'ok' || !isObj(env.result) || !Array.isArray(env.result.capabilities)) return env;
    const head = env.result;
    const caps: unknown[] = [...(head.capabilities as unknown[])];
    const bad = (): never => {
      throw new EnrolDeviceError("The device's list of what it can do is not the one expected.", 'shape');
    };
    let next: unknown = head.next;
    let last = 0;
    for (let page = 1; next !== undefined; page++) {
      if (page >= HELLO_PAGES_MAX || !isWhole(next, last + 1, ENROL_HELLO_CURSOR_MAX)) bad();
      const at = next as number;
      const a = await this.ask((id) => JSON.stringify({ v: 1, id, op: 'hello', args: { nonce, cursor: at } }), carriage, this.o.replyMs);
      if (!a) throw new EnrolDeviceError('The device did not answer. Nothing was bound.', 'no_answer');
      if (a.env.status !== 'ok') throw refusal(a.env, 'hello');
      const r = a.env.result;
      if (!isObj(r) || !Array.isArray(r.capabilities) || r.device_id !== head.device_id || r.node_key !== head.node_key) bad();
      caps.push(...((r as { capabilities: unknown[] }).capabilities));
      if (caps.length > CAPABILITIES_MAX) bad();
      last = at;
      next = (r as { next?: unknown }).next;
    }
    const rest: Record<string, unknown> = { ...head, capabilities: caps };
    delete rest.next;
    return { ...env, result: rest };
  }

  async provision(p: EnrolProvisioning, wifi?: EnrolWifiStep): Promise<DmConfirmRequest> {
    this.assertOpen();
    const carriage = this.carriage;
    if (!carriage || !this.nodeKey) throw new EnrolDeviceError('The device has not answered the hello of this enrolment.', 'closed');
    let dep: unknown;
    try {
      dep = JSON.parse(p.deployment_text);
    } catch {
      throw new EnrolDeviceError('The provisioning text is not JSON. Nothing was written.', 'shape');
    }
    if (!dep || typeof dep !== 'object' || Array.isArray(dep) || (dep as { node_public_key?: unknown }).node_public_key !== this.nodeKey)
      throw new EnrolDeviceError('The provisioning is not for the device on this cable. Nothing was written.', 'shape');
    // The Backend's bind answer is in hand: the writes open for this device, for the bound window only.
    try {
      this.cap.bind(this.nodeKey);
    } catch {
      throw new EnrolDeviceError("This connection may not write to the device any more: the enrolment's time to write has passed, or the device is already provisioned. Nothing was written.", 'closed');
    }
    // Every step is checked before the first is written; then each goes in order and the first refusal ends it.
    const setup = await planSetup(p.before, wifi);
    this.assertOpen();
    for (const r of setup) {
      const a = await this.ask((id) => JSON.stringify({ v: 1, id, op: r.op, args: r.args }), carriage, this.o.replyMs);
      if (!a) throw new EnrolDeviceError(`The device did not answer ${r.label}. The provisioning was not written.`, 'no_answer');
      if (a.env.status !== 'ok') return { outcome: 'refused', code: codeOf(a.env) };
      checkSetupAnswer(a.env, r);
    }
    // The deployment text goes in as the Backend wrote it, byte for byte: a repeated write must be identical.
    const build = (id: string) => JSON.stringify({ v: 1, id, op: 'deployment.provision', args: { deployment: '@@dep@@' } }).replace('"@@dep@@"', () => p.deployment_text);
    const a = await this.ask(build, carriage, this.o.replyMs);
    if (!a) throw new EnrolDeviceError('The device did not answer the provisioning. It is not shown as added.', 'no_answer');
    if (a.env.status !== 'ok') return { outcome: 'refused', code: codeOf(a.env) };
    const state = readState(a.env);
    if (state !== 'provisioned') return { outcome: 'not_provisioned', deployment_state: state };
    // Provisioned: nothing more is written over this connection.
    this.cap.finish();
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
      const cap = new EnrolCapability(o.now);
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
