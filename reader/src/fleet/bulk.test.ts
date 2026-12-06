import type { DmDeviceCapabilities, DmJob, DmPreview, DmReleaseList } from '../api/deviceManagement';
import { applicable, factsOf, ineligibleReason, previewIsNotUpgrade, rowBusy, rowWord, upgradeTarget, type BulkRow, type DeviceCaps } from './bulk';
import releases from '../../../contracts/device-management/v1/fixtures/releases.json';
import previewUpdate from '../../../contracts/device-management/v1/fixtures/preview-update.json';

type Op = DmDeviceCapabilities['operations'][number];
const op = (operation: Op['operation'], availability: Op['availability'] = 'available', allowed = true): Op => ({ operation, allowed, availability });
const device = (operations: Op[], needs_recovery = false) =>
  ({ device_id: 'dev-1', fleet_id: 'fl-a', role: 'companion', principals: ['fleet_owner'], needs_recovery, operations }) as DmDeviceCapabilities;
const ready = (d: DmDeviceCapabilities | null, features: Extract<DeviceCaps, { s: 'ready' }>['features'] = []): DeviceCaps => ({ s: 'ready', device: d, features });
const FREE = { needsRecovery: false, openUpdate: false };
const UP = [op('firmware.update'), op('releases.list')];

describe('bulk: eligibility', () => {
  it('is eligible when every needed operation is allowed and available', () => {
    expect(ineligibleReason('upgrade', ready(device(UP)), FREE)).toBeNull();
    expect(ineligibleReason('ping', ready(device([op('health.read')])), FREE)).toBeNull();
  });
  it('says not allowed when the operation is missing or not allowed', () => {
    expect(ineligibleReason('ping', ready(device([])), FREE)).toBe('not_allowed');
    expect(ineligibleReason('ping', ready(device([op('health.read', 'available', false)])), FREE)).toBe('not_allowed');
    expect(ineligibleReason('ping', ready(null), FREE)).toBe('not_allowed');
    // An update also needs the list of releases.
    expect(ineligibleReason('upgrade', ready(device([op('firmware.update')])), FREE)).toBe('not_allowed');
  });
  it('says not available when allowed but unsupported, or the feature is not enabled', () => {
    expect(ineligibleReason('ping', ready(device([op('health.read', 'unsupported')])), FREE)).toBe('not_available');
    expect(ineligibleReason('upgrade', ready(device([op('firmware.update'), op('releases.list', 'unsupported')])), FREE)).toBe('not_available');
    const features = [{ name: 'health_read', state: 'not_enabled' }] as never;
    expect(ineligibleReason('ping', ready(device([op('health.read')]), features), FREE)).toBe('not_available');
  });
  it('leaves out a device that needs recovery, and one with an update open (an upgrade only)', () => {
    expect(ineligibleReason('upgrade', ready(device(UP)), { needsRecovery: true, openUpdate: false })).toBe('needs_recovery');
    expect(ineligibleReason('ping', ready(device([op('health.read')], true)), factsOf(device([op('health.read')], true), null))).toBe('needs_recovery');
    expect(ineligibleReason('upgrade', ready(device(UP)), { needsRecovery: false, openUpdate: true })).toBe('open_update');
    expect(ineligibleReason('ping', ready(device([op('health.read')])), { needsRecovery: false, openUpdate: true })).toBeNull();
  });
  it('reads recovery and an open update from the device view too', () => {
    const view = { needs_recovery: true, update: { job_id: 'job-1', release_id: 'r', phase: 'queued' } } as never;
    expect(factsOf(device(UP), view)).toEqual({ needsRecovery: true, openUpdate: true });
  });
  it('is never eligible while unknown', () => {
    expect(ineligibleReason('ping', { s: 'loading' }, FREE)).toBe('loading');
    expect(ineligibleReason('ping', { s: 'not_served' }, FREE)).toBe('not_served');
    expect(ineligibleReason('ping', { s: 'failed', message: 'x' }, FREE)).toBe('unknown');
  });
});

