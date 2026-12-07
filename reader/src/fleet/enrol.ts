import { createContext, useContext } from 'react';
import type { DmBindRequest, DmBindResult, DmCapabilities, DmConfirmRequest, DmCreateEnrolmentRequest, DmEnrolmentResult, DmJob } from '../api/deviceManagement';
import { isAccountId } from './changes';

/**
 * Add Device, as pure functions and types: whether enrolment is offered for a fleet, which direct
 * transports this browser has, the request that opens an enrolment, and how the Backend's answers
 * are read. The component is AddDevice.tsx.
 *
 * Truthful rules: a capability is advisory (the Backend authorizes every call), a device is added
 * only when the Backend says the enrolment is completed and its job succeeded, and the enrolment's
 * secrets (its binding nonce, the provisioning, the device's signed answer) live in a SecretBox
 * that is emptied when the flow ends or the page goes away: never in the URL, storage, the log or
 * the page.
 */

export type EnrolTransport = 'usb' | 'ble';
export type EnrolRole = DmCreateEnrolmentRequest['role'];
export type EnrolProvisioning = DmBindResult['provisioning'];
export type EnrolDeviceAnswer = DmBindRequest['device'];
export type EnrolStep = EnrolProvisioning['before'][number];
/** The person's own Wi-Fi for a board that has it: never from the Backend, written before every other step. */
export type EnrolWifiStep = Extract<EnrolStep, { kind: 'wifi_profile' }>;

/** One connection to a device the person holds, opened from a user gesture. */
export interface EnrolDeviceSession {
  /** The device's own answer to `hello` carrying the enrolment's nonce, with its signature. `role` is the
   *  enrolment's: a Companion is asked in frames at once, since its cable ignores a console line. */
  hello(nonce: string, role?: EnrolRole): Promise<EnrolDeviceAnswer>;
  /** Writes the setup steps (the person's Wi-Fi first, then the Backend's `before` in step order), then the
   *  provisioning, and returns what the device answered. The first refusal ends it. */
  provision(provisioning: EnrolProvisioning, wifi?: EnrolWifiStep): Promise<DmConfirmRequest>;
  close(): Promise<void>;
}

/**
 * What the Reader does on the device's side of an enrolment. It is the part of the bind and confirm
 * that is not the Backend's: the signed hello and the provisioning writes over a direct connection.
 * `open` is called inside the press that chose the transport, before anything is awaited, so the
 * browser's chooser has its user gesture.
 */
export interface EnrolDriver {
  /** The transports this driver can carry an enrolment over; absent means every transport. */
  readonly transports?: readonly EnrolTransport[];
  open(transport: EnrolTransport): Promise<EnrolDeviceSession>;
}

/** The connect buttons: a transport the browser has and the driver supports, and never one it lacks. */
export function offeredTransports(options: readonly TransportOption[], driver: EnrolDriver | null): TransportOption[] {
  if (!driver) return [];
  return options.filter((t) => t.available && (driver.transports === undefined || driver.transports.includes(t.id)));
}

/**
 * The default is no driver (the page then offers no connection and says so). The Reader's probe layer
 * stays read-only on every link; the USB driver (device/enrolDriver.ts) carries its own, narrower write
 * permission for the enrolment's own requests only.
 */
export const EnrolDriverContext = createContext<EnrolDriver | null>(null);
export const useEnrolDriver = () => useContext(EnrolDriverContext);

export interface TransportOption {
  id: EnrolTransport;
  label: string;
  available: boolean;
  /** Why it is not offered, or a note on how it may be used. */
  note: string;
}

/** The direct transports of this browser: Web Serial for the cable, Web Bluetooth for Bluetooth. Never one it lacks. */
export function detectTransports(nav: object | undefined = typeof navigator === 'undefined' ? undefined : navigator): TransportOption[] {
  const has = (k: string) => !!nav && k in nav && (nav as Record<string, unknown>)[k] !== undefined;
  return [
    {
      id: 'usb',
      label: 'USB cable',
      available: has('serial'),
      note: has('serial') ? 'A first provisioning goes over the cable only.' : 'This browser has no Web Serial, so a cable cannot be used here.',
    },
    {
      id: 'ble',
      label: 'Bluetooth',
      available: has('bluetooth'),
      note: has('bluetooth')
        ? 'A device with no Deployment record yet is refused over Bluetooth; use the cable for a first provisioning.'
        : 'This browser has no Web Bluetooth, so Bluetooth cannot be used here.',
    },
  ];
}

export type EnrolOffer =
  | { kind: 'loading' }
  | { kind: 'not_served' }
  | { kind: 'unknown'; message: string }
  | { kind: 'not_offered'; reason: string }
  | { kind: 'available' };

