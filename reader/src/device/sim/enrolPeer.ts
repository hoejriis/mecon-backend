import { SERIAL_MARKER_FROM_DEVICE, SERIAL_MARKER_TO_DEVICE, SerialDeframer, encodeSerialFrame } from '../../ble/serialFraming';
import { MECON_LINE_PREFIX, MeconReassembler, encodeMeconFrames, type Envelope } from '../meconIface';
import type { SerialPeer } from './serialPeers';
import companionSchema from '../fixtures/config_schema.recorded.json';
import serverSchema from '../fixtures/config_schema_server.recorded.json';

interface SchemaPage {
  cursor: number;
  result: { profile: string; keys: Array<Record<string, unknown>>; next: number | null };
}
/** The firmware's recorded `config.schema` pages, by build (see ../fixtures/README.md). */
export const SIM_SCHEMAS: Readonly<Record<'plain' | 'wifi-companion' | 'wifi-repeater' | 'plain-room' | 'wifi-room', readonly SchemaPage[]>> = {
  plain: serverSchema.builds.plain_repeater.pages as SchemaPage[],
  'wifi-companion': companionSchema.pages as SchemaPage[],
  'wifi-repeater': serverSchema.builds.wifi_repeater.pages as SchemaPage[],
  'plain-room': serverSchema.builds.plain_room.pages as SchemaPage[],
  'wifi-room': serverSchema.builds.wifi_room.pages as SchemaPage[],
};

/**
 * SIMULATED device for the enrolment driver: synthetic ids and keys, no real board. It speaks the
 * interface as the public contract describes it (a hello that echoes a nonce with a signature, the
 * open `deployment.get`, the firmware's recorded `config.schema` pages, an unsigned first `deployment.provision` whose read-back is signed), over
 * either carriage, and can misbehave. Not hardware verified.
 */
export interface EnrolPeerOptions {
  carriage?: 'console-line' | 'companion-frames';
  role?: string;
  deploymentState?: 'none' | 'provisioned' | 'corrupt';
  hello?: 'ok' | 'silent' | 'wrong-nonce' | 'bad-sig' | 'refuse' | 'incomplete-once';
  provision?: 'ok' | 'silent' | 'unsigned' | 'refuse' | 'not-provisioned' | 'unsigned-everywhere';
  refuseWith?: string;
  /** How the device answers the setup requests (`config.apply`, `mqtt.profile.anchor`). */
  setup?: 'ok' | 'silent' | 'refuse-apply' | 'refuse-anchor' | 'wrong-anchor' | 'wrong-staged' | 'silent-anchor';
  limits?: { rx_bytes?: number; line_bytes?: number };
  /** Which recorded `config.schema` pages the device answers (default `plain`, a build without Wi-Fi), or how it misbehaves. */
  schema?: keyof typeof SIM_SCHEMAS | 'refuse' | 'silent' | 'stuck-next' | 'no-keys' | 'endless';
}

export const SIM_SIG = `${'A'.repeat(86)}==`;
export const SIM_DEVICE_ID = '00112233445566778899aabbccddeeff';
export const SIM_NODE_KEY = 'f940ab9b68ce723548948f70cdc02df97712d7eaed4c2e1cca128c97acd66d17';

export class EnrolPeer implements SerialPeer {
  linked = false;
  readonly received: Envelope[] = [];
  /** Every byte the host wrote, in order. */
  readonly writes: Uint8Array[] = [];
  private outCbs = new Set<(b: Uint8Array) => void>();
  private lossCbs = new Set<(r: string) => void>();
  private line = '';
  private readonly deframer = new SerialDeframer(SERIAL_MARKER_TO_DEVICE);
  private readonly reasm = new MeconReassembler();
  private seq = 0;
  private incompleteSent = false;
  deployed = false;
  /** The settings the device took, by key. */
  readonly settings = new Map<string, unknown>();
  /** The anchor held per profile, and a CA being staged. */
  readonly anchors = new Map<number, 'ca' | 'fingerprint'>();
  private staging: { profile: number; data: string } | null = null;

  constructor(readonly o: EnrolPeerOptions = {}) {}

