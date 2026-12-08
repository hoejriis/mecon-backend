import { BleError, type DisconnectReason, type Unsubscribe } from '../ble/transport';
import { encodeSerialFrame } from '../ble/serialFraming';
import { encodeMeconFrames, encodeMeconLine, MECON_MAX_LINE } from './meconIface';
import type { ByteTransport } from './serialBytes';

/**
 * The write guard of an enrolment session.
 *
 * The probe guard (guard.ts) stays read-only for every caller: it refuses a `hello` that carries
 * arguments and refuses `deployment.provision`. An enrolment widens nothing in it. Instead, an
 * enrolment session holds an `EnrolCapability`, and a write passes `guardEnrolBytes` only when its
 * bytes are exactly one of the units the capability handed out for a request it validated. There
 * is no flag to set: a capability exists only inside the driver's session, it is revoked when the
 * session closes, and a unit permitted by one capability is refused by another.
 *
 * What a capability can permit, and nothing else (the firmware's device interface contract):
 *  - `hello` with `args` of exactly `{nonce}`, the enrolment's 32 lowercase hex characters
 *  - `deployment.get` with no `args` (an open read: the device's own word on its Deployment record)
 *  - `config.schema` with no `args` or `args` of exactly `{cursor}`, a whole number 0 to ENROL_SCHEMA_CURSOR_MAX
 *    (an open read: which settings the build has, so a board without Wi-Fi is not asked for any)
 *  - `config.apply` with `args` of exactly `{set: {...}}`: 1 to 16 keys, each a Wi-Fi or broker profile key
 *    (`wifi.profile.<n>.ssid|pwd|priority`, `mqtt.profile.<n>.type|host|port|tls|transport|path|site|user|pwd|priority`),
 *    each value a string of at most ENROL_VALUE_MAX_CHARS characters, a whole number or a boolean; never `confirm`, `dry`
 *    or any other setting
 *  - `mqtt.profile.anchor` with `args` of `{profile}` and exactly one of `ca`, `fingerprint`, `ca_begin`, `ca_add`
 *    or `ca_end`, in the firmware's form; never `clear`
 *  - `deployment.provision` with `args` of exactly `{deployment: <object>}`
 * and never an `auth` member, a version other than 1, or any other member of the envelope.
 *
 * The firmware takes the profiles and the anchor as ordinary cable requests before the first provisioning
 * (its "Enrolling over the cable, step by step"). The device checks each value again; the guard keeps an
 * enrolment from writing anything but these setup keys.
 */

export type EnrolCarriage = 'console-line' | 'companion-frames';

const ID = /^[0-9A-Za-z._:-]{1,32}$/;
export const ENROL_NONCE = /^[0-9a-f]{32}$/;
const OPS = ['hello', 'deployment.get', 'config.schema', 'config.apply', 'mqtt.profile.anchor', 'deployment.provision'] as const;
export type EnrolOp = (typeof OPS)[number];

/** The highest `config.schema` cursor an enrolment sends (the firmware's cursors are key offsets, under 100 today). */
export const ENROL_SCHEMA_CURSOR_MAX = 10000;
/** The firmware's limit on keys in one `config.apply`. */
export const ENROL_APPLY_MAX_KEYS = 16;
/** A setup key an enrolment may write: a Wi-Fi or broker profile key, profile index 0 to 99. */
export const ENROL_SETUP_KEY =
  /^(?:wifi\.profile\.(?:0|[1-9][0-9]?)\.(?:ssid|pwd|priority)|mqtt\.profile\.(?:0|[1-9][0-9]?)\.(?:type|host|port|tls|transport|path|site|user|pwd|priority))$/;
const HEX64 = /^[0-9a-fA-F]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * The firmware's anchor limits. Two units: a CA sent whole, a piece (`ca_add.data`) and a piece's place
 * (`ca_add.offset`, the number of base64 characters already staged, as the device's `staged` answer counts them)
 * are in base64 characters, at most 1,920 in all; `ca_begin.size` is the certificate's DER size in bytes, at most
 * 1,440 (1,920 base64 characters decode to 1,440 bytes).
 */
export const ENROL_CA_MAX_CHARS = 1920;
export const ENROL_CA_MAX_DER = 1440;
export const ENROL_CA_PIECE_MAX = 1024;
/**
 * The longest text value a setup key may carry. Not a firmware figure (its integration document gives no per-key
 * maximum): a bound above every profile value an enrolment sends (a host name is at most 253, a Wi-Fi secret 128,
 * an SSID 32 bytes), so one value cannot fill a request. The device still checks its own limits.
 */
export const ENROL_VALUE_MAX_CHARS = 256;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const isWhole = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;

function checkApply(args: unknown): void {
  if (!isObj(args) || Object.keys(args).length !== 1 || !('set' in args)) return refuse('config.apply may carry only a set of setup keys');
  const set = args.set;
  if (!isObj(set)) return refuse('config.apply may carry only a set of setup keys');
  const keys = Object.keys(set);
  if (keys.length < 1 || keys.length > ENROL_APPLY_MAX_KEYS) return refuse(`config.apply must set 1 to ${ENROL_APPLY_MAX_KEYS} keys`);
  for (const k of keys) {
    if (!ENROL_SETUP_KEY.test(k)) return refuse('config.apply names a key that is not a Wi-Fi or broker profile key');
    const v = set[k];
    if (!(typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isInteger(v)))) return refuse('a setup value is not a string, a whole number or a boolean');
    if (typeof v === 'string' && v.length > ENROL_VALUE_MAX_CHARS) return refuse(`a setup value is longer than ${ENROL_VALUE_MAX_CHARS} characters`);
  }
}