describe('bulk: the release an upgrade takes', () => {
  it('is the newest newer than the current version, never an older one', () => {
    expect(upgradeTarget(releases as DmReleaseList)?.release_id).toBe('rel-8');
    const older: DmReleaseList = { device_id: 'd', current_version: '0.3.20', releases: [{ release_id: 'a', version: '0.3.19', methods: ['ota'] }, { release_id: 'b', version: '0.3.20', methods: ['ota'] }] };
    expect(upgradeTarget(older)).toBeNull();
    const tens: DmReleaseList = { device_id: 'd', current_version: '0.3.9', releases: [{ release_id: 'a', version: '0.3.10', methods: ['ota'] }, { release_id: 'b', version: '0.3.9', methods: ['ota'] }] };
    expect(upgradeTarget(tens)?.release_id).toBe('a');
  });
  it('refuses a preview that is not an upgrade', () => {
    expect(previewIsNotUpgrade(previewUpdate as DmPreview)).toBe(false);
    expect(previewIsNotUpgrade({ ...(previewUpdate as DmPreview), change: { ...previewUpdate.change, target_version: '0.3.19' } } as DmPreview)).toBe(true);
    expect(previewIsNotUpgrade({ ...(previewUpdate as DmPreview), change: { ...previewUpdate.change, target_version: '0.3.20' } } as DmPreview)).toBe(true);
  });
});

const job = (state: DmJob['state'], over: Partial<DmJob> = {}) => ({ id: 'job-1', operation: 'health.read', state, ...over }) as DmJob;
const jobRow = (j: DmJob, stale = false): BulkRow => ({ k: 'job', job: j, stale, replayed: false, note: null, release: null });

describe('bulk: row words', () => {
  it('says only a succeeded job succeeded; sent is not done; silence is unknown', () => {
    expect(rowWord(jobRow(job('accepted')))).toBe('Accepted');
    expect(rowWord(jobRow(job('dispatched')))).toBe('Sent, no answer yet');
    expect(rowWord(jobRow(job('running')))).toBe('Running');
    expect(rowWord(jobRow(job('succeeded')))).toBe('Succeeded');
    expect(rowWord(jobRow(job('dispatched'), true))).toBe('Unknown');
    expect(rowWord(jobRow(job('unknown')))).toBe('Unknown');
    expect(rowWord(jobRow(job('cancelled')))).toBe('Cancelled');
    expect(rowWord(jobRow(job('failed', { update: { phase: 'needs_recovery' } as never })))).toBe('Needs recovery');
  });
  it('keeps a refusal apart from a failure', () => {
    const refused: BulkRow = { k: 'failed', step: 'preview', release: null, failure: { kind: 'refused', status: 403, code: 'forbidden', title: 'Refused', message: 'm', requestId: 'r' } };
    expect(rowWord(refused)).toBe('Refused');
    expect(rowWord({ ...refused, failure: { kind: 'failed', message: 'x', requestId: null } })).toBe('Failed');
    expect(rowWord({ k: 'unknown_send', step: 'apply', key: 'k', release: null, preview: null })).toBe('Unknown');
  });
  it('counts a job in flight as busy, a silent one and a settled one not', () => {
    expect(rowBusy(jobRow(job('running')))).toBe(true);
    expect(rowBusy(jobRow(job('running'), true))).toBe(false);
    expect(rowBusy(jobRow(job('succeeded')))).toBe(false);
    expect(rowBusy({ k: 'working', what: 'x' })).toBe(true);
  });
});

describe('bulk: what an apply takes', () => {
  it('takes only previewed devices whose preview is not stale', () => {
    const p = previewUpdate as DmPreview;
    const rel = { release_id: 'rel-3', version: '0.3.21', methods: ['ota'] } as never;
    const rows: Record<string, BulkRow> = {
      a: { k: 'previewed', release: rel, preview: p },
      b: { k: 'previewed', release: rel, preview: p },
      c: { k: 'failed', step: 'preview', release: null, failure: { kind: 'failed', message: 'x', requestId: null } },
      d: { k: 'job', job: job('accepted'), stale: false, replayed: false, note: null, release: null },
    };
    expect(applicable(rows, (id) => id === 'b')).toEqual(['a']);
  });
});
