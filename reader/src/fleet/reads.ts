import { ApiError } from '../api/client';
import {
  DmNotServedError,
  type DmAuditEntry,
  type DmCapabilities,
  type DmDeviceCapabilities,
  type DmJob,
  type DmReadOperation,
} from '../api/deviceManagement';
import { can } from '../devices/ManagedDevices';
import { formatBackendTime } from './inventory';

/**
 * The device page's reads, as pure functions: what each read offers this caller for this device,
 * what a job's state says, which job may still be cancelled, and what of a result may be shown.
 * The components live in DeviceReads.tsx.
 *
 * Truthful UI: a job's state is shown as it is (dispatched is not success, silence is unknown,
 * expired and failed are said plainly); a result shows only the fields the contract types (its
 * kind, and the lines of a log), never an untyped member and never a raw blob.
 */

/** Follow a job this often, and give up after this long; the person can look again. */
export const JOB_POLL_MS = 3000;
export const JOB_POLL_LIMIT_MS = 120_000;
/**
 * Jobs that run for minutes on the device: a firmware update over the air takes about 17 minutes on a Companion.
 * They are followed until the job's own `expires_at`, at least JOB_LONG_POLL_MIN_MS and at most JOB_LONG_POLL_MAX_MS,
 * every JOB_POLL_MS for the first JOB_POLL_FAST_FOR_MS and every JOB_POLL_SLOW_MS after, so a long follow stays light.
 */
export const LONG_JOB_OPERATIONS: ReadonlySet<string> = new Set(['firmware.update']);
export const JOB_LONG_POLL_MIN_MS = 30 * 60_000;
export const JOB_LONG_POLL_MAX_MS = 60 * 60_000;
export const JOB_POLL_FAST_FOR_MS = 60_000;
export const JOB_POLL_SLOW_MS = 15_000;

/** How long a job is followed before its silence is shown as "not known". */
export function jobPollLimitMs(job: { operation: string; expires_at: number }, nowMs: number): number {
  if (!LONG_JOB_OPERATIONS.has(job.operation)) return JOB_POLL_LIMIT_MS;
  const toExpiry = job.expires_at * 1000 - nowMs;
  return Math.min(JOB_LONG_POLL_MAX_MS, Math.max(JOB_LONG_POLL_MIN_MS, Number.isFinite(toExpiry) ? toExpiry : 0));
}

/** The wait before the next read of a job followed for `elapsedMs`. */
export function jobPollDelayMs(job: { operation: string }, elapsedMs: number): number {
  return LONG_JOB_OPERATIONS.has(job.operation) && elapsedMs >= JOB_POLL_FAST_FOR_MS ? JOB_POLL_SLOW_MS : JOB_POLL_MS;
}

/** The job lifecycle's terminal states: a terminal state never changes. */
export const TERMINAL_STATES: ReadonlySet<DmJob['state']> = new Set(['succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown']);
export const isTerminal = (job: DmJob) => TERMINAL_STATES.has(job.state);

export type ReadKind = 'health' | 'diagnostics' | 'logs';

export interface ReadSpec {
  kind: ReadKind;
  operation: DmReadOperation;
  feature: DmCapabilities['features'][number]['name'];
  /** As the section heading says it. */
  title: string;
  /** "a health read". */
  noun: string;
  button: string;
}

export const READS: Record<ReadKind, ReadSpec> = {
  health: { kind: 'health', operation: 'health.read', feature: 'health_read', title: 'Health', noun: 'health read', button: 'Read health' },
  diagnostics: {
    kind: 'diagnostics',
    operation: 'diagnostics.read',
    feature: 'diagnostics_read',
    title: 'Diagnostics',
    noun: 'diagnostics read',
    button: 'Read diagnostics',
  },
  logs: { kind: 'logs', operation: 'logs.read', feature: 'log_read', title: 'Log', noun: 'log read', button: 'Read the log' },
};

/** What the page knows of the caller's rights over this device: from the capabilities, read once. */
export type DeviceOffers =
  | { status: 'loading' }
  | { status: 'ready'; device: DmDeviceCapabilities | null; features: DmCapabilities['features']; callerId: string }
  | { status: 'not_served' }
  | { status: 'refused'; reason: 'forbidden' | 'not_found'; message: string; requestId: string | null }
  | { status: 'error'; message: string; requestId: string | null };