function checkAnchor(args: unknown): void {
  if (!isObj(args) || !isWhole(args.profile, 0, 99)) return refuse('mqtt.profile.anchor must name a profile');
  const forms = Object.keys(args).filter((k) => k !== 'profile');
  const form = forms[0];
  if (forms.length !== 1 || form === undefined) return refuse('mqtt.profile.anchor must carry exactly one anchor form');
  const v = args[form];
  if (form === 'ca') {
    if (typeof v !== 'string' || v.length < 1 || v.length > ENROL_CA_MAX_CHARS || !BASE64.test(v)) return refuse('the CA is not base64 of at most 1,920 characters');
  } else if (form === 'fingerprint') {
    if (typeof v !== 'string' || !HEX64.test(v)) return refuse('the fingerprint is not 64 hex characters');
  } else if (form === 'ca_begin') {
    if (!isObj(v) || Object.keys(v).length !== 2 || !isWhole(v.size, 1, ENROL_CA_MAX_DER) || typeof v.sha256 !== 'string' || !HEX64.test(v.sha256))
      return refuse('ca_begin must carry exactly a size and a sha256');
  } else if (form === 'ca_add') {
    if (!isObj(v) || Object.keys(v).length !== 2 || !isWhole(v.offset, 0, ENROL_CA_MAX_CHARS) || typeof v.data !== 'string' || v.data.length < 1 || v.data.length > ENROL_CA_PIECE_MAX || !BASE64.test(v.data))
      return refuse('ca_add must carry exactly an offset and a base64 piece');
    // Both in base64 characters: the piece must end within the 1,920 a CA may have.
    if (v.offset + v.data.length > ENROL_CA_MAX_CHARS) return refuse('ca_add runs past 1,920 base64 characters');
  } else if (form === 'ca_end') {
    if (v !== true) return refuse('ca_end must be true');
  } else return refuse('mqtt.profile.anchor carries a form an enrolment does not send');
}

const refuse = (why: string): never => {
  throw new BleError('bad_argument', `enrolment refused a write: ${why}`);
};

/**
 * Whether any object in a JSON text names one member twice. `JSON.parse` keeps the last, and the
 * device's parser may keep the first, so the guard would judge a request the device reads
 * differently. Names are compared decoded (`"a"` and `"\u0061"` are the same member). The text is
 * assumed to parse; this is only called after `JSON.parse` accepted it.
 */
export function hasDuplicateMember(text: string): boolean {
  // One entry per open container: the member names seen so far for an object, null for an array.
  const stack: Array<Set<string> | null> = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (expectKey && top) {
        const name = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.has(name)) return true;
        top.add(name);
      }
      expectKey = false;
      i = j;
    } else if (c === '{') {
      stack.push(new Set());
      expectKey = true;
    } else if (c === '[') {
      stack.push(null);
      expectKey = false;
    } else if (c === '}' || c === ']') {
      stack.pop();
      expectKey = false;
    } else if (c === ',') {
      expectKey = !!stack[stack.length - 1];
    }
  }
  return false;
}