  linkUp(): void {
    this.linked = true;
  }
  dropLink(reason = 'unplug'): void {
    if (!this.linked) return;
    this.linked = false;
    for (const cb of [...this.lossCbs]) cb(reason);
  }
  onOutput(cb: (b: Uint8Array) => void): () => void {
    this.outCbs.add(cb);
    return () => this.outCbs.delete(cb);
  }
  onLinkLost(cb: (r: string) => void): () => void {
    this.lossCbs.add(cb);
    return () => this.lossCbs.delete(cb);
  }

  receiveBytes(bytes: Uint8Array): void {
    this.writes.push(bytes.slice());
    const carriage = this.o.carriage ?? 'companion-frames';
    if (carriage === 'console-line') {
      for (const b of bytes) {
        const c = String.fromCharCode(b);
        if (c === '\n') continue;
        if (c === '\r') {
          const l = this.line;
          this.line = '';
          if (l.startsWith(`${MECON_LINE_PREFIX}{`)) this.request(l.slice(MECON_LINE_PREFIX.length));
        } else this.line += c;
      }
    } else {
      for (const f of this.deframer.feed(bytes)) {
        const text = this.reasm.push(f);
        if (text !== null) this.request(text);
      }
    }
  }

  private signed(env: Record<string, unknown>): string {
    const text = JSON.stringify({ ...env, usig_boot: 3, usig_seq: ++this.seq });
    return `${text.slice(0, -1)},"usig":"${SIM_SIG}"}`;
  }

  private emit(text: string): void {
    const bytes =
      (this.o.carriage ?? 'companion-frames') === 'console-line'
        ? new TextEncoder().encode(`${MECON_LINE_PREFIX}${text}\r\n`)
        : (() => {
            const frames = encodeMeconFrames(1, text).map((f) => encodeSerialFrame(f, SERIAL_MARKER_FROM_DEVICE));
            const all = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
            let o = 0;
            for (const f of frames) {
              all.set(f, o);
              o += f.length;
            }
            return all;
          })();
    queueMicrotask(() => {
      if (this.linked) for (const cb of [...this.outCbs]) cb(bytes.slice());
    });
  }