/** Whether an operation is offered: only `available` shows a control (dm-capabilities). */
export type Offer =
  | { kind: 'available' }
  | { kind: 'loading' }
  | { kind: 'unsupported'; reason: string | null }
  | { kind: 'not_offered' }
  /** This Backend does not offer it at all (a feature not enabled, or the API not served). */
  | { kind: 'not_served'; reason: string | null }
  /** The capabilities could not be read: nothing is offered, and the page says why. */
  | { kind: 'unknown'; message: string };

/** What the caller is offered of `operation` (and of its feature, when there is one). */
export function offerOf(offers: DeviceOffers, operation: string, feature?: string): Offer {
  switch (offers.status) {
    case 'loading':
      return { kind: 'loading' };
    case 'not_served':
      return { kind: 'not_served', reason: null };
    case 'refused':
    case 'error':
      return { kind: 'unknown', message: offers.message };
    default:
      break;
  }
  const f = feature === undefined ? undefined : offers.features.find((x) => x.name === feature);
  if (f && f.state !== 'available') return { kind: 'not_served', reason: f.reason ?? null };
  if (!offers.device) return { kind: 'not_offered' };
  const a = can(offers.device, operation);
  if (a === 'available') return { kind: 'available' };
  if (a === 'unsupported') return { kind: 'unsupported', reason: offers.device.operations.find((o) => o.operation === operation)?.reason ?? null };
  return { kind: 'not_offered' };
}

/** A refusal of a read (403 or 404 with the contract's body), else null. */
export function refusalOf(
  e: unknown,
): { title: string; reason: 'forbidden' | 'not_found'; message: string; requestId: string | null } | null {
  if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
    const forbidden = e.status === 403;
    return { title: forbidden ? 'Refused' : 'Not found', reason: forbidden ? 'forbidden' : 'not_found', message: e.message || e.code, requestId: e.requestId };
  }
  return null;
}

export const isNotServed = (e: unknown) => e instanceof DmNotServedError;

/** The contract's 501 `unsupported`: the device does not advertise what the read needs; no job was made. */
export const isUnsupported = (e: unknown) => e instanceof ApiError && e.status === 501;

/** A time of the contract, as shown. */
export const at = (seconds: number) => formatBackendTime(seconds);

/**
 * What a job's state says, as it is. Dispatched is sent and not answered; a terminal state is said
 * plainly, with its reason; only `succeeded` is a success.
 */
export function stateText(job: DmJob): string {
  const reason = job.outcome?.reason ? ` (${job.outcome.reason})` : '';
  const when = job.outcome ? ` at ${at(job.outcome.at)}` : '';
  switch (job.state) {
    case 'accepted':
      return 'Accepted by the Backend, not yet sent to the device.';
    case 'dispatched':
      return 'Sent to the device, no answer yet. Sent is not done.';
    case 'running':
      return 'The device is working on it, no result yet.';
    case 'succeeded':
      return `Succeeded${when}.`;
    case 'failed':
      return `Failed${when}${reason}.`;
    case 'refused':
      return `Refused${when}${reason}. Nothing was done.`;
    case 'cancelled':
      return `Cancelled${when}${reason}.`;
    case 'expired':
      return `Expired${when}: it was never delivered to the device.`;
    case 'unknown':
      return `Unknown${when}${reason}: nothing settled it, and what the device did is not known.`;
  }
}

/** A short state for the job history. */
export const STATE_LABEL: Record<DmJob['state'], string> = {
  accepted: 'Accepted, not sent',
  dispatched: 'Sent, no answer yet',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  refused: 'Refused',
  cancelled: 'Cancelled',
  expired: 'Expired',
  unknown: 'Unknown',
};

export const OPERATION_LABEL: Record<DmJob['operation'], string> = {
  'device.enrol': 'Enrolment',
  'device.assign': 'Assignment',
  'device.unassign': 'Unassignment',
  'firmware.update': 'Firmware update',
  'health.read': 'Health read',
  'diagnostics.read': 'Diagnostics read',
  'logs.read': 'Log read',
  'config.apply': 'Change of settings',
  'region.set': 'Change of regions',
  'power.saving': 'Change of power saving',
  'device.reboot': 'Reboot',
  'console.run': 'Console line',
};

/** The update phases in which the device has not begun to write: an update may still be cancelled (dm-update-cancel). */
const CANCELLABLE_PHASES: ReadonlySet<string> = new Set(['queued', 'offered', 'fetching', 'ready']);

/**
 * Whether the caller may still ask to cancel this job, per the contract: before it is dispatched,
 * any job of theirs; after it, only an update whose device has not begun to write. Never a job that
 * has ended, never a second cancel, and an enrolment only by the owner who opened it.
 */
