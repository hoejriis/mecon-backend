import { AmbiguousSendError, ApiError } from '../api/client';
import { DmNotServedError, normalizeAddress, type DmDevice, type DmJob, type DmPreview, type DmPreviewRequest, type DmRelease, type DmReleaseList } from '../api/deviceManagement';

/**
 * The device page's changes, as pure functions: which releases are offered, what an account id
 * must look like, what a refused preview or apply says, and what an update job's phase says. The
 * components live in DeviceChanges.tsx.
 *
 * Truthful UI: a change is a preview, then a confirmation, then one apply; an update is done only
 * when the device's own hello names the target version (the job `succeeded`); sent is not done, and
 * an update nothing settled is unknown.
 */

/** The contract's `Id`, never `.` or `..`: an account id is checked before any request. */
const ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
export const isAccountId = (s: string) => ID.test(s);
export { normalizeAddress };

/** What an offer is made to: an account of the fleet by its id, or an email address (dm-offer-address). */
export type OfferTarget = 'account' | 'address';
/** The offer's request for what was typed, or null while it is not valid: `address` when an address was typed, else `account_id`. */
export function offerRequest(target: OfferTarget, typed: string, expiresInS: number): DmPreviewRequest | null {
  if (target === 'address') {
    const address = normalizeAddress(typed);
    return address === null ? null : { operation: 'device.offer', address, expires_in_s: expiresInS };
  }
  const id = typed.trim();
  return isAccountId(id) ? { operation: 'device.offer', account_id: id, expires_in_s: expiresInS } : null;
}

const VERSION = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/;

/** Compares two contract versions as numbers (0.3.10 is newer than 0.3.9); null when either is not one. */
export function compareVersions(a: string, b: string): number | null {
  const x = VERSION.exec(a);
  const y = VERSION.exec(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The releases offered for an update: newer than the version the device runs, newest first. An
 * older release is a downgrade, which this version of the contract does not enable; the release it
 * runs has nothing to install. Both are left out and counted.
 */
export function offeredReleases(list: DmReleaseList): { offered: DmRelease[]; notOffered: number } {
  // A device that never reported its version: no release can be shown to be newer (dm-version-reported).
  const current = list.current_version;
  if (current === null) return { offered: [], notOffered: list.releases.length };
  const offered = list.releases.filter((r) => (compareVersions(r.version, current) ?? 0) > 0);
  offered.sort((a, b) => (compareVersions(b.version, a.version) ?? 0) || a.release_id.localeCompare(b.release_id));
  return { offered, notOffered: list.releases.length - offered.length };
}

/** What a preview or an apply that did not go through says, in its own section. */
export type ChangeFailure =
  /** The preview is for the device as it was: a fresh preview is offered, nothing is applied. */
  | { kind: 'stale'; code: string; message: string; requestId: string | null }
  | { kind: 'refused'; status: number; code: string; title: string; message: string; requestId: string | null }
  | { kind: 'not_served' }
  /** The request may or may not have reached the Backend. */
  | { kind: 'ambiguous' }
  | { kind: 'failed'; message: string; requestId: string | null };

/** The refusals whose answer is a fresh preview: the device moved on, or the preview lapsed. */
const STALE_CODES: ReadonlySet<string> = new Set(['stale_preview', 'preview_expired']);

const TITLES: Record<string, string> = {
  forbidden: 'Refused',
  not_found: 'Not found',
  preview_not_found: 'Preview not found',
  device_busy: 'The device is busy',
  needs_recovery: 'The device needs a recovery',
  device_assigned: 'Already assigned',
  not_assigned: 'Not assigned',
  assignment_limit: 'The account holds five devices',
  user_not_in_fleet: 'Not an account of this fleet',
  not_reachable: 'Not reachable',
  preview_consumed: 'Preview already used',
  confirmation_required: 'Confirmation required',
  confirmation_invalid: 'Confirmation refused',
  idempotency_conflict: 'Conflicting request',
  release_not_published: 'Release not published',
  release_incompatible: 'Release not built for this device',
  invalid_value: 'Refused value',
  unsupported: 'Not supported by this device',
  not_enabled: 'Not enabled by this Backend',
  unavailable: 'Not available now',
};

export function changeFailure(e: unknown): ChangeFailure {
  if (e instanceof AmbiguousSendError) return { kind: 'ambiguous' };
  if (e instanceof DmNotServedError) return { kind: 'not_served' };
  if (e instanceof ApiError) {
    const message = e.message || e.code;
    if (STALE_CODES.has(e.code)) return { kind: 'stale', code: e.code, message, requestId: e.requestId };
    if (e.status >= 400 && e.status < 600 && e.status !== 500) {
      return { kind: 'refused', status: e.status, code: e.code, title: TITLES[e.code] ?? `Refused (${e.status})`, message, requestId: e.requestId };
    }
    return { kind: 'failed', message, requestId: e.requestId };
  }
  return { kind: 'failed', message: e instanceof Error ? e.message : 'Unknown error', requestId: null };
}

/**
 * Whether a preview is for the device as it was: the page has since learned a newer revision of the
 * device than the one the preview was made against (dm-stale).
 */
export function previewIsStale(preview: DmPreview, latestRev: number | null): boolean {
  return latestRev !== null && latestRev > preview.device_rev;
}

/** An update phase as the page says it. */
export const PHASE_TEXT: Record<string, string> = {
  queued: 'Queued at the Backend',
  offered: 'Offered to the device',
  fetching: 'The device is fetching the image',
  ready: 'The image is ready on the device',
  transferring: 'Writing the image',
  rebooting: 'The device is rebooting',
  installed_pending_hello: 'Installed; waiting for the device to say hello with the new version',
  confirmed: "Confirmed by the device's hello",
  reverted: "Reverted: the device's hello names the version it ran before",
  failed: 'Failed',
  needs_recovery: 'Interrupted after the device was erased: it needs a recovery (a UF2 copy)',
  cancelled: 'Cancelled',
  unknown: 'Unknown',
};

/** The phase an update job reports, with its percentage when it has one; null before the first. */
export function phaseOf(job: DmJob): string | null {
  const phase = job.update?.phase ?? job.progress?.phase;
  if (!phase) return null;
  const percent = job.update?.percent ?? job.progress?.percent ?? null;
  const text = PHASE_TEXT[phase] ?? `Phase ${phase}`;
  return percent === null ? text : `${text} (${percent} %)`;
}

/**
 * What an update job's state says for the update. Only `succeeded` is done: the device's own hello
 * named the target version. Sent is not done, and an update nothing settled is unknown.
 */
export function updateOutcome(job: DmJob): string {
  const target = job.update?.to_version;
  switch (job.state) {
    case 'succeeded':
      return target ? `Updated: the device's hello names ${target}.` : "Updated: the device's hello names the target version.";
    case 'unknown':
      return 'Not known whether the device updated: nothing settled the job. The device stays busy until it says hello or its agent reports.';
    case 'failed':
      return job.update?.phase === 'needs_recovery' ? 'Not updated: the device needs a recovery.' : 'Not updated: the update failed.';
    case 'refused':
    case 'cancelled':
    case 'expired':
      return 'Not updated.';
    default:
      return 'Not updated yet: the device has not confirmed the new version.';
  }
}

/** Whether the device needs a recovery: then no update is offered (dm-update-recovery). */
export function needsRecovery(view: DmDevice | null, capsSay: boolean | undefined, job: DmJob | null): boolean {
  return !!view?.needs_recovery || !!capsSay || job?.update?.phase === 'needs_recovery';
}