  private request(text: string): void {
    let env: Envelope;
    try {
      env = JSON.parse(text) as Envelope;
    } catch {
      return;
    }
    this.received.push(env);
    const id = String(env.id);
    const o = this.o;
    const state = this.deployed ? 'provisioned' : (o.deploymentState ?? 'none');
    const ok = (result: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ v: 1, id, status: 'ok', result, ...extra });
    const deployment = (): Record<string, unknown> => ({ state: 'provisioned', device_id: SIM_DEVICE_ID, node_key: SIM_NODE_KEY, deployment_id: 'dep-sample-1' });
    if (env.op === 'hello') {
      const nonce = (env.args as { nonce?: string } | undefined)?.nonce;
      if (o.hello === 'silent') return;
      if (o.hello === 'incomplete-once' && !this.incompleteSent) {
        this.incompleteSent = true;
        return this.emit(JSON.stringify({ v: 1, id, status: 'invalid', error: 'incomplete' }));
      }
      if (o.hello === 'refuse') return this.emit(JSON.stringify({ v: 1, id, status: 'refused', error: 'not-permitted' }));
      const result: Record<string, unknown> = {
        interface: '1.0',
        device_id: SIM_DEVICE_ID,
        node_key: SIM_NODE_KEY,
        role: o.role ?? 'companion',
        hardware: 'Synthetic_Board',
        firmware: 'v1.18.0-mecon.0.3.20',
        upstream: 'v1.18.0',
        epoch: 3,
        capabilities: ['hello', 'status.get', 'deployment.get', 'deployment.provision'],
        device_id_sig: SIM_SIG,
        nonce: o.hello === 'wrong-nonce' ? 'f'.repeat(32) : nonce,
        device_id_sig_nonce: o.hello === 'bad-sig' ? 'short' : SIM_SIG,
      };
      if (o.limits) result.limits = o.limits;
      return this.emit(JSON.stringify(ok(result)));
    }
    if (env.op === 'deployment.get') {
      const r = state === 'provisioned' ? { ...deployment() } : { state };
      return this.emit(o.provision === 'unsigned-everywhere' ? JSON.stringify(ok(r)) : this.signed(ok(r, { op: 'deployment.get' })));
    }
    if (env.op === 'deployment.provision') {
      if (o.provision === 'silent') return;
      if (o.provision === 'refuse') return this.emit(this.signed({ v: 1, id, status: 'refused', error: o.refuseWith ?? 'unauthenticated' }));
      if (o.provision === 'not-provisioned') return this.emit(JSON.stringify(ok({ state: 'none' })));
      this.deployed = true;
      const body = ok(deployment(), { op: 'deployment.provision' });
      return this.emit(o.provision === 'unsigned' || o.provision === 'unsigned-everywhere' ? JSON.stringify(body) : this.signed(body));
    }
    if (env.op === 'config.schema') return this.schemaRequest(env, id);
    if (env.op === 'config.apply' || env.op === 'mqtt.profile.anchor') return this.setupRequest(env, id);
    return this.emit(JSON.stringify({ v: 1, id, status: 'unknown-op' }));
  }

  private schemaRequest(env: Envelope, id: string): void {
    const o = this.o.schema ?? 'plain';
    if (o === 'silent') return;
    if (o === 'refuse') return this.emit(JSON.stringify({ v: 1, id, status: 'refused', error: 'locked' }));
    const cursor = (env.args as { cursor?: unknown } | undefined)?.cursor ?? 0;
    if (o === 'stuck-next') return this.emit(JSON.stringify({ v: 1, id, status: 'ok', result: { profile: 'config/1.0', keys: [], next: cursor } }));
    if (o === 'endless') return this.emit(JSON.stringify({ v: 1, id, status: 'ok', result: { profile: 'config/1.0', keys: [], next: Number(cursor) + 1 } }));
    if (o === 'no-keys') return this.emit(JSON.stringify({ v: 1, id, status: 'ok', result: { profile: 'config/1.0', next: null } }));
    const page = SIM_SCHEMAS[o].find((p) => p.cursor === cursor);
    if (!page) return this.emit(JSON.stringify({ v: 1, id, status: 'invalid', error: 'cursor' }));
    return this.emit(JSON.stringify({ v: 1, id, status: 'ok', result: page.result }));
  }

  private setupRequest(env: Envelope, id: string): void {
    const o = this.o.setup ?? 'ok';
    const send = (status: string, extra: Record<string, unknown>) => this.emit(JSON.stringify({ v: 1, id, status, ...extra }));
    if (o === 'silent') return;
    const args = (env.args ?? {}) as Record<string, unknown>;
    if (env.op === 'config.apply') {
      if (o === 'refuse-apply') return send('invalid', { error: 'bad-key' });
      for (const [k, v] of Object.entries((args.set ?? {}) as Record<string, unknown>)) this.settings.set(k, v);
      return send('ok', { result: { applied: Object.keys((args.set ?? {}) as object).length } });
    }
    const profile = args.profile as number;
    if (o === 'silent-anchor') return;
    if (o === 'refuse-anchor') return send('invalid', { error: 'bad-ca' });
    if (typeof args.fingerprint === 'string' || typeof args.ca === 'string') {
      const anchor = typeof args.ca === 'string' ? 'ca' : 'fingerprint';
      this.anchors.set(profile, anchor);
      return send('ok', { result: { profile, anchor: o === 'wrong-anchor' ? 'unset' : anchor } });
    }
    if (args.ca_begin) {
      this.staging = { profile, data: '' };
      return send('ok', { result: { profile, staged: 0 } });
    }
    if (args.ca_add) {
      const add = args.ca_add as { offset: number; data: string };
      if (!this.staging || this.staging.profile !== profile) return send('invalid', { error: 'not-staged' });
      if (add.offset !== this.staging.data.length) return send('invalid', { error: 'offset' });
      this.staging.data += add.data;
      return send('ok', { result: { profile, staged: this.staging.data.length + (o === 'wrong-staged' ? 1 : 0) } });
    }
    if (args.ca_end === true) {
      if (!this.staging || this.staging.profile !== profile) return send('invalid', { error: 'not-staged' });
      this.staging = null;
      this.anchors.set(profile, 'ca');
      return send('ok', { result: { profile, anchor: 'ca' } });
    }
    return send('invalid', { error: 'one-of' });
  }
}