/** Throws unless `text` is one of the enrolment requests. Returns its operation. Never echoes the text. */
export function validateEnrolRequest(text: string): EnrolOp {
  let env: unknown;
  try {
    env = JSON.parse(text);
  } catch {
    return refuse('the request is not JSON');
  }
  if (hasDuplicateMember(text)) return refuse('the request names a member twice');
  if (!env || typeof env !== 'object' || Array.isArray(env)) return refuse('the request is not an object');
  const e = env as Record<string, unknown>;
  const keys = Object.keys(e);
  if (!keys.every((k) => k === 'v' || k === 'id' || k === 'op' || k === 'args')) return refuse('the request has a member that is not v, id, op or args');
  if (e.v !== 1) return refuse('the request does not speak interface version 1');
  if (typeof e.id !== 'string' || !ID.test(e.id)) return refuse('the request id is not valid');
  const op = OPS.find((o) => o === e.op);
  if (!op) return refuse('the operation is not an enrolment operation');
  const args = e.args;
  const argKeys = args && typeof args === 'object' && !Array.isArray(args) ? Object.keys(args) : null;
  if (op === 'deployment.get') {
    if ('args' in e) return refuse('deployment.get takes no arguments');
  } else if (op === 'hello') {
    if (!argKeys || argKeys.length !== 1 || argKeys[0] !== 'nonce' || typeof (args as { nonce?: unknown }).nonce !== 'string' || !ENROL_NONCE.test((args as { nonce: string }).nonce))
      return refuse('hello may carry only the enrolment nonce');
  } else if (op === 'config.schema') {
    if ('args' in e && !(argKeys && argKeys.length === 1 && argKeys[0] === 'cursor' && isWhole((args as { cursor?: unknown }).cursor, 0, ENROL_SCHEMA_CURSOR_MAX)))
      return refuse('config.schema may carry only a cursor');
  } else if (op === 'config.apply') {
    checkApply(args);
  } else if (op === 'mqtt.profile.anchor') {
    checkAnchor(args);
  } else if (op === 'deployment.provision') {
    const dep = argKeys && argKeys.length === 1 && argKeys[0] === 'deployment' ? (args as { deployment?: unknown }).deployment : undefined;
    if (!dep || typeof dep !== 'object' || Array.isArray(dep)) return refuse('deployment.provision must carry exactly one deployment object');
  }
  return op;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Largest single write of one console-line chunk. */
export const ENROL_LINE_CHUNK = 512;

export class EnrolCapability {
  #live = true;
  #units: Array<{ bytes: Uint8Array; label: string }> = [];
  /** The next permitted unit: each is let through once, in the order `permit` returned them. */
  #next = 0;

  get live(): boolean {
    return this.#live;
  }

  /**
   * Validates one request and returns the exact writes that carry it. Only these bytes pass the guard,
   * until `clear` or `revoke`. `lineMax` is the console's limit (the device reports it in `hello`).
   */
  permit(text: string, carriage: EnrolCarriage, o: { xid: number; lineMax?: number }): Uint8Array[] {
    if (!this.#live) return refuse('the enrolment session is closed');
    const op = validateEnrolRequest(text);
    let units: Uint8Array[];
    if (carriage === 'companion-frames') units = encodeMeconFrames(o.xid, text).map((f) => encodeSerialFrame(f));
    else {
      const line = encodeMeconLine(text, o.lineMax ?? MECON_MAX_LINE);
      units = [];
      for (let i = 0; i < line.length; i += ENROL_LINE_CHUNK) units.push(line.slice(i, i + ENROL_LINE_CHUNK));
    }
    this.#units = units.map((bytes) => ({ bytes, label: `enrol:${op}` }));
    this.#next = 0;
    return units.map((u) => u.slice());
  }

  /**
   * Takes the next permitted unit if these bytes are exactly it, and returns its label; null otherwise.
   * A unit is let through once and only in its turn, so a permitted request cannot be sent twice,
   * nor its units reordered or repeated.
   */
  take(bytes: Uint8Array): string | null {
    if (!this.#live) return null;
    const u = this.#units[this.#next];
    if (!u || !same(u.bytes, bytes)) return null;
    this.#next += 1;
    return u.label;
  }

  /** Nothing is permitted until the next `permit`. */
  clear(): void {
    this.#units = [];
    this.#next = 0;
  }

  /** The session is over: nothing is permitted, ever again. */
  revoke(): void {
    this.#live = false;
    this.#units = [];
    this.#next = 0;
  }
}

/**
 * Wraps a byte transport so that a write must be a unit the capability permitted. Everything else,
 * including every read-only probe unit and every other write, is refused before it reaches the port.
 */
export function guardEnrolBytes(inner: ByteTransport, cap: EnrolCapability, log: string[] = []): ByteTransport {
  return {
    get kind() {
      return inner.kind;
    },
    get support() {
      return inner.support;
    },
    get chosen() {
      return inner.chosen;
    },
    isOpen: () => inner.isOpen(),
    requestDevice: () => inner.requestDevice(),
    connect: () => inner.connect(),
    async writeBytes(bytes: Uint8Array): Promise<void> {
      const label = cap.take(bytes);
      if (label === null) return refuse('these bytes are not a request the enrolment permitted');
      log.push(label);
      await inner.writeBytes(bytes);
    },
    disconnect: () => inner.disconnect(),
    onBytes: (cb: (c: Uint8Array) => void): Unsubscribe => inner.onBytes(cb),
    onDisconnect: (cb: (r?: DisconnectReason) => void): Unsubscribe => inner.onDisconnect(cb),
  };
}