const FEATURE_STATE_TEXT = { not_enabled: 'is not enabled by this Backend', unsupported: 'is not supported by this Backend' } as const;

/** Whether the session's capabilities and the Backend's say that this caller may open an enrolment in the fleet. */
export function enrolOffer(i: { sessionFleet: boolean; caps: DmCapabilities | null; fleetId: string }): EnrolOffer {
  if (!i.sessionFleet) return { kind: 'not_offered', reason: 'Your session does not name the Fleet Owner role.' };
  if (!i.caps) return { kind: 'loading' };
  if (!i.caps.caller.owned_fleets.includes(i.fleetId)) return { kind: 'not_offered', reason: 'You do not own this fleet.' };
  const f = i.caps.features.find((x) => x.name === 'enrolment');
  if (!f) return { kind: 'not_offered', reason: 'This Backend does not say that it offers enrolment.' };
  if (f.state !== 'available') return { kind: 'not_offered', reason: `Enrolment ${FEATURE_STATE_TEXT[f.state]}${f.reason ? `: ${f.reason}` : '.'}` };
  return { kind: 'available' };
}

/** The request of one press: a Repeater is assigned to nobody, a Companion to the typed account or, blank, to its opener. */
export function createBody(role: EnrolRole, assignee: string): DmCreateEnrolmentRequest | null {
  if (role === 'repeater') return { role };
  const who = assignee.trim();
  if (who === '') return { role };
  return isAccountId(who) ? { role, assign_to: who } : null;
}

/** What the page keeps of an enrolment to show it: everything but its secrets. */
export interface PublicEnrolment {
  enrolment_id: string;
  fleet_id: string;
  role: EnrolRole;
  enrolee_id: string;
  expires_at: number;
  job_id: string;
  device_id: string | null;
}

export const publicOf = (e: DmEnrolmentResult): PublicEnrolment => ({
  enrolment_id: e.enrolment_id,
  fleet_id: e.fleet_id,
  role: e.role,
  enrolee_id: e.enrolee_id,
  expires_at: e.expires_at,
  job_id: e.job_id,
  device_id: e.device_id,
});

/** The secrets of one enrolment, in memory only, and emptied by `clear`. */
export class SecretBox {
  nonce: string | null = null;
  provisioning: EnrolProvisioning | null = null;
  bindRequest: DmBindRequest | null = null;
  confirmRequest: DmConfirmRequest | null = null;
  session: EnrolDeviceSession | null = null;
  /** Holds some of the secrets. */
  hold(p: Partial<Pick<SecretBox, 'nonce' | 'provisioning' | 'bindRequest' | 'confirmRequest' | 'session'>>): void {
    Object.assign(this, p);
  }
  clear(): void {
    const s = this.session;
    this.nonce = null;
    this.provisioning = null;
    this.bindRequest = null;
    this.confirmRequest = null;
    this.session = null;
    if (s) void s.close().catch(() => {});
  }
  get empty(): boolean {
    return !this.nonce && !this.provisioning && !this.bindRequest && !this.confirmRequest && !this.session;
  }
}

/** Where an enrolment stands, as its job says. */
export type JobVerdict = 'open' | 'bound' | 'completed' | 'expired' | 'cancelled' | 'failed' | 'unknown';

export function jobVerdict(job: DmJob): JobVerdict {
  switch (job.state) {
    case 'accepted':
      return 'open';
    case 'dispatched':
    case 'running':
      return 'bound';
    case 'succeeded':
      return 'completed';
    case 'expired':
      return 'expired';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'refused':
      return 'failed';
    default:
      return 'unknown';
  }
}

export type ConfirmVerdict =
  | { kind: 'added' }
  | { kind: 'failed'; why: string }
  /** The device refused the write; the enrolment stays bound and the Reader may write again. */
  | { kind: 'device_refused'; code: string }
  /** Anything else: not added. */
  | { kind: 'not_added'; why: string };

/** A confirmation answer is "added" only when the enrolment is completed and its job succeeded. */
export function confirmVerdict(r: DmEnrolmentResult): ConfirmVerdict {
  if (r.state === 'completed' && r.job.state === 'succeeded') return { kind: 'added' };
  if (r.state === 'failed') return { kind: 'failed', why: `The enrolment failed (job ${r.job.state}).` };
  if (r.state === 'bound' && r.device_refusal) return { kind: 'device_refused', code: r.device_refusal };
  return { kind: 'not_added', why: `The Backend answered that the enrolment is ${r.state} and its job ${r.job.state}.` };
}

/** Refusals after which the enrolment is over for this person, not one to try again. */
export const ENDING_CODES: ReadonlySet<string> = new Set(['enrolment_state', 'forbidden', 'not_found']);
