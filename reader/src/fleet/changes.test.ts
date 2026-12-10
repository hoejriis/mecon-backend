import { AmbiguousSendError, ApiError } from '../api/client';
import { DmNotServedError, type DmDevice, type DmJob, type DmPreview, type DmReleaseList } from '../api/deviceManagement';
import { changeFailure, compareVersions, isAccountId, normalizeAddress, offerRequest, needsRecovery, offeredReleases, phaseOf, previewIsStale, updateOutcome } from './changes';
import releases from '../../../contracts/device-management/v1/fixtures/releases.json';
import previewUpdate from '../../../contracts/device-management/v1/fixtures/preview-update.json';
import jobRunning from '../../../contracts/device-management/v1/fixtures/job-update-running.json';
import jobRecovery from '../../../contracts/device-management/v1/fixtures/job-needs-recovery.json';
import device from '../../../contracts/device-management/v1/fixtures/device.json';

const apiError = (status: number, code: string) => new ApiError(status, { code, message: `m-${code}`, request_id: 'req-1', retryable: false }, 'x');

describe('fleet changes: releases', () => {
  it('compares versions as numbers', () => {
    expect(compareVersions('0.3.10', '0.3.9')).toBeGreaterThan(0);
    expect(compareVersions('0.3.9', '0.3.10')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '0.99.99')).toBeGreaterThan(0);
    expect(compareVersions('0.3.20', '0.3.20')).toBe(0);
    expect(compareVersions('0.3', '0.3.0')).toBeNull();
  });

  it('offers only newer releases, newest first, and counts the rest', () => {
    const r = offeredReleases(releases as DmReleaseList);
    expect(r.offered.map((x) => x.release_id)).toEqual(['rel-8', 'rel-3']);
    expect(r.notOffered).toBe(2);
    const tens = offeredReleases({ device_id: 'd', current_version: '0.3.9', releases: [{ release_id: 'a', version: '0.3.10', methods: ['ota'] }] });
    expect(tens.offered).toHaveLength(1);
    const bad = offeredReleases({ device_id: 'd', current_version: '0.3.9', releases: [{ release_id: 'a', version: 'x', methods: ['ota'] }] });
    expect(bad.offered).toHaveLength(0);
  });

  it('offers no release to a device that never reported its version, and counts them all as not offered', () => {
    const r = offeredReleases({ ...(releases as DmReleaseList), current_version: null });
    expect(r.offered).toHaveLength(0);
    expect(r.notOffered).toBe((releases as DmReleaseList).releases.length);
  });

  it('checks an account id as the contract does', () => {
    expect(isAccountId('u-user-1')).toBe(true);
    expect(isAccountId('..')).toBe(false);
    expect(isAccountId('.')).toBe(false);
    expect(isAccountId('a b')).toBe(false);
    expect(isAccountId('')).toBe(false);
    expect(isAccountId('a'.repeat(65))).toBe(false);
  });
});

describe('fleet changes: failures and staleness', () => {
  it('tells a stale preview from a refusal, an unknown outcome and a Backend that does not serve it', () => {
    expect(changeFailure(apiError(409, 'stale_preview'))).toMatchObject({ kind: 'stale', code: 'stale_preview', requestId: 'req-1' });
    expect(changeFailure(apiError(409, 'preview_expired'))).toMatchObject({ kind: 'stale' });
    expect(changeFailure(apiError(409, 'device_busy'))).toMatchObject({ kind: 'refused', title: 'The device is busy', requestId: 'req-1' });
    expect(changeFailure(apiError(422, 'release_not_published'))).toMatchObject({ kind: 'refused', title: 'Release not published' });
    expect(changeFailure(apiError(501, 'not_enabled'))).toMatchObject({ kind: 'refused', status: 501 });
    expect(changeFailure(new AmbiguousSendError(new Error('x')))).toEqual({ kind: 'ambiguous' });
    expect(changeFailure(new DmNotServedError('no_route', 'x'))).toEqual({ kind: 'not_served' });
  });

  it('a preview is stale only when the page learned a newer revision', () => {
    const p = { ...(previewUpdate as DmPreview), device_rev: 3 };
    expect(previewIsStale(p, null)).toBe(false);
    expect(previewIsStale(p, 3)).toBe(false);
    expect(previewIsStale(p, 2)).toBe(false);
    expect(previewIsStale(p, 4)).toBe(true);
  });
});

describe('fleet changes: update jobs', () => {
  const running = jobRunning as DmJob;
  it('says the phase with its percentage', () => {
    expect(phaseOf(running)).toBe('Writing the image (90 %)');
    expect(phaseOf({ ...running, update: undefined, progress: undefined })).toBeNull();
  });

  it('only a succeeded job is updated; dispatched and unknown are not', () => {
    expect(updateOutcome({ ...running, state: 'succeeded' })).toBe("Updated: the device's hello names 0.3.21.");
    expect(updateOutcome({ ...running, state: 'dispatched' })).toMatch(/^Not updated yet/);
    expect(updateOutcome({ ...running, state: 'running' })).toMatch(/^Not updated yet/);
    expect(updateOutcome({ ...running, state: 'unknown' })).toMatch(/^Not known whether the device updated/);
    expect(updateOutcome(jobRecovery as DmJob)).toBe('Not updated: the device needs a recovery.');
  });

  it('a recovery from the device, the capabilities or the last update job offers no update', () => {
    const v = device as unknown as DmDevice;
    expect(needsRecovery(v, false, null)).toBe(false);
    expect(needsRecovery({ ...v, needs_recovery: true }, false, null)).toBe(true);
    expect(needsRecovery(v, true, null)).toBe(true);
    expect(needsRecovery(null, undefined, jobRecovery as DmJob)).toBe(true);
  });
});

describe('fleet changes: the offer request', () => {
  it('normalises an address as the contract does', () => {
    expect(normalizeAddress('  A.B@Example.ORG ')).toBe('a.b@example.org');
    expect(normalizeAddress('a@b')).toBe('a@b');
    for (const bad of ['', ' ', 'plain', 'a@@b', '@b', 'a@', 'a b@c', 'a@b c', `${'x'.repeat(251)}@b.c`]) expect(normalizeAddress(bad)).toBeNull();
    expect(normalizeAddress(`${'x'.repeat(250)}@b.c`)).toHaveLength(254);
    expect(normalizeAddress(5)).toBeNull();
  });

  it('sends address when an address is typed and account_id when an id is, never both, and nothing while it is not valid', () => {
    expect(offerRequest('address', ' New@Example.org ', 3600)).toEqual({ operation: 'device.offer', address: 'new@example.org', expires_in_s: 3600 });
    expect(offerRequest('account', ' u-user-1 ', 3600)).toEqual({ operation: 'device.offer', account_id: 'u-user-1', expires_in_s: 3600 });
    expect(offerRequest('address', 'u-user-1', 3600)).toBeNull();
    expect(offerRequest('account', 'a@b.c', 3600)).toBeNull();
    expect(offerRequest('account', '', 3600)).toBeNull();
    expect(offerRequest('address', '', 3600)).toBeNull();
  });
});
