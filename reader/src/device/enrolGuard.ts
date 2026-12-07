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
 *  - `deployment.provision` with `args` of exactly `{deployment: <object>}`
 * and never an `auth` member, a version other than 1, or any other member of the envelope.
 */

export type EnrolCarriage = 'console-line' | 'companion-frames';

const ID = /^[0-9A-Za-z._:-]{1,32}$/;
export const ENROL_NONCE = /^[0-9a-f]{32}$/;
const OPS = ['hello', 'deployment.get', 'deployment.provision'] as const;
export type EnrolOp = (typeof OPS)[number];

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

/** Throws unless `text` is one of the three enrolment requests. Returns its operation. Never echoes the text. */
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