export function canCancel(job: DmJob, callerId: string | null): boolean {
  if (isTerminal(job) || job.cancel_requested_at !== null) return false;
  if (job.operation === 'device.enrol' && job.caller_id !== callerId) return false;
  if (job.state === 'accepted') return true;
  return job.operation === 'firmware.update' && !!job.update && CANCELLABLE_PHASES.has(job.update.phase);
}

/** Newest first: by creation time, then by the number of the id. */
export function newestFirst(jobs: readonly DmJob[]): DmJob[] {
  const num = (j: DmJob) => Number(j.id.slice(4));
  return [...jobs].sort((a, b) => b.created_at - a.created_at || num(b) - num(a));
}

/** The newest job of one operation on this device, or null. */
export function lastOf(jobs: readonly DmJob[], deviceId: string, operation: DmJob['operation']): DmJob | null {
  return newestFirst(jobs.filter((j) => j.device_id === deviceId && j.operation === operation))[0] ?? null;
}

/** The contract's log line: printable ASCII, at most 200 characters. */
const LINE = /^[\x20-\x7e]{0,200}$/;
const LINES_MAX = 200;

/** What of a job's result may be shown: only the members the contract types. */
export type ShownResult =
  | { kind: 'none' }
  | { kind: 'withheld' }
  | { kind: 'other_kind' }
  | { kind: 'result'; lines: string[] | null; dropped: number; untyped: number; at: number };

export function shownResult(job: DmJob, kind: ReadKind): ShownResult {
  if (job.result_withheld) return { kind: 'withheld' };
  const r = job.result as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== 'object') return { kind: 'none' };
  if (r.kind !== kind) return { kind: 'other_kind' };
  let lines: string[] | null = null;
  let dropped = 0;
  if (Array.isArray(r.lines)) {
    const all = r.lines as unknown[];
    lines = all.slice(0, LINES_MAX).filter((l): l is string => typeof l === 'string' && LINE.test(l));
    dropped = all.length - lines.length;
  }
  const untyped = Object.keys(r).filter((k) => k !== 'kind' && k !== 'lines').length;
  return { kind: 'result', lines, dropped, untyped, at: job.outcome?.at ?? job.updated_at };
}

export const AUDIT_ACTION_TEXT: Record<DmAuditEntry['action'], string> = {
  enrolment_created: 'Enrolment opened',
  enrolment_bound: 'Enrolment bound',
  enrolment_completed: 'Enrolment completed',
  enrolment_failed: 'Enrolment failed',
  enrolment_refused: 'Enrolment refused by the device',
  device_assigned: 'Device assigned',
  device_unassigned: 'Device unassigned',
  update_started: 'Update started',
  update_finished: 'Update finished',
  job_requested: 'Job requested',
  job_cancelled: 'Job cancelled',
  job_expired: 'Job expired',
  job_refused: 'Job refused',
  recovery_flagged: 'Recovery flagged',
  recovery_cleared: 'Recovery cleared',
  config_requested: 'Settings change requested',
  reboot_requested: 'Reboot requested',
  device_moved: 'Device moved to another fleet',
  device_removed: 'Device removed',
  credentials_revoked: 'Credentials revoked',
  device_reported_lost: 'Device reported lost',
  console_requested: 'Console line requested',
  logtail_started: 'Live log started',
  logtail_renewed: 'Live log renewed',
  logtail_ended: 'Live log ended',
  logtail_expired: 'Live log expired',
  debug_started: 'Debug tail started',
  debug_renewed: 'Debug tail renewed',
  debug_ended: 'Debug tail ended',
  debug_expired: 'Debug tail expired',
  debug_ring_read: 'Debug ring read',
  wifi_scan_read: 'Wi-Fi scan read',
  offer_made: 'Device offered',
  offer_withdrawn: 'Offer withdrawn',
  offer_accepted: 'Offer accepted',
  offer_declined: 'Offer declined',
  device_id_contested: 'Device id claimed by another device: contested',
  device_contest_kept: 'Contest resolved: device kept',
  device_contest_retired: 'Contest resolved: device retired',
  health_policy_changed: 'Fleet health policy changed',
};

/** The ids an audit entry names, labelled: the audit holds ids and nothing else. */
export function auditIds(e: DmAuditEntry): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const add = (label: string, v: string | undefined) => {
    if (typeof v === 'string') out.push([label, v]);
  };
  add('job', e.job_id);
  add('preview', e.preview_id);
  add('enrolment', e.enrolment_id);
  add('release', e.release_id);
  add('user', e.target_user_id);
  add('revocation', e.revocation_id);
  add('request', e.request_id);
  add('contest', e.contest_id);
  return out;
}
