import type { DmCapabilities, DmDeviceCapabilities, DmDevice, DmJob, DmPreview, DmRelease, DmReleaseList } from '../api/deviceManagement';
import { compareVersions, offeredReleases, type ChangeFailure } from './changes';
import { isTerminal } from './reads';

/**
 * Fleet-wide actions, as pure functions: which devices of a fleet an action may be run on and why
 * the others may not, which release each is taken to, and what a device's row says. The component
 * is FleetActions.tsx.
 *
 * The contract has no bulk operation: the Reader runs one operation per device, so a partial
 * failure is one device's. Truthful UI: a preview writes nothing; sent is not done; silence is
 * unknown; only a succeeded job is a success.
 */

/** At most this many devices are previewed, applied or started at a time. */
export const BULK_CONCURRENCY = 3;

export type BulkAction = 'upgrade' | 'ping';

/** Why a device is left out of an action. */
export type Reason = 'not_allowed' | 'not_available' | 'needs_recovery' | 'open_update' | 'no_newer_release' | 'not_served' | 'unknown' | 'loading';

export const REASON_TEXT: Record<Reason, string> = {
  not_allowed: 'not allowed: the Backend does not allow you this operation on the device',
  not_available: 'not available: the device or the Backend does not offer this operation now',
  needs_recovery: 'needs recovery: the device needs a recovery (a UF2 copy) first',
  open_update: 'an update is open on the device; only one runs at a time',
  no_newer_release: 'no newer release is built for the device',
  not_served: 'not served by this Backend',
  unknown: 'what the device offers could not be read',
  loading: 'still learning what the device offers',
};

/** What the page knows of one device's capabilities. */
export type DeviceCaps =
  | { s: 'loading' }
  | { s: 'ready'; device: DmDeviceCapabilities | null; features: DmCapabilities['features'] }
  | { s: 'not_served' }
  | { s: 'failed'; message: string };

interface Need {
  operation: string;
  feature?: DmCapabilities['features'][number]['name'];
}

/** The operations an action needs on a device: an upgrade also reads the releases. */
export const NEEDS: Record<BulkAction, Need[]> = {
  upgrade: [{ operation: 'firmware.update', feature: 'firmware_update' }, { operation: 'releases.list' }],
  ping: [{ operation: 'health.read', feature: 'health_read' }],
};

/** What the page knows of a device apart from its capabilities: from its device view. */
export interface DeviceFacts {
  needsRecovery: boolean;
  /** An update job is open on the device. */
  openUpdate: boolean;
}

export function factsOf(caps: DmDeviceCapabilities, view: DmDevice | null): DeviceFacts {
  return { needsRecovery: caps.needs_recovery || !!view?.needs_recovery, openUpdate: !!view?.update };
}

/** Whether `action` may be run on a device: null when it may, else the reason. */
export function ineligibleReason(action: BulkAction, caps: DeviceCaps, facts: DeviceFacts): Reason | null {
  if (caps.s === 'loading') return 'loading';
  if (caps.s === 'not_served') return 'not_served';
  if (caps.s === 'failed') return 'unknown';
  const d = caps.device;
  if (!d) return 'not_allowed';
  let unavailable = false;
  for (const need of NEEDS[action]) {
    const o = d.operations.find((x) => x.operation === need.operation);
    if (!o || !o.allowed) return 'not_allowed';
    if (o.availability !== 'available') unavailable = true;
    const f = need.feature === undefined ? undefined : caps.features.find((x) => x.name === need.feature);
    if (f && f.state !== 'available') unavailable = true;
  }
  if (unavailable) return 'not_available';
  if (facts.needsRecovery) return 'needs_recovery';
  if (action === 'upgrade' && facts.openUpdate) return 'open_update';
  return null;
}

/** The release an upgrade takes a device to: the newest newer than what it runs, never an older one; null when none. */
export function upgradeTarget(list: DmReleaseList): DmRelease | null {
  return offeredReleases(list).offered[0] ?? null;
}

/** One device's row in a bulk action. */
export type BulkRow =
  | { k: 'working'; what: string }
  /** Found out while planning: left out of the action. */
  | { k: 'left_out'; reason: Reason }
  | { k: 'previewed'; release: DmRelease; preview: DmPreview }
  /** A preview or a start the Backend refused or could not make; nothing was changed. */
  | { k: 'failed'; step: 'releases' | 'preview' | 'apply' | 'start'; failure: ChangeFailure; release: DmRelease | null }
  | { k: 'stale'; release: DmRelease; failure: ChangeFailure | null }
  /** The apply or start may or may not have reached the Backend: the same key again is the first answer. */
  | { k: 'unknown_send'; step: 'apply' | 'start'; key: string; release: DmRelease | null; preview: DmPreview | null }
  /** The Backend took the apply but named no job (an update always makes one): nothing is followed. */
  | { k: 'applied_no_job'; release: DmRelease; replayed: boolean }
  | { k: 'job'; job: DmJob; stale: boolean; replayed: boolean; note: string | null; release: DmRelease | null };

/** The word of a row's state. */
export function rowWord(row: BulkRow): string {
  switch (row.k) {
    case 'working':
      return 'Working';
    case 'left_out':
      return 'Left out';
    case 'previewed':
      return 'Previewed';
    case 'failed':
      return row.failure.kind === 'refused' ? 'Refused' : row.failure.kind === 'not_served' ? 'Not served' : 'Failed';
    case 'stale':
      return 'Stale';
    case 'unknown_send':
      return 'Unknown';
    case 'applied_no_job':
      return 'Accepted, no job';
    case 'job': {
      const { job } = row;
      if (job.update?.phase === 'needs_recovery') return 'Needs recovery';
      // Silence past the poller's limit: the Reader does not know where the job is.
      if (row.stale && !isTerminal(job)) return 'Unknown';
      switch (job.state) {
        case 'accepted':
          return 'Accepted';
        case 'dispatched':
          return 'Sent, no answer yet';
        case 'running':
          return 'Running';
        case 'succeeded':
          return 'Succeeded';
        case 'failed':
          return 'Failed';
        case 'refused':
          return 'Refused';
        case 'cancelled':
          return 'Cancelled';
        case 'expired':
          return 'Expired';
        case 'unknown':
          return 'Unknown';
      }
    }
  }
}

/** Whether a row still has work in flight (so the section is not finished). */
export function rowBusy(row: BulkRow): boolean {
  if (row.k === 'working') return true;
  if (row.k === 'job') return !isTerminal(row.job) && !row.stale;
  return false;
}

/** The previewed rows an apply would take: only a preview the page does not know to be stale. */
export function applicable(rows: Record<string, BulkRow>, isStale: (id: string, preview: DmPreview) => boolean): string[] {
  return Object.entries(rows)
    .filter(([id, r]) => r.k === 'previewed' && !isStale(id, r.preview))
    .map(([id]) => id);
}

/** Whether a preview would take the device to a version that is not newer (the contract only previews upgrades; checked, not assumed). */
export function previewIsNotUpgrade(preview: DmPreview): boolean {
  const { current_version: from, target_version: to } = preview.change;
  if (from === undefined || to === undefined) return false;
  const c = compareVersions(to, from);
  return c === null || c <= 0;
}
