// Tests of the Device Management API contract checks: that the shipped contract passes, that the authorization of the
// reference agrees, for every account and every device, with an oracle written from the roles and permissions tables, that
// the helpers behave (a version comparison, the merge of a world), that a job only moves along the moves of the job lifecycle
// under a random walk of operations, that nothing a device reported is in the audit, and that the validator refuses what it
// must (a vacuous case, an unexercised rule, a permission the allowlist widens, a fixture that is not what a case produces,
// a private name). The mutation script (scripts/mutation-device-management.mjs) breaks the reference and the checks one rule
// at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateDeviceManagement, meetsRequires, replayCase, buildContext, allowlistProblems, systemOperationProblems, coverageGaps, subset, CEILING } from './validate-device-management.mjs';
import { fold, KINDS } from './federation-reference.mjs';
import { parse } from 'yaml';
import {
  Backend, SYSTEM, SYSTEM_OPERATIONS, stampOf, compareStamps, toFederationEvent, mergeWorld, cmpVersion, OPERATIONS, PRINCIPALS, ERRORS, JOB_TTL_S, PREVIEW_TTL_S, ENROLMENT_TTL_S, READ_TTL_S, ABANDON_S, MAX_DEVICES_PER_USER,
  MAX_OPEN_READS, LOG_LINES_MAX, TRANSITIONS, TERMINAL, OUTCOME_REASONS, UPDATE_PHASES, JOB_STATES, CANCELLABLE_PHASES,
  syntheticKey, syntheticUid, signDeviceId, verifyDeviceId, signResult, signEnvelope, unlockSecretFor, FIRMWARE_VECTOR_SEEDS, openSignedResult, nonceFor, fingerprintOf, PROVISION_MAX_BYTES, deviceIdMessage, resultMessage,
  INVENTORY_LIMIT_DEFAULT, INVENTORY_LIMIT_MAX, FLEET_OPERATIONS, FLEET_CHANGES, HEALTH_EVERY_MIN_S, HEALTH_EVERY_DEFAULT_S, HEALTH_GRACE_S, PRESENCE_STATES,
  CONFIG_KEYS, CONFIG_KINDS, CONFIG_CHANGES_MAX, CONFIG_VALIDITY, CONFIG_OUTCOMES, REBOOT_PHASES, LOCATION_KEYS, configValueOk,
  LIFECYCLE_OPERATIONS, LIFECYCLE_STATES, LIFECYCLE_ACTIONS, AUDIT_ACTIONS, JOB_OPERATIONS,
  CONSOLE_LINE_MAX_BYTES, CONSOLE_REPLY_MAX_BYTES, CONSOLE_OUTPUT_LINES_MAX, CONSOLE_TTL_S, CONSOLE_OUTCOMES, consoleLineOk,
  LOGTAIL_LEASE_S, LOGTAIL_MAX_PER_DEVICE, LOGTAIL_MAX_PER_CALLER, LOGTAIL_BUFFER, LOG_EVENTS, LOG_CALLERS, LOGTAIL_END_REASONS,
  DEBUG_CAPABILITY, WIFI_SCAN_CAPABILITY, DEBUG_OPERATIONS, DEBUG_LEASE_S, DEBUG_MAX_PER_DEVICE, DEBUG_MAX_PER_CALLER, DEBUG_BUFFER, DEBUG_END_REASONS, DEBUG_BOOTS, DEBUG_RING_PAGE, WIFI_SCAN_PAGE, WIFI_SCAN_MAX, DEBUG_REFUSALS, DEBUG_TAIL_ACTIONS, DEBUG_READ_ACTIONS,
  STEP_KINDS, ISSUED_STEP_KINDS, BROKER_PROFILE_KEYS, STEP_MEMBERS, SECRET_STEP_FIELDS, CA_MAX_CHARS, stepProblems, provisioningProblems, syntheticCa,
  OFFER_STATES, OFFER_OPERATIONS, OFFER_ACTIONS, OFFER_TTL_DEFAULT_S, OFFER_TTL_MIN_S, OFFER_TTL_MAX_S, ACCEPT_REFUSALS,
} from './device-management-reference.mjs';
import { WORLD } from './scripts/device-management/world.mjs';

// Opening an enrolment needs an Idempotency-Key (draft.9). The tests that are not about the key give each call a key of its own; one that passes options (even empty) is not given one.
const createEnrolmentKeyed = Backend.prototype.createEnrolment;
let autoKey = 0;
Backend.prototype.createEnrolment = function createEnrolment(actor, fleetId, body, o) { return createEnrolmentKeyed.call(this, actor, fleetId, body, o ?? { idempotency_key: `k-auto-${++autoKey}` }); };

/** A bind of the device `label` over the USB cable, signed by its node key for the nonce of enrolment `enr` at the peer `w`. */
const signedBind = (w, enr, label = 'new-0001', o = {}, dev = {}) => {
  const nonce = nonceFor(w.instance, enr);
  const key = syntheticKey(label);
  const uid = syntheticUid(label);
  return { fleet_id: 'fl-a', binding_nonce: nonce, connection: { transport: 'usb' }, device: { device_uid: uid, node_key: key.public_hex, device_id_sig_nonce: signDeviceId(key, uid, nonce), hardware: 'hw-a', role: 'companion', deployment_state: 'none', firmware_version: '0.3.18', capabilities: ['health.read', 'mqtt.profile.anchor'], ...dev }, ...o };
};
/** The device `label`'s signed read-back of its first provisioning at the peer `w`, signed by `signer`'s node key. */
const readBack = (w, label = 'new-0001', o = {}, op = 'deployment.provision', signer = label) => ({ outcome: 'provisioned', read_back: signEnvelope(syntheticKey(signer), op, { state: 'provisioned', device_id: syntheticUid(label), node_key: syntheticKey(label).public_hex, deployment_id: w.id, provision_revision: 1, ...o }) });
const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit, { otherKind = false } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('device-management/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateDeviceManagement(dir, { otherKind }); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
/** `opts.otherKind` also replays every case as the other kind of Backend; only the tests that target that run turn it on. */
const refuses = (edit, re, why, opts) => { const r = withCopy(edit, opts); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages.slice(0, 600)}`); };
const world = (patch) => new Backend(mergeWorld(WORLD, patch ?? {}));
const doc = (name) => JSON.parse(readFileSync(`device-management/v1/cases/${name}.json`, 'utf8'));
const findCase = (f, id) => f.cases.find((c) => c.id === id);
const clone = (v) => JSON.parse(JSON.stringify(v));

test('the Device Management API contract validates, with 288 cases', () => {
  const r = quiet(() => validateDeviceManagement());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 288);
  assert.ok(r.cases >= 40);
});

test('the generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-device-management.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

// ---- an oracle written from the roles and permissions tables, in terms of roles and not of principals
const facts = (w, actor) => ({
  admin: w.users[actor]?.admin === true,
  owns: (f) => w.fleets[f]?.owners.includes(actor) === true,
  member: (f) => w.fleets[f]?.members.includes(actor) === true,
});
/** What the documents say of one account and one device: whether they may know it exists, and whether they may ask for each operation. */
const oracle = (w, actor, deviceId) => {
  const f = facts(w, actor);
  const dev = w.devices[deviceId];
  const assigned = dev.assigned === actor;
  const owner = f.owns(dev.fleet);
  return {
    related: assigned || owner || f.member(dev.fleet) || f.admin,
    ops: { 'device.read': assigned || owner, 'health.read': assigned || owner, 'diagnostics.read': owner, 'logs.read': owner, 'releases.list': owner, 'audit.read': owner, 'firmware.update': owner, 'device.assign': owner, 'device.unassign': owner, 'config.read': owner, 'config.apply': owner, 'region.set': owner, 'power.saving': owner, 'device.reboot': owner, 'device.move': owner, 'device.remove': owner, 'device.revoke': owner, 'device.report_lost': owner, 'console.run': owner, 'logtail.subscribe': owner, 'device.offer': owner, 'device.offer_withdraw': owner, 'offers.list': owner },
  };
};

/** A world with one pending offer of the device, `aoff-1`, made by a Fleet Owner of its fleet: what a withdrawal is asked of. */
const withOffer = (base, deviceId) => {
  const w = new Backend(base);
  const by = w.fleets[w.devices[deviceId].fleet].owners[0];
  w.offers.set('aoff-1', { id: 'aoff-1', device_id: deviceId, account_id: 'u-user-1', offered_by: by, state: 'pending', created_at: w.now, expires_at: w.now + 3600, answered_at: null, withdrawn_at: null, history: ['pending'] });
  return w;
};

test('for every account and every device, what the reference lets be asked is what the documents say, and nothing else', () => {
  let combos = 0;
  const base = mergeWorld(WORLD, { fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] }, 'fl-e': { name: 'West fleet (synthetic)', owners: ['u-owner-a', 'u-owner-a2', 'u-owner-b', 'u-both'], members: [] } } });
  for (const actor of Object.keys(base.users)) {
    for (const deviceId of Object.keys(base.devices)) {
      const w = new Backend(base);
      const o = oracle(w, actor, deviceId);
      const label = `${actor} on ${deviceId}`;
      const dev = w.devices[deviceId];
      const caps = w.capabilities(actor, { device_id: deviceId });
      const answers = {
        'device.read': w.getDevice(actor, deviceId),
        'health.read': new Backend(base).startRead(actor, deviceId, { operation: 'health.read' }, { idempotency_key: 'k' }),
        'diagnostics.read': new Backend(base).startRead(actor, deviceId, { operation: 'diagnostics.read' }, { idempotency_key: 'k' }),
        'logs.read': new Backend(base).startRead(actor, deviceId, { operation: 'logs.read' }, { idempotency_key: 'k' }),
        'releases.list': w.listReleases(actor, { device_id: deviceId }),
        'audit.read': w.readAudit(actor, { device_id: deviceId }),
        'firmware.update': w.previewOperation(actor, deviceId, { operation: 'firmware.update', release_id: 'rel-3' }),
        'device.assign': w.previewOperation(actor, deviceId, { operation: 'device.assign', user_id: 'u-user-4' }),
        'device.unassign': w.previewOperation(actor, deviceId, { operation: 'device.unassign' }),
        'config.read': w.getConfiguration(actor, deviceId),
        'config.apply': w.previewOperation(actor, deviceId, { operation: 'config.apply', changes: [{ key: 'tx', value: 20 }] }),
        'region.set': w.previewOperation(actor, deviceId, { operation: 'region.set', changes: [{ key: 'region.default', value: 'north' }] }),
        'power.saving': w.previewOperation(actor, deviceId, { operation: 'power.saving', changes: [{ key: 'power.saving.set', value: true }] }),
        'device.reboot': w.previewOperation(actor, deviceId, { operation: 'device.reboot' }),
        'device.move': w.previewOperation(actor, deviceId, { operation: 'device.move', fleet_id: 'fl-e' }),
        'device.remove': w.previewOperation(actor, deviceId, { operation: 'device.remove' }),
        'device.revoke': w.previewOperation(actor, deviceId, { operation: 'device.revoke' }),
        'device.report_lost': w.previewOperation(actor, deviceId, { operation: 'device.report_lost' }),
        'console.run': new Backend(base).runConsole(actor, deviceId, { line: 'get name' }, { idempotency_key: 'k' }),
        'logtail.subscribe': new Backend(base).subscribeLogTail(actor, deviceId),
        'device.offer': w.previewOperation(actor, deviceId, { operation: 'device.offer', account_id: 'u-user-2' }),
        'device.offer_withdraw': withOffer(base, deviceId).previewOperation(actor, deviceId, { operation: 'device.offer_withdraw', offer_id: 'aoff-1' }),
        'offers.list': w.listDeviceAssignmentOffers(actor, deviceId),
      };
      if (w.users[actor].disabled) { for (const a of Object.values(answers)) assert.equal(a.status, 401, label); assert.equal(caps.status, 401, label); continue; }
      if (!o.related) {
        for (const [op, a] of Object.entries(answers)) assert.equal(a.status, 404, `${label} ${op}`);
        assert.equal(caps.status, 404, label);
        continue;
      }
      for (const [op, a] of Object.entries(answers)) {
        if (o.ops[op]) assert.ok(a.status !== 403 && a.status !== 404 && a.status !== 401, `${label} ${op} must be allowed: ${JSON.stringify(a)}`);
        else assert.equal(a.status, 403, `${label} ${op} must be refused`);
      }
      assert.equal(caps.status, 200, label);
      const listed = caps.body.devices[0].operations.map((x) => x.operation).sort();
      assert.deepEqual(listed, Object.keys(o.ops).filter((k) => o.ops[k]).sort(), `${label} capabilities`);
      // an operation the device cannot do is listed as unsupported and answered 501, never given a job
      for (const x of caps.body.devices[0].operations) {
        const a = answers[x.operation];
        if (x.availability === 'unsupported' && ['health.read', 'diagnostics.read', 'logs.read', 'firmware.update', 'device.assign', 'device.unassign', 'config.apply', 'region.set', 'power.saving', 'device.reboot', 'console.run', 'logtail.subscribe', 'device.offer', 'device.offer_withdraw'].includes(x.operation)) assert.equal(a.status, 501, `${label} ${x.operation} unsupported`);
        else if (['config.apply', 'region.set', 'power.saving', 'device.reboot', 'config.read', 'device.remove', 'device.revoke', 'device.report_lost'].includes(x.operation)) assert.equal(a.status, 200, `${label} ${x.operation} available`);
        else if (x.operation === 'device.move') assert.ok(a.status === 200 || (a.error?.code === 'device_busy') || (dev.fleet === 'fl-e'), `${label} ${x.operation} available`);
        else if (['health.read', 'diagnostics.read', 'logs.read'].includes(x.operation)) assert.equal(a.status, 202, `${label} ${x.operation}`);
      }
      void dev;
      combos++;
    }
  }
  assert.ok(combos >= 40, `${combos} combinations`);
});

test('an Instance Admin who does not own the fleet holds no operation of any device, and a Device User only the two of the device assigned to them', () => {
  const w = world();
  for (const id of Object.keys(w.devices)) {
    const admin = w.capabilities('u-admin', { device_id: id });
    if (admin.status === 200) assert.deepEqual(admin.body.devices[0].operations, [], id);
  }
  const user = w.capabilities('u-user-1', { device_id: 'dev-1' });
  assert.deepEqual(user.body.devices[0].operations.map((o) => o.operation), ['device.read', 'health.read']);
  assert.deepEqual(world().capabilities('u-admin').body.devices, []);
});

test('the allowlist: no row grants more than the documents allow, and a widened table is refused', () => {
  assert.deepEqual(allowlistProblems(), []);
  const table = () => clone(OPERATIONS);
  const bad = (edit, re) => { const t = table(); edit(t); const p = allowlistProblems(t); assert.ok(p.some((m) => re.test(m)), `${re}: ${JSON.stringify(p)}`); };
  bad((t) => { t['firmware.update'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['firmware.update'].allow.push('assigned_user'); }, /changes nothing of the device/);
  bad((t) => { t['diagnostics.read'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['logs.read'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['device.read'].allow.push('instance_admin'); }, /Instance Admin who does not own the fleet operates no device/);
  bad((t) => { t['audit.read'].allow.push('instance_admin'); }, /wider than the documents allow/);
  bad((t) => { t['enrolment.create'].allow.push('enrolee'); }, /the enrolee completes and reads their enrolment and does nothing else/);
  bad((t) => { t['enrolment.complete'].allow.push('fleet_owner'); }, /wider than the documents allow/);
  bad((t) => { t['health.read'].allow.push('nobody'); }, /not a principal/);
  bad((t) => { t['health.read'].allow = []; }, /nobody may ask for it/);
  bad((t) => { t['health.read'].allow.push('fleet_owner'); }, /listed twice/);
  bad((t) => { delete t['health.read'].capability; }, /names the capability/);
  bad((t) => { t['device.assign'].capability = 'x'; }, /only a read or a stream names a capability/);
  bad((t) => { delete t['logtail.subscribe'].capability; }, /a read or a stream names the capability/);
  bad((t) => { t['logtail.subscribe'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['logtail.subscribe'].allow = ['assigned_user']; }, /live stream is the Fleet Owner's alone/);
  bad((t) => { t['console.run'].allow.push('assigned_user'); }, /changes nothing of the device/);
  bad((t) => { t['logtail.subscribe'].kind = 'watch'; }, /kind watch/);
  bad((t) => { t['device.assign'].allow = ['assigned_user']; }, /changes nothing|Fleet Owner's alone/);
  bad((t) => { t['device.assign'].allow = ['fleet_owner', 'assigned_user']; }, /Fleet Owner's alone/);
  bad((t) => { t['device.read'].kind = 'weird'; }, /kind weird/);
  bad((t) => { delete t['audit.read']; }, /missing from the table/);
  bad((t) => { t['made.up'] = { allow: ['fleet_owner'], kind: 'direct' }; }, /not an operation of the contract/);
  bad((t) => { t['fleets.list'].allow.push('instance_admin'); }, /Instance Admin who does not own the fleet operates no device/);
  bad((t) => { t['fleet.inventory'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['fleets.list'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['fleet.inventory'].kind = 'change'; }, /a read of a fleet is a direct read/);
  bad((t) => { delete t['fleet.inventory']; }, /missing from the table/);
  bad((t) => { t['config.read'].allow.push('assigned_user'); }, /wider than the documents allow/);
  bad((t) => { t['config.read'].allow.push('instance_admin'); }, /Instance Admin who does not own the fleet operates no device/);
  for (const op of ['config.apply', 'region.set', 'power.saving', 'device.reboot']) {
    bad((t) => { t[op].allow.push('assigned_user'); }, /changes nothing of the device/);
    bad((t) => { t[op].allow.push('assigned_user'); }, /wider than the documents allow/);
    bad((t) => { delete t[op]; }, /missing from the table/);
  }
  assert.deepEqual(Object.keys(CEILING).sort(), Object.keys(OPERATIONS).sort());
});

test('the helpers: a version comparison, the merge of a world, a stamp and a proof', () => {
  assert.equal(cmpVersion('0.3.20', '0.3.21'), -1);
  assert.equal(cmpVersion('0.3.21', '0.3.20'), 1);
  assert.equal(cmpVersion('0.3.20', '0.3.20'), 0);
  assert.equal(cmpVersion('0.10.0', '0.9.9'), 1);
  assert.equal(cmpVersion('1.0.0', '0.99.99'), 1);
  assert.equal(cmpVersion('0.3.9', '0.3.10'), -1);
  assert.deepEqual(mergeWorld({ a: { b: 1, c: [1, 2] } }, { a: { c: [3] }, d: 4 }), { a: { b: 1, c: [3] }, d: 4 });
  assert.deepEqual(mergeWorld({ a: 1 }, 5), 5);
  assert.deepEqual(stampOf('3@peer-a:2'), { lamport: 3, origin: 'peer-a', origin_seq: 2 });
  assert.ok(compareStamps('2@peer-a:1', '3@peer-a:2') < 0);
  assert.ok(compareStamps('3@peer-a:1', '3@peer-b:1') < 0);
  assert.ok(compareStamps('3@peer-b:1', '3@peer-a:1') > 0);
  assert.equal(compareStamps('3@peer-a:1', '3@peer-a:1'), 0);
  assert.ok(subset({ a: [1, { b: 2 }] }, { a: [1, { b: 2, c: 3 }], d: 4 }));
  assert.ok(!subset({ a: [1] }, { a: [1, 2] }));
  assert.ok(!subset({ a: 1 }, { a: 2 }));
  assert.ok(!subset({ a: 1 }, null));
});

test('the numbers of the contract are what the profile and the README say', () => {
  assert.equal(JOB_TTL_S, 7 * 86400);
  assert.equal(PREVIEW_TTL_S, 300);
  assert.equal(ENROLMENT_TTL_S, 900);
  assert.equal(READ_TTL_S, 600);
  assert.equal(ABANDON_S, 3600);
  assert.equal(MAX_DEVICES_PER_USER, 5);
  assert.equal(MAX_OPEN_READS, 3);
  assert.equal(LOG_LINES_MAX, 200);
  const settings = 'settings-scopes/v1/profile.json';
  assert.ok(existsSync(settings), 'the settings and fleet scopes contract this one builds on');
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).parameters.job_ttl_s, JOB_TTL_S, 'the job lifetime of the settings and fleet scopes contract');
  assert.equal(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).builds_on.settings_scopes, 'settings-scopes/v1');
});

test('the moves of a job are those of the job lifecycle contract, and every terminal state has reasons', () => {
  assert.deepEqual(Object.keys(TRANSITIONS), ['accepted', 'dispatched', 'running']);
  assert.deepEqual(TERMINAL, JOB_STATES.filter((s) => !(s in TRANSITIONS)));
  for (const t of TERMINAL) assert.ok(OUTCOME_REASONS[t].length > 0, t);
  for (const to of Object.values(TRANSITIONS).flat()) assert.ok(JOB_STATES.includes(to), to);
  assert.ok(UPDATE_PHASES.indexOf('offered') < UPDATE_PHASES.indexOf('transferring'));
  assert.deepEqual(TRANSITIONS.accepted, ['dispatched', 'cancelled', 'expired', 'refused']);
  assert.ok(!TRANSITIONS.running.includes('refused'));
  assert.ok(!TRANSITIONS.running.includes('expired'));
});

// ---- boundaries the cases exercise at one value, here at both sides
const upd = (w, actor = 'u-owner-a', dev = 'dev-1', rel = 'rel-3', method) => {
  const p = w.previewOperation(actor, dev, { operation: 'firmware.update', release_id: rel, ...(method ? { method } : {}) });
  assert.equal(p.status, 200, JSON.stringify(p));
  return w.applyPreview(actor, p.body.preview_id, { idempotency_key: `k-${p.body.preview_id}`, confirm_token: p.body.confirm_token });
};

test('a job is expired at its expiry and not a second before, whatever its kind; the abandon deadline is exact', () => {
  for (const [make, ttl] of [[(w) => w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }), READ_TTL_S], [(w) => upd(w), JOB_TTL_S], [(w) => w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }), ENROLMENT_TTL_S]]) {
    const w = world();
    const r = make(w);
    const id = r.body.job.id;
    w.now += ttl - 1;
    assert.equal(w.getJob('u-owner-a', id).body.state, 'accepted');
    w.now += 1;
    assert.equal(w.getJob('u-owner-a', id).body.state, 'expired');
  }
  const w = world();
  const id = w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  assert.equal(w.deliver(id).delivered, true);
  w.now += ABANDON_S - 1;
  assert.equal(w.getJob('u-owner-a', id).body.state, 'dispatched');
  w.now += 1;
  const j = w.getJob('u-owner-a', id).body;
  assert.equal(j.state, 'unknown');
  assert.equal(j.outcome.reason, 'abandon_deadline');
  // a job that was sent is not expired, even past its expiry
  const w2 = world();
  const id2 = w2.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  w2.deliver(id2);
  w2.now += READ_TTL_S + 1;
  assert.equal(w2.getJob('u-owner-a', id2).body.state, 'dispatched');
  // a request for a longer life than seven days is refused, for exactly seven days it is accepted
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', ttl_s: ENROLMENT_TTL_S + 1 }).status, 422);
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', ttl_s: ENROLMENT_TTL_S }).status, 201);
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', ttl_s: JOB_TTL_S }).status, 422);
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', ttl_s: 0 }).status, 422);
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', ttl_s: 1.5 }).status, 422);
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', ttl_s: 1 }).status, 201);
});

test('a preview is valid until its expiry and not at it', () => {
  for (const [dt, status] of [[PREVIEW_TTL_S - 1, 202], [PREVIEW_TTL_S, 409]]) {
    const w = world();
    const p = w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' });
    w.now += dt;
    const r = w.applyPreview('u-owner-a', p.body.preview_id, { idempotency_key: 'k', confirm_token: p.body.confirm_token });
    assert.equal(r.status, status);
    if (status === 409) assert.equal(r.error.code, 'preview_expired');
  }
});

test('no one holds more than five devices, at the enrolment, at the bind and at the assignment', () => {
  const devs = (n) => ({ 'dev-m1': { assigned: null }, ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`dev-l${i}`, { ...WORLD.devices['dev-3'], fingerprint: `fp-l-000${i}`, assigned: 'u-user-4' }])) });
  assert.equal(world({ devices: devs(4) }).createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'u-user-4' }).status, 201);
  assert.equal(world({ devices: devs(5) }).createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'u-user-4' }).error.code, 'assignment_limit');
  assert.equal(world({ devices: devs(4) }).previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-4' }).status, 200);
  assert.equal(world({ devices: devs(5) }).previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-4' }).error.code, 'assignment_limit');
  // an owner's own enrolment is limited too, and a Repeater is not assigned to anyone
  assert.equal(world({ devices: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`dev-o${i}`, { ...WORLD.devices['dev-3'], fingerprint: `fp-o-000${i}`, assigned: 'u-owner-a' }])) }).createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }).error.code, 'assignment_limit');
  assert.equal(world({ devices: devs(5) }).createEnrolment('u-owner-a', 'fl-a', { role: 'repeater' }).status, 201);
});

test('three reads are open at once on one device and the fourth is not; a read of another device is not counted', () => {
  const w = world();
  for (let i = 0; i < MAX_OPEN_READS; i++) assert.equal(w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: `k${i}` }).status, 202);
  assert.equal(w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k9' }).error.code, 'device_busy');
  assert.equal(w.startRead('u-owner-a', 'dev-6', { operation: 'health.read' }, { idempotency_key: 'k9' }).status, 202);
  // an update is not a read and is not counted
  assert.equal(upd(w, 'u-owner-a', 'dev-1').status, 202);
});

test('a log read names 1 to 200 lines and no other read names any', () => {
  const w = world();
  const ask = (body) => world().startRead('u-owner-a', 'dev-1', body, { idempotency_key: 'k' });
  assert.equal(ask({ operation: 'logs.read', lines: 1 }).status, 202);
  assert.equal(ask({ operation: 'logs.read', lines: LOG_LINES_MAX }).status, 202);
  for (const lines of [0, LOG_LINES_MAX + 1, 1.5, '5', -1, null]) assert.equal(ask({ operation: 'logs.read', lines }).error.code, 'invalid_value', String(lines));
  assert.equal(ask({ operation: 'health.read', lines: 5 }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'diagnostics.read', lines: 5 }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'logs.read' }).body.job.args.lines, 50);
  assert.equal(ask({}).error.code, 'invalid_value');
  assert.equal(ask(undefined).error.code, 'invalid_value');
  void w;
});

test('the device identity is real Ed25519: the binding verifies for its nonce, device id and node key only, and a signed result only as received', () => {
  const k = syntheticKey('new-0001');
  const uid = syntheticUid('new-0001');
  const nonce = nonceFor('peer-a', 'enr-1');
  assert.match(nonce, /^[0-9A-Za-z._-]{1,32}$/);
  assert.notEqual(nonce, nonceFor('peer-a', 'enr-2'));
  assert.notEqual(nonce, nonceFor('peer-b', 'enr-1'));
  assert.match(k.public_hex, /^[0-9a-f]{64}$/);
  assert.match(uid, /^[0-9a-f]{32}$/);
  const sig = signDeviceId(k, uid, nonce);
  assert.match(sig, /^[A-Za-z0-9+/]{86}==$/);
  assert.equal(verifyDeviceId(uid, k.public_hex, nonce, sig), true);
  assert.equal(verifyDeviceId(uid, k.public_hex, nonceFor('peer-a', 'enr-2'), sig), false);
  assert.equal(verifyDeviceId(syntheticUid('new-0002'), k.public_hex, nonce, sig), false);
  assert.equal(verifyDeviceId(uid, syntheticKey('new-0002').public_hex, nonce, sig), false);
  assert.equal(verifyDeviceId(uid, 'zz', nonce, sig), false);
  assert.equal(verifyDeviceId(uid, k.public_hex, nonce, signDeviceId(syntheticKey('new-0002'), uid, nonce)), false);
  const r = signResult(k, 'deployment.get', { state: 'provisioned', deployment_id: 'dep-1' }, 3, 7);
  assert.match(r, /^\{"op":"deployment\.get",.*"usig_boot":3,"usig_seq":7,"usig":"[A-Za-z0-9+/]{86}=="\}$/);
  assert.deepEqual(openSignedResult(r, k.public_hex), { op: 'deployment.get', state: 'provisioned', deployment_id: 'dep-1', usig_boot: 3, usig_seq: 7 });
  assert.equal(openSignedResult(r, syntheticKey('new-0002').public_hex), null);
  assert.equal(openSignedResult(r.replace('dep-1', 'dep-2'), k.public_hex), null);
  assert.equal(openSignedResult(r.replace('{"op"', '{ "op"'), k.public_hex), null);
  assert.equal(openSignedResult(`${r} `, k.public_hex), null);
  assert.equal(openSignedResult(r.replace(/,"usig":"[^"]+"\}$/, '}'), k.public_hex), null);
  // a signature over bytes that are not an object proves nothing usable
  const notObject = (text) => `${text.slice(0, -1)},"usig":"${signResult(k, 'x', {}).slice(-90, -2)}"}`;
  assert.equal(openSignedResult(notObject('[1]'), k.public_hex), null);
  assert.match(fingerprintOf(k.public_hex), /^fp-[0-9a-f]{16}$/);
  // the signed bytes are the firmware's, built here independently: the domain, 0x00, the raw fields, no other separator
  assert.equal(deviceIdMessage(uid, k.public_hex, 'n-1').toString('hex'), Buffer.from('MECON-DEVID-v1', 'ascii').toString('hex') + '00' + uid + k.public_hex + Buffer.from('n-1', 'ascii').toString('hex'));
  assert.equal(resultMessage('{"a":1}').toString('latin1'), 'MECON-UPLINK-v1\u0000result\u0000{"a":1}');
});

test('an enrolment binds the device it was shown and no other: the body, the signature, the fleet, the cable, the role, the record and the known identity are each checked', () => {
  const trial = (b) => { const w = world(); w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }); return w.bindEnrolment('u-owner-a', 'enr-1', typeof b === 'function' ? b(w) : b); };
  const body = (o = {}, dev = {}, label) => (w) => signedBind(w, 'enr-1', label, o, dev);
  assert.equal(trial(body()).status, 200);
  // a display name with spaces and a variant are accepted; no variant is accepted too
  assert.equal(trial(body({}, { hardware: 'Heltec V4.3 OLED', variant: 'heltec_v4_repeater' })).status, 200);
  assert.equal(trial(body({}, { hardware: 'x'.repeat(64), variant: 'a-b.c_d' })).status, 200);
  for (const [b, code] of [
    [body({ connection: { transport: 'wifi' } }), 'invalid_value'], [body({ connection: undefined }), 'invalid_value'], [body({ device: undefined }), 'invalid_value'], [body({ fleet_id: undefined }), 'invalid_value'],
    [body({ binding_nonce: undefined }), 'invalid_value'], [body({ binding_nonce: 'has space' }), 'invalid_value'], [body({ binding_nonce: 'x'.repeat(33) }), 'invalid_value'],
    // the nonce is 128 bits as 32 lowercase hex characters, and nothing shorter or of another alphabet
    [body({ binding_nonce: 'a'.repeat(31) }), 'invalid_value'], [body({ binding_nonce: 'A'.repeat(32) }), 'invalid_value'], [body({ binding_nonce: 'x' }), 'invalid_value'],
    [body({}, { device_uid: 'nope' }), 'invalid_value'], [body({}, { node_key: 'AB'.repeat(32) }), 'invalid_value'], [body({}, { device_id_sig_nonce: 'short' }), 'invalid_value'],
    [body({}, { hardware: '' }), 'invalid_value'], [body({}, { hardware: 'x'.repeat(65) }), 'invalid_value'], [body({}, { hardware: 'a\tb' }), 'invalid_value'], [body({}, { hardware: 'caf\u00e9' }), 'invalid_value'], [body({}, { hardware: 7 }), 'invalid_value'],
    [body({}, { variant: 'has space' }), 'invalid_value'], [body({}, { variant: 'v'.repeat(65) }), 'invalid_value'], [body({}, { variant: '..' }), 'invalid_value'], [body({}, { variant: 7 }), 'invalid_value'], [body({}, { role: 'phone' }), 'invalid_value'], [body({}, { deployment_state: 'weird' }), 'invalid_value'],
    [body({}, { firmware_version: 'v3' }), 'invalid_value'], [body({}, { capabilities: 'x' }), 'invalid_value'], [body({}, { capabilities: [1] }), 'invalid_value'],
    [body({ fleet_id: 'fl-b' }), 'wrong_fleet'],
    [body({ binding_nonce: 'f'.repeat(32) }), 'binding_invalid'], [(w) => signedBind(w, 'enr-2'), 'binding_invalid'],
    [(w) => ({ ...signedBind(w, 'enr-2'), binding_nonce: nonceFor(w.instance, 'enr-1') }), 'binding_invalid'],
    [body({}, { device_uid: syntheticUid('new-0002') }), 'binding_invalid'], [body({}, { node_key: syntheticKey('new-0002').public_hex }), 'binding_invalid'],
    [body({}, { deployment_state: 'provisioned' }), 'already_enrolled'], [body({}, {}, 'dev-1'), 'already_enrolled'], [body({}, {}, 'dev-5'), 'already_enrolled'],
    [body({}, { deployment_state: 'corrupt' }), 'invalid_value'], [body({ connection: { transport: 'ble' } }), 'cable_required'], [body({}, { role: 'repeater' }), 'role_mismatch'],
  ]) assert.equal(trial(b).error?.code, code, String(b));
  // a device bound to another enrolment that is not yet confirmed is known too
  const two = world();
  two.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  two.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal(two.bindEnrolment('u-owner-a', 'enr-1', signedBind(two, 'enr-1')).status, 200);
  assert.equal(two.bindEnrolment('u-owner-a', 'enr-2', signedBind(two, 'enr-2')).error.code, 'already_enrolled');
  // a device is known by its node key and one device id is bound to one key, so a known device id under another node key is refused all the same
  const known = (set) => { const w = world({ devices: { 'dev-3': set } }); w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }); const r = w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1')); return r.error?.code ?? r.status; };
  assert.equal(known({ uid: syntheticUid('new-0001') }), 'already_enrolled');
  assert.equal(known({ uid: syntheticUid('new-0002') }), 200);
  assert.equal(known({ node_key: syntheticKey('new-0001').public_hex }), 'already_enrolled');
  // the order of the refusals: the body, the fleet, the binding, what the device is, the cable, then its role
  assert.equal(trial(body({ fleet_id: 'fl-b', binding_nonce: 'f'.repeat(32) })).error.code, 'wrong_fleet');
  assert.equal(trial(body({ binding_nonce: 'f'.repeat(32) }, { deployment_state: 'provisioned' })).error.code, 'binding_invalid');
  assert.equal(trial(body({ connection: { transport: 'ble' } }, { deployment_state: 'provisioned', role: 'repeater' })).error.code, 'already_enrolled');
  assert.equal(trial(body({ connection: { transport: 'ble' } }, { deployment_state: 'corrupt' })).error.code, 'invalid_value');
  assert.equal(trial(body({ connection: { transport: 'ble' } }, { role: 'repeater' })).error.code, 'cable_required');
  // a refused bind leaves the enrolment open and its nonce unspent
  const o = world();
  o.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal(o.bindEnrolment('u-owner-a', 'enr-1', signedBind(o, 'enr-1', 'new-0001', { connection: { transport: 'ble' } })).error.code, 'cable_required');
  assert.equal(o.enrolments.get('enr-1').state, 'open');
  assert.equal(o.bindEnrolment('u-owner-a', 'enr-1', signedBind(o, 'enr-1')).status, 200);
  // an enrolment is bound once: the same device with the same signed answer gets the same bytes, any other bind is refused
  const w = world();
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const first = w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1'));
  assert.equal(first.status, 200);
  w.now += 60;
  const again = w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1'));
  assert.equal(JSON.stringify(again.body), JSON.stringify(first.body));
  assert.equal(w.audit.length, 2);
  again.body.provisioning.deployment.dak = 'changed';
  assert.notEqual(w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1')).body.provisioning.deployment.dak, 'changed');
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1', 'new-0002')).error.code, 'enrolment_state');
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1', 'new-0001', {}, { firmware_version: '0.3.19' })).error.code, 'enrolment_state');
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', { ...signedBind(w, 'enr-1'), fleet_id: undefined }).error.code, 'enrolment_state');
  // the provisioning is the exact text of the firmware's object, names the node key presented and fits the device
  const p = first.body.provisioning;
  assert.equal(p.deployment_text, JSON.stringify(p.deployment));
  assert.equal(p.deployment.node_public_key, syntheticKey('new-0001').public_hex);
  assert.equal(p.deployment.deployment_id, w.id);
  assert.equal(p.deployment.provision_revision, 1);
  assert.ok(Buffer.byteLength(p.deployment_text) <= PROVISION_MAX_BYTES);
  assert.deepEqual(p.before.map((x) => [x.step, x.kind, x.profile]), [[1, 'broker_profile', 1], [2, 'ca_anchor', 1]]);
  assert.deepEqual(p.deployment.broker_roles, [{ profile: 1, role: 'primary' }]);
  assert.equal(p.expires_at, w.now - 60 + ENROLMENT_TTL_S);
  // the confirmation is verified against the node key bound at the bind
  for (const [b, code] of [
    [readBack(w, 'new-0002'), 'proof_invalid'], [readBack(w, 'new-0001', {}, 'deployment.provision', 'new-0002'), 'proof_invalid'],
    [readBack(w, 'new-0001', { deployment_id: 'dep-other' }), 'proof_invalid'], [readBack(w, 'new-0001', { provision_revision: 2 }), 'proof_invalid'],
    [readBack(w, 'new-0001', { provision_revision: '1' }), 'proof_invalid'], [readBack(w, 'new-0001', { state: 'none' }), 'proof_invalid'],
    [readBack(w, 'new-0001', { node_key: syntheticKey('new-0002').public_hex }), 'proof_invalid'], [readBack(w, 'new-0001', { device_id: syntheticUid('new-0002') }), 'proof_invalid'],
    [readBack(w, 'new-0001', {}, 'deployment.reset'), 'proof_invalid'], [readBack(w, 'new-0002', { device_id: undefined }, 'deployment.get'), 'proof_invalid'],
    [{ outcome: 'provisioned', read_back: 'x'.repeat(4097) }, 'invalid_value'], [{ outcome: 'provisioned' }, 'invalid_value'],
    [{ outcome: 'refused' }, 'invalid_value'], [{ outcome: 'refused', code: 'Bad' }, 'invalid_value'], [{ outcome: 'not_provisioned', deployment_state: 'provisioned' }, 'invalid_value'],
    [{ outcome: 'weird' }, 'invalid_value'], [undefined, 'invalid_value'],
  ]) assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', b).error?.code, code, JSON.stringify(b));
  // a result whose own boot or sequence is not a count is refused, however well it is signed
  const bad = signEnvelope(syntheticKey('new-0001'), 'deployment.provision', { state: 'provisioned', device_id: syntheticUid('new-0001'), node_key: syntheticKey('new-0001').public_hex, deployment_id: w.id, provision_revision: 1 }, { boot: -1, seq: 0 });
  assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'provisioned', read_back: bad }).error.code, 'proof_invalid');
  const badSeq = signEnvelope(syntheticKey('new-0001'), 'deployment.provision', { state: 'provisioned', device_id: syntheticUid('new-0001'), node_key: syntheticKey('new-0001').public_hex, deployment_id: w.id, provision_revision: 1 }, { boot: 0, seq: 'x' });
  assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'provisioned', read_back: badSeq }).error.code, 'proof_invalid');
  assert.equal(w.jobs[0].state, 'dispatched');
  // a deployment.get need not name the device: it carries no device id and no node key
  const { read_back } = readBack(w, 'new-0001', { device_id: undefined, node_key: undefined }, 'deployment.get');
  const done = w.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'provisioned', read_back });
  assert.equal(done.status, 200);
  const d = w.devices[done.body.device_id];
  assert.deepEqual([d.fleet, d.role, d.hardware, d.assigned, d.fingerprint, d.uid, d.node_key, d.provision_revision, d.usig, d.firmware, d.capabilities, d.online],
    ['fl-a', 'companion', 'hw-a', 'u-owner-a', fingerprintOf(syntheticKey('new-0001').public_hex), syntheticUid('new-0001'), syntheticKey('new-0001').public_hex, 1, { boot: 1, seq: 1 }, '0.3.18', ['health.read', 'mqtt.profile.anchor'], true]);
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1')).error.code, 'enrolment_state');
});

test('a device refusal of the provisioning: wrong_device ends the enrolment, any other code is recorded and leaves it bound', () => {
  const w = world();
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1'));
  const r = w.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'refused', code: 'bad_broker_roles' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.state, r.body.device_refusal, r.body.job.state], ['bound', 'bad_broker_roles', 'dispatched']);
  assert.equal(w.audit.at(-1).action, 'enrolment_refused');
  w.auditDown = true;
  assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'refused', code: 'unsupported' }).error.code, 'unavailable');
  assert.equal(w.enrolments.get('enr-1').refusal, 'bad_broker_roles');
  w.auditDown = false;
  const ok = w.confirmEnrolment('u-owner-a', 'enr-1', readBack(w));
  assert.deepEqual([ok.body.state, ok.body.device_refusal], ['completed', null]);
  const v = world();
  v.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  v.bindEnrolment('u-owner-a', 'enr-1', signedBind(v, 'enr-1'));
  const f = v.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'refused', code: 'wrong_device' });
  assert.deepEqual([f.body.state, f.body.job.state, f.body.job.outcome.device_status], ['failed', 'failed', 'wrong_device']);
  assert.equal(Object.keys(v.devices).length, Object.keys(world().devices).length);
  const n = world();
  n.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  n.bindEnrolment('u-owner-a', 'enr-1', signedBind(n, 'enr-1'));
  const c = n.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'not_provisioned', deployment_state: 'corrupt' });
  assert.deepEqual([c.body.state, c.body.job.outcome.device_status], ['failed', 'corrupt']);
});

test('an update is refused for each reason with its own answer, and the first that applies wins', () => {
  const ask = (patch, dev, body) => world(patch).previewOperation('u-owner-a', dev, { operation: 'firmware.update', ...body });
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-3' }).status, 200);
  assert.equal(ask({}, 'dev-1', { release_id: 5 }).error.code, 'invalid_value');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-3', method: 'tftp' }).error.code, 'invalid_value');
  assert.equal(ask({}, 'dev-2', { release_id: 'rel-3', method: 'serial_dfu' }).error.code, 'unsupported');
  assert.equal(ask({}, 'dev-7', { release_id: 'rel-3', method: 'ota' }).error.code, 'unsupported');
  assert.equal(ask({}, 'dev-7', { release_id: 'rel-3' }).error.code, 'not_reachable');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-6' }).error.code, 'release_incompatible');
  assert.equal(ask({ releases: { 'rel-3': { roles: ['repeater'] } } }, 'dev-1', { release_id: 'rel-3' }).error.code, 'release_incompatible');
  assert.equal(ask({}, 'dev-2', { release_id: 'rel-8' }).error.code, 'release_incompatible');
  assert.equal(ask({}, 'dev-2', { release_id: 'rel-8', method: 'ota' }).error.code, 'release_incompatible');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-8', method: 'ota' }).error.code, 'release_incompatible');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-8', method: 'serial_dfu' }).body.change.method, 'serial_dfu');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-3', method: 'serial_dfu' }).body.change.route, 'hold');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-3', method: 'ota' }).body.change.route, 'broker');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-3' }).body.change.method, 'ota');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-5' }).error.code, 'not_enabled');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-9' }).error.code, 'invalid_value');
  assert.equal(ask({ devices: { 'dev-1': { needs_recovery: true } } }, 'dev-1', { release_id: 'rel-4' }).error.code, 'needs_recovery');
  assert.equal(ask({ devices: { 'dev-1': { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } } } }, 'dev-1', { release_id: 'rel-4' }).error.code, 'device_busy');
  assert.equal(ask({ devices: { 'dev-4': { needs_recovery: true } } }, 'dev-4', { release_id: 'rel-6' }).error.code, 'unsupported');
  assert.equal(ask({}, 'dev-1', { release_id: 'rel-4' }).error.code, 'release_not_published');
  assert.equal(ask({ releases: { 'rel-3': { state: 'archived' } } }, 'dev-1', { release_id: 'rel-3' }).error.code, 'release_not_published');
  // the releases offered
  const r = world().listReleases('u-owner-a', { device_id: 'dev-1' });
  assert.deepEqual(r.body.releases.map((x) => x.release_id), ['rel-3', 'rel-5', 'rel-8', 'rel-9']);
  assert.deepEqual(world().listReleases('u-owner-a', { device_id: 'dev-6' }).body.releases.map((x) => x.release_id), ['rel-3', 'rel-5', 'rel-8', 'rel-9']);
  assert.deepEqual(world({ releases: { 'rel-3': { roles: ['repeater'] } } }).listReleases('u-owner-a', { device_id: 'dev-1' }).body.releases.map((x) => x.release_id), ['rel-5', 'rel-8', 'rel-9']);
});

test('an assignment is refused for each reason with its own answer', () => {
  const ask = (patch, dev, body) => world(patch).previewOperation('u-owner-a', dev, body);
  assert.equal(ask({}, 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).status, 200);
  assert.equal(ask({}, 'dev-3', { operation: 'device.assign', user_id: 'u-owner-a' }).status, 200);
  assert.equal(ask({}, 'dev-3', { operation: 'device.assign' }).error.code, 'invalid_value');
  assert.equal(ask({}, 'dev-3', { operation: 'device.assign', user_id: 5 }).error.code, 'invalid_value');
  assert.equal(ask({}, 'dev-3', { operation: 'device.assign', user_id: 'bad id' }).error.code, 'invalid_value');
  assert.equal(ask({}, 'dev-3', { operation: 'device.assign', user_id: 'u-user-3' }).error.code, 'user_not_in_fleet');
  assert.equal(ask({ users: { 'u-user-1': { disabled: true } } }, 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).error.code, 'user_not_in_fleet');
  assert.equal(ask({}, 'dev-1', { operation: 'device.assign', user_id: 'u-user-2' }).error.code, 'device_assigned');
  assert.equal(ask({}, 'dev-1', { operation: 'device.assign', user_id: 'u-user-1' }).error.code, 'device_assigned');
  assert.equal(ask({}, 'dev-6', { operation: 'device.assign', user_id: 'u-user-1' }).error.code, 'unsupported');
  assert.equal(ask({}, 'dev-3', { operation: 'device.unassign' }).error.code, 'not_assigned');
  assert.equal(ask({}, 'dev-1', { operation: 'device.unassign' }).body.change.authorization_revoked_for[0], 'u-user-1');
  assert.equal(ask({}, 'dev-6', { operation: 'device.unassign' }).error.code, 'unsupported');
  assert.equal(ask({ devices: { 'dev-1': { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } } } }, 'dev-1', { operation: 'device.unassign' }).error.code, 'device_busy');
  assert.equal(ask({ devices: { 'dev-3': { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } } } }, 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).error.code, 'device_busy');
  assert.equal(ask({}, 'dev-3', { operation: 'device.factory_reset' }).error.code, 'invalid_value');
  assert.equal(ask({}, 'dev-3', { operation: 'device.reboot' }).error.code, 'unsupported');
  assert.equal(ask({}, 'dev-3', undefined).error.code, 'invalid_value');
  // the confirmation token is bound to the preview, the caller, the operation and what it names
  const w = world();
  const a = w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).body;
  const b = w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-2' }).body;
  assert.notEqual(a.confirm_token, b.confirm_token);
  assert.equal(w.applyPreview('u-owner-a', a.preview_id, { idempotency_key: 'k', confirm_token: b.confirm_token }).error.code, 'confirmation_invalid');
  assert.equal(w.applyPreview('u-owner-a', a.preview_id, { idempotency_key: 'k', confirm_token: a.confirm_token }).status, 202);
  assert.equal(w.devices['dev-3'].assigned, 'u-user-1');
});

test('the order of an apply: authorization, then the replay of a key, then the preview, then the confirmation', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  const p = w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).body;
  const ok = w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token });
  assert.equal(ok.status, 202);
  // the same key again after the preview was used and the device changed: the first answer, not stale and not consumed
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).status, 200);
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k' }).status, 200);
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k2', confirm_token: p.confirm_token }).error.code, 'preview_consumed');
  // expired before stale before the confirmation
  const q = w.previewOperation('u-owner-a', 'dev-6', { operation: 'firmware.update', release_id: 'rel-3' }).body;
  w.bump('dev-6');
  assert.equal(w.applyPreview('u-owner-a', q.preview_id, { idempotency_key: 'k3' }).error.code, 'stale_preview');
  w.now += PREVIEW_TTL_S;
  assert.equal(w.applyPreview('u-owner-a', q.preview_id, { idempotency_key: 'k3' }).error.code, 'preview_expired');
  // an unsupported device before anything of the preview
  const r = w.previewOperation('u-owner-a', 'dev-6', { operation: 'firmware.update', release_id: 'rel-3' }).body;
  w.devices['dev-6'].capabilities = [];
  assert.equal(w.applyPreview('u-owner-a', r.preview_id, { idempotency_key: 'k4' }).error.code, 'unsupported');
  // a consumed preview is not found by another account and is a stranger's
  assert.equal(w.applyPreview('u-owner-a2', p.preview_id, { idempotency_key: 'k5', confirm_token: p.confirm_token }).error.code, 'preview_not_found');
  assert.equal(w.applyPreview('u-owner-a', 'prv-999', { idempotency_key: 'k5' }).error.code, 'preview_not_found');
  // no key at all
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, {}).error.code, 'bad_request');
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: '' }).error.code, 'bad_request');
  assert.equal(w.applyPreview('u-owner-a', p.preview_id).error.code, 'bad_request');
});

test('a read job is the creator\'s: its result is theirs while they hold the right and withheld after; nobody else reads it', () => {
  const w = world();
  const j = w.startRead('u-user-1', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  w.deliver(j);
  w.deviceEvent(j, { kind: 'result', data: { kind: 'health', battery_pct: 50 } });
  assert.deepEqual(w.getJob('u-user-1', j).body.result, { kind: 'health', battery_pct: 50 });
  assert.equal(w.getJob('u-owner-a', j).status, 404);
  w.devices['dev-1'].assigned = null;
  const after = w.getJob('u-user-1', j).body;
  assert.equal(after.result, null);
  assert.equal(after.result_withheld, true);
  assert.equal(after.state, 'succeeded');
  // an update's own result is the owner's, and an enrolment job has none to withhold
  const e = world();
  e.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal('result' in e.getJob('u-owner-a', 'job-1').body, false);
  // a result of the wrong kind is ignored, the right kind is kept
  const w2 = world();
  const j2 = w2.startRead('u-owner-a', 'dev-1', { operation: 'diagnostics.read' }, { idempotency_key: 'k' }).body.job.id;
  w2.deliver(j2);
  assert.equal(w2.deviceEvent(j2, { kind: 'result', data: { kind: 'health' } }).reason, 'wrong_result');
  assert.equal(w2.deviceEvent(j2, { kind: 'result', data: { kind: 'logs' } }).reason, 'wrong_result');
  assert.equal(w2.deviceEvent(j2, { kind: 'result', data: { kind: 'diagnostics', counters: { a: 1 } } }).applied, true);
});

test('only the peer that accepted a job delivers it, and a job is delivered once, at any peer', () => {
  const a = new Backend({ ...mergeWorld(WORLD, {}), instance: 'peer-a' });
  const b = new Backend({ ...mergeWorld(WORLD, {}), instance: 'peer-b' });
  const id = a.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  assert.equal(b.deliver(id).reason, 'not_owner');
  assert.equal(b.deviceEvent(id, { kind: 'open' }).reason, 'not_owner');
  assert.equal(b.getJob('u-owner-a', id).status, 404);
  assert.equal(a.deliver(id).delivered, true);
  assert.equal(a.deliver(id).reason, 'already_sent');
  assert.equal(a.jobs[0].deliveries, 1);
  assert.equal(a.jobs[0].peer_id, 'peer-a');
  // a device held by another peer is not delivered to by this one
  a.devices['dev-2'].connection_peer = 'peer-b';
  const id2 = a.startRead('u-owner-a', 'dev-2', { operation: 'health.read' }, { idempotency_key: 'k2' }).body.job.id;
  assert.equal(a.deliver(id2).reason, 'no_connection');
});

test('for a concurrent pair of assignments the winner is the federation fold\'s winner, at both peers and in either order of arrival', () => {
  for (const order of [0, 1]) {
    const mk = (n) => new Backend({ ...mergeWorld(WORLD, {}), instance: n });
    const [a, b] = [mk('peer-a'), mk('peer-b')];
    for (const [x, u] of [[a, 'u-user-1'], [b, 'u-user-2']]) {
      const p = x.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: u }).body;
      assert.equal(x.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).status, 202);
    }
    for (const ev of order ? [b.events[0]] : [a.events[0]]) (order ? a : b).receive(ev);
    for (const ev of order ? [a.events[0]] : [b.events[0]]) (order ? b : a).receive(ev);
    const fed = fold([toFederationEvent(a.events[0], a.id), toFederationEvent(b.events[0], a.id)], new Map(Object.entries(KINDS)));
    const winner = fed.state.get('assignment/dev-3').event;
    for (const p of [a, b]) {
      assert.equal(p.applied.get('dev-3'), `${winner.lamport}@${winner.origin}:${winner.origin_seq}`);
      assert.equal(p.devices['dev-3'].assigned, winner.data.user_id);
    }
    // the later stamp wins, and an equal lamport goes to the higher instance id
    assert.equal(a.devices['dev-3'].assigned, 'u-user-2');
  }
  const mk = (n) => new Backend({ ...mergeWorld(WORLD, {}), instance: n });
  const [a, b] = [mk('peer-a'), mk('peer-b')];
  for (const [x, u] of [[a, 'u-user-1'], [b, 'u-user-2']]) {
    const p = x.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: u }).body;
    x.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token });
  }
  // a put received twice changes nothing, one of the peer's own changes nothing, and one for a device a peer does not know changes nothing
  assert.equal(a.receive(a.events[0]).received, false);
  assert.equal(a.receive(b.events[0]).received, true);
  assert.equal(a.receive(b.events[0]).received, false);
  const c = mk('peer-c');
  delete c.devices['dev-3'];
  assert.deepEqual(c.receive(a.events[0]), { received: true, applied: false, reason: 'unknown_device' });
  // an older put does not win over a newer one and does not change the revision
  const d = mk('peer-d');
  d.lamport = 10;
  const p = d.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-4' }).body;
  d.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token });
  const rev = d.revOf('dev-3');
  assert.equal(d.receive(a.events[0]).applied, false);
  assert.equal(d.devices['dev-3'].assigned, 'u-user-4');
  assert.equal(d.revOf('dev-3'), rev);
  // a received put moves the clock past it, so what the peer sends next is stamped after
  const e = mk('peer-e');
  e.receive({ kind: 'assignment', entity: 'dev-3', stamp: '7@peer-b:4', data: { device_id: 'dev-3', fleet_id: 'fl-a', user_id: 'u-user-1' } });
  const q = e.previewOperation('u-owner-a', 'dev-6', { operation: 'firmware.update', release_id: 'rel-3' }).body;
  e.applyPreview('u-owner-a', q.preview_id, { idempotency_key: 'k', confirm_token: q.confirm_token });
  const un = e.previewOperation('u-owner-a', 'dev-3', { operation: 'device.unassign' }).body;
  e.applyPreview('u-owner-a', un.preview_id, { idempotency_key: 'k2', confirm_token: un.confirm_token });
  assert.equal(e.events[0].stamp, '8@peer-e:1');
  assert.equal(stampOf(e.events[0].stamp).origin_seq, 1);
});

test('the sweep of expired and abandoned jobs reports what it did and does nothing twice', () => {
  const w = world();
  w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k1' });
  const sent = w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k2' }).body.job.id;
  w.deliver(sent);
  w.now += READ_TTL_S;
  assert.deepEqual(w.sweepJobs(), { expired: 1, abandoned: 0 });
  assert.deepEqual(w.sweepJobs(), { expired: 0, abandoned: 0 });
  w.now += ABANDON_S;
  assert.deepEqual(w.sweepJobs(), { expired: 0, abandoned: 1 });
  assert.deepEqual(w.sweepJobs(), { expired: 0, abandoned: 0 });
  assert.equal(w.audit.filter((e) => e.action === 'job_expired').length, 1);
});

test('what a device reported is in no audit entry, no event, no preview and no error, whatever the cases plant', () => {
  const w = world();
  const j = w.startRead('u-owner-a', 'dev-1', { operation: 'logs.read', lines: 3 }, { idempotency_key: 'k' }).body.job.id;
  w.deliver(j);
  w.deviceEvent(j, { kind: 'result', data: { kind: 'logs', lines: ['PLANTED-LINE-ZZ9'] } });
  assert.deepEqual(w.invariants(['PLANTED-LINE-ZZ9']), []);
  assert.ok(JSON.stringify(w.getJob('u-owner-a', j).body).includes('PLANTED-LINE-ZZ9'));
  w.audit.push({ id: 'aud-99', at: 0, actor_id: 'x', action: 'job_requested', note: 'PLANTED-LINE-ZZ9', request_id: 'req-99' });
  assert.ok(w.invariants(['PLANTED-LINE-ZZ9']).length > 0);
});

test('the invariants hold of a correct world and fail of a broken one', () => {
  const w = world();
  assert.deepEqual(w.invariants([]), []);
  const j = w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  const job = w.jobs.find((x) => x.id === j);
  const broken = (edit, re) => { const x = world(); const id = x.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id; edit(x, x.jobs.find((y) => y.id === id)); const m = x.invariants([]); assert.ok(m.some((s) => re.test(s)), `${re}: ${JSON.stringify(m)}`); };
  broken((x, y) => { y.history.push('running'); y.state = 'running'; y.history.push('accepted'); }, /moved from/);
  broken((x, y) => { y.expires_at = y.created_at + JOB_TTL_S + 1; }, /outlives/);
  broken((x, y) => { y.state = 'succeeded'; y.history.push('dispatched', 'succeeded'); y.outcome = { reason: 'expiry' }; }, /ended succeeded for the reason/);
  broken((x, y) => { y.peer_id = 'peer-z'; }, /did not accept it/);
  broken((x, y) => { y.deliveries = 2; }, /delivered 2 times/);
  broken((x) => { x.devices['dev-1'].update = { job_id: 'job-1' }; }, /disagrees with its jobs about an open update/);
  broken((x) => { for (let i = 0; i < 6; i++) x.devices[`dev-x${i}`] = { ...x.devices['dev-3'], assigned: 'u-user-1' }; }, /more than 5 devices/);
  broken((x) => { x.audit.push({ id: 'aud-9', at: 0, actor_id: 'a', action: 'made_up', request_id: 'req-9' }); }, /not in the contract/);
  broken((x) => { const u1 = upd(x, 'u-owner-a', 'dev-6'); x.jobs.find((y) => y.id === u1.body.job.id).state = 'accepted'; x.devices['dev-6'].update = null; x.jobs.push({ ...x.jobs.at(-1), id: 'job-90', state: 'running', history: ['accepted', 'dispatched', 'running'] }); }, /updates open|disagrees/);
  void job;
});

// ---- a random walk of operations: whatever order a caller and a device act in, the invariants hold after every step
const rng = (seed) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; };
test('a random walk of operations never breaks an invariant, and every job it makes ends in a state of the contract', () => {
  const actors = ['u-owner-a', 'u-owner-a2', 'u-user-1', 'u-user-2', 'u-user-4', 'u-admin', 'u-outsider', 'u-owner-b', null];
  const devices = ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-6', 'dev-7', 'dev-8', 'dev-5'];
  const kinds = ['open', 'result', 'failed', 'refused', 'unknown', 'cancelled', 'phase', 'hello', 'needs_recovery', 'bogus'];
  let steps = 0;
  const seenStates = new Set();
  const seenOutcomes = new Set();
  for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
    const previews = [];
    let n = 0;
    for (let i = 0; i < 120; i++) {
      const actor = pick(actors);
      const dev = pick(devices);
      const roll = r();
      if (roll < 0.14) {
        const body = pick([{ operation: 'firmware.update', release_id: pick(['rel-3', 'rel-4', 'rel-5', 'rel-8', 'rel-9', 'rel-6']), ...(r() < 0.3 ? { method: pick(['ota', 'serial_dfu']) } : {}) }, { operation: 'device.assign', user_id: pick(['u-user-1', 'u-user-2', 'u-user-4', 'u-owner-a']) }, { operation: 'device.unassign' },
          { operation: 'config.apply', changes: [pick([{ key: 'tx', value: 20 }, { key: 'af', value: 8 }, { key: 'name', value: 'Walk node' }, { key: 'tx', value: 'x' }, { key: 'lat', value: 1.5 }, { key: 'radio.fem.rxgain', value: true }])] }, { operation: 'region.set', changes: [{ key: 'region.default', value: pick(['north', null]) }] }, { operation: 'power.saving', changes: [{ key: 'power.saving.set', value: pick([true, false]) }] }, { operation: 'device.reboot' }]);
        const p = w.previewOperation(actor, dev, body);
        if (p.status === 200) previews.push({ actor, ...p.body });
      } else if (roll < 0.28 && previews.length) {
        const p = pick(previews);
        w.applyPreview(r() < 0.8 ? p.actor : actor, p.preview_id, { idempotency_key: `k${n++ % 7}`, ...(r() < 0.9 ? { confirm_token: p.confirm_token } : {}) });
      } else if (roll < 0.40) w.startRead(actor, dev, { operation: pick(['health.read', 'diagnostics.read', 'logs.read']) }, { idempotency_key: `r${n++ % 9}` });
      else if (roll < 0.48 && w.jobs.length) w.cancelJob(pick(actors), pick(w.jobs).id);
      else if (roll < 0.60 && w.jobs.length) w.deliver(pick(w.jobs).id);
      else if (roll < 0.78 && w.jobs.length) {
        const kind = pick(kinds);
        const job = pick(w.jobs);
        const signed = () => signResult(syntheticKey(r() < 0.8 ? job.device_id ?? 'dev-1' : 'dev-1'), job.operation, { job_id: r() < 0.8 ? job.id : 'job-99', results: Object.fromEntries((job.args?.changes ?? [{ key: 'tx' }]).map((ch) => [ch.key, pick([{ ok: true }, { ok: true }, { ok: false, error: 'remote-limited' }, {}])])) });
        const ev = kind === 'phase' ? { kind, phase: pick(UPDATE_PHASES), percent: Math.floor(r() * 100) } : kind === 'hello' ? { kind, firmware_version: pick(['0.3.20', '0.3.21', '0.3.99']) } : kind === 'result' ? (job.config && r() < 0.7 ? { kind, signed: signed() } : { kind, data: { kind: pick(['health', 'diagnostics', 'logs', 'identity']) } }) : { kind };
        w.deviceEvent(job.id, ev);
      } else if (roll < 0.84) w.now += pick([1, 59, 300, 601, 3600, 86400, JOB_TTL_S]);
      else if (roll < 0.86) w.deviceHello(dev, { firmware_version: pick(['0.3.20', '0.3.21']) });
      else if (roll < 0.88) { const key = pick(['tx', 'lat', 'wifi.profile.1.pwd']); w.deviceReport(dev, { [key]: { tx: 18, lat: Number(`5.${String(devices.indexOf(dev) + 1).repeat(7)}`), 'wifi.profile.1.pwd': `PLANTED-WALK-SECRET-${dev}` }[key] }); const c = w.getConfiguration(actor, dev); if (c.status === 200) assert.deepEqual(w.configurationProblems(dev, c.body), [], `seed ${seed} step ${i} configuration`); }
      else if (roll < 0.94) {
        const en = w.createEnrolment(actor, 'fl-a', { role: pick(['companion', 'repeater']), ...(r() < 0.3 ? { assign_to: pick(['u-user-1', 'u-user-4']) } : {}) });
        if (en.status === 201) {
          const label = `new-${String(n++).padStart(4, '0')}`;
          const b = w.bindEnrolment(r() < 0.8 ? actor : pick(actors), en.body.enrolment_id, signedBind(w, en.body.enrolment_id, label, {}, { role: en.body.role }));
          if (b.status === 200) w.confirmEnrolment(actor, en.body.enrolment_id, readBack(w, label));
        }
      } else if (roll < 0.97) w.sweepJobs();
      else if (roll < 0.99) w.devices[dev].online = r() < 0.5;
      else w.auditDown = !w.auditDown;
      steps++;
      const bad = w.invariants([]);
      assert.deepEqual(bad, [], `seed ${seed} step ${i}`);
      for (const j of w.jobs) { seenStates.add(j.state); for (const ch of j.config?.changes ?? []) seenOutcomes.add(ch.outcome); }
    }
  }
  assert.ok(steps >= 4800);
  for (const s of ['accepted', 'dispatched', 'running', 'succeeded', 'failed', 'expired', 'cancelled']) assert.ok(seenStates.has(s), `the walk never reached ${s}`);
  for (const o of ['pending', 'refused', 'unknown']) assert.ok(seenOutcomes.has(o), `the walk never showed a change ${o}`);
});

// ---- what a job does at each edge: the phases, the progress, the cancel, the sweep, the right at delivery
const running = (w, dev = 'dev-1', method) => {
  const r = upd(w, 'u-owner-a', dev, 'rel-3', method);
  const id = r.body.job.id;
  assert.equal(w.deliver(id).delivered, true);
  return id;
};

test('a progress report rises, stays a whole percentage up to 100, and a phase is reported once and in order', () => {
  const w = world();
  const id = running(w);
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'offered' }).applied, true);
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'offered' }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring', percent: 0 }).applied, true);
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring', percent: 0 }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring', percent: 50.5 }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring', percent: 101 }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring', percent: '60' }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring' }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'transferring', percent: 100 }).applied, true);
  assert.equal(w.getJob('u-owner-a', id).body.update.percent, 100);
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'rebooting', percent: 7 }).applied, true);
  assert.equal(w.getJob('u-owner-a', id).body.update.percent, 7);
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'warp' }).reason, 'out_of_order');
  assert.equal(w.deviceEvent(id, { kind: 'phase', phase: 'queued' }).reason, 'out_of_order');
  // a phase on a read job is of the wrong kind, and a result on an update is too
  const r = world();
  const rid = r.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  r.deliver(rid);
  assert.equal(r.deviceEvent(rid, { kind: 'phase', phase: 'offered' }).reason, 'wrong_result');
  assert.equal(r.deviceEvent(rid, { kind: 'hello', firmware_version: '0.3.21' }).reason, 'wrong_result');
  assert.equal(r.deviceEvent(rid, { kind: 'needs_recovery' }).reason, 'wrong_result');
  const u = world();
  const uid = running(u);
  assert.equal(u.deviceEvent(uid, { kind: 'result', data: { kind: 'health' } }).reason, 'wrong_result');
  // an update by OTA has no fetching and no ready
  assert.equal(u.deviceEvent(uid, { kind: 'phase', phase: 'ready' }).reason, 'out_of_order');
  assert.equal(u.deviceEvent(uid, { kind: 'phase', phase: 'fetching' }).reason, 'out_of_order');
  // the device is not told it is writing before it is; a hello with no reboot is out of order
  assert.equal(u.deviceEvent(uid, { kind: 'hello', firmware_version: '0.3.21' }).reason, 'out_of_order');
});

test('an update can be cancelled in each phase before the device writes and in none after, and a cancel is recorded, not made', () => {
  assert.deepEqual(CANCELLABLE_PHASES, ['queued', 'offered', 'fetching', 'ready']);
  for (const phase of UPDATE_PHASES) {
    const w = world();
    const id = running(w, 'dev-1', 'serial_dfu');
    for (const ph of UPDATE_PHASES.slice(1, UPDATE_PHASES.indexOf(phase) + 1)) w.deviceEvent(id, { kind: 'phase', phase: ph });
    const r = w.cancelJob('u-owner-a', id);
    if (CANCELLABLE_PHASES.includes(phase)) {
      assert.equal(r.status, 202, phase);
      assert.equal(r.body.state, w.jobs[0].state);
      assert.equal(r.body.cancel_requested_at, w.now);
      assert.equal(w.deviceEvent(id, { kind: 'cancelled' }).state, 'cancelled');
    } else assert.equal(r.error.code, 'not_cancellable', phase);
  }
  // before the device is dispatched: at once, and the device is free again
  const w = world();
  const id = upd(w).body.job.id;
  const r = w.cancelJob('u-owner-a', id);
  assert.equal(r.status, 200);
  assert.equal(r.body.state, 'cancelled');
  assert.equal(w.devices['dev-1'].update, null);
  assert.equal(w.cancelJob('u-owner-a', id).error.code, 'not_cancellable');
  // an update that has expired is not cancellable, even before anyone swept it
  const x = world();
  const xid = upd(x).body.job.id;
  x.now += JOB_TTL_S;
  assert.equal(x.cancelJob('u-owner-a', xid).error.code, 'not_cancellable');
  const y = world();
  const yid = y.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  y.now += READ_TTL_S;
  assert.equal(y.listJobs('u-owner-a').body.jobs[0].state, 'expired');
  assert.equal(y.cancelJob('u-owner-a', yid).error.code, 'not_cancellable');
});

test('a job is delivered only to a device that is online and held, and delivery sweeps what has expired first', () => {
  const w = world();
  const id = w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  w.now += READ_TTL_S;
  assert.equal(w.deliver(id).reason, 'expired');
  const e = world();
  e.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal(e.deliver('job-1').reason, 'not_deliverable');
  assert.equal(e.deliver('job-9').reason, 'not_owner');
  assert.equal(e.deviceEvent('job-9', { kind: 'open' }).reason, 'not_owner');
  const o = world({ devices: { 'dev-1': { online: false } } });
  const oid = o.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  assert.equal(o.deliver(oid).reason, 'no_connection');
  o.devices['dev-1'].online = true;
  o.devices['dev-1'].connection_peer = 'peer-b';
  assert.equal(o.deliver(oid).reason, 'no_connection');
  o.devices['dev-1'].connection_peer = 'peer-a';
  assert.equal(o.deliver(oid).delivered, true);
});

test('the caller\'s right is checked again at delivery: a lost role, a disabled account and a device moved to another fleet refuse the job, and an assignment step is not stopped by it', () => {
  const lose = (edit) => { const w = world(); const id = upd(w).body.job.id; edit(w); return [w, id]; };
  let [w, id] = lose((x) => { x.fleets['fl-a'].owners = []; x.fleets['fl-a'].members.push('u-owner-a'); });
  assert.equal(w.deliver(id).reason, 'authority');
  assert.equal(w.getJob('u-owner-a', id).body.state, 'refused');
  assert.equal(w.devices['dev-1'].update, null);
  assert.equal(w.audit.at(-1).action, 'job_refused');
  [w, id] = lose((x) => { x.users['u-owner-a'].disabled = true; });
  assert.equal(w.deliver(id).reason, 'authority');
  [w, id] = lose((x) => { x.devices['dev-1'].fleet = 'fl-b'; });
  assert.equal(w.deliver(id).reason, 'authority');
  [w, id] = lose(() => {});
  assert.equal(w.deliver(id).delivered, true);
  // an assignment step goes out although the right that made it is gone, and its job is the owner's for seven days
  const a = world();
  const p = a.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).body;
  const j = a.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).body.job;
  assert.equal(j.expires_at, a.now + JOB_TTL_S);
  a.fleets['fl-a'].owners = [];
  assert.equal(a.deliver(j.id).delivered, true);
  const u = world();
  const q = u.previewOperation('u-owner-a', 'dev-1', { operation: 'device.unassign' }).body;
  const uj = u.applyPreview('u-owner-a', q.preview_id, { idempotency_key: 'k', confirm_token: q.confirm_token }).body.job;
  assert.equal(uj.expires_at, u.now + JOB_TTL_S);
  assert.equal(uj.operation, 'device.unassign');
  assert.deepEqual(uj.args, { user_id: 'u-user-1' });
  const p2 = u.previewOperation('u-owner-a', 'dev-6', { operation: 'firmware.update', release_id: 'rel-3' }).body;
  assert.equal(u.applyPreview('u-owner-a', p2.preview_id, { idempotency_key: 'k2', confirm_token: p2.confirm_token }).body.job.expires_at, u.now + JOB_TTL_S);
});

test('reads in flight count against the bound, expired ones do not, and a read of another device is not counted', () => {
  const w = world();
  const ids = [0, 1, 2].map((i) => w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: `k${i}` }).body.job.id);
  assert.equal(w.deliver(ids[0]).delivered, true);
  w.deviceEvent(ids[1], { kind: 'open' });
  w.deliver(ids[1]);
  w.deviceEvent(ids[1], { kind: 'open' });
  assert.equal(w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k3' }).error.code, 'device_busy');
  w.now += READ_TTL_S;
  assert.equal(w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k4' }).status, 202, 'the one that expired is not open any more, the two that were sent still are');
  assert.equal(w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k5' }).error.code, 'device_busy');
  assert.equal(w.getJob('u-owner-a', ids[2]).body.state, 'expired');
});

test('an enrolment asks for an account by its id and for the right fields, and the owner is the default assignee of whoever opens it', () => {
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 5 }).error.code, 'invalid_value');
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: null }).error.code, 'invalid_value');
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', undefined).error.code, 'invalid_value');
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'repeater' }).body.enrolee_id, 'u-owner-a');
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  assert.equal(w.createEnrolment('u-owner-a2', 'fl-a', { role: 'companion' }).body.enrolee_id, 'u-owner-a2');
  assert.equal(w.createEnrolment('u-owner-a2', 'fl-a', { role: 'repeater' }).body.enrolee_id, 'u-owner-a2');
  assert.equal(w.createEnrolment('u-owner-a2', 'fl-a', { role: 'companion', assign_to: 'u-owner-a' }).body.enrolee_id, 'u-owner-a');
  // the account a bind comes from must still be in the fleet, and the confirmation must name the device that was bound
  const e = world();
  e.createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'u-user-4' });
  e.fleets['fl-a'].members = [];
  assert.equal(e.bindEnrolment('u-user-4', 'enr-1', signedBind(e, 'enr-1')).status, 404);
  e.fleets['fl-a'].members = ['u-user-4'];
  assert.equal(e.bindEnrolment('u-user-4', 'enr-1', signedBind(e, 'enr-1')).status, 200);
  e.fleets['fl-a'].members = [];
  assert.equal(e.confirmEnrolment('u-user-4', 'enr-1', readBack(e)).status, 404);
  e.fleets['fl-a'].members = ['u-user-4'];
  assert.equal(e.confirmEnrolment('u-user-4', 'enr-1', readBack(e, 'new-0009')).error.code, 'proof_invalid');
  assert.equal(e.confirmEnrolment('u-user-4', 'enr-1', { deployment_state: 'none' }).error.code, 'invalid_value');
  assert.equal(e.confirmEnrolment('u-user-4', 'enr-1', readBack(e)).status, 200);
  // an enrolment cannot be completed by the account that opened it for another
  const f = world();
  f.createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'u-user-4' });
  assert.equal(f.bindEnrolment('u-owner-a', 'enr-1', signedBind(f, 'enr-1')).status, 404);
  assert.equal(f.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'not_provisioned', deployment_state: 'none' }).status, 404);
  // an enrolment that was not bound cannot be confirmed
  assert.equal(f.confirmEnrolment('u-user-4', 'enr-1', { outcome: 'not_provisioned', deployment_state: 'none' }).error.code, 'enrolment_state');
});

test('a device marked as needing recovery says hello and is free, and a hello of a device that is not known records nothing', () => {
  const w = world({ devices: { 'dev-1': { needs_recovery: true } } });
  assert.equal(w.deviceHello('dev-1', { firmware_version: '0.3.30' }).recorded, true);
  assert.equal(w.devices['dev-1'].needs_recovery, false);
  assert.equal(w.devices['dev-1'].firmware, '0.3.30');
  assert.equal(w.revOf('dev-1'), 1);
  assert.equal(w.audit.at(-1).action, 'recovery_cleared');
  assert.equal(w.deviceHello('dev-nobody', { firmware_version: '0.3.30' }).recorded, false);
  const off = world({ devices: { 'dev-8': { online: false } } });
  off.deviceHello('dev-8', { firmware_version: '0.3.20' });
  assert.equal(off.devices['dev-8'].online, true);
  assert.equal(off.audit.length, 0);
});

test('the invariants name an update left open twice and a succeeded update the device did not confirm', () => {
  const w = world();
  const id = running(w);
  w.deviceEvent(id, { kind: 'phase', phase: 'rebooting' });
  w.deviceEvent(id, { kind: 'hello', firmware_version: '0.3.21' });
  assert.deepEqual(w.invariants([]), []);
  w.devices['dev-1'].firmware = '0.3.20';
  assert.ok(w.invariants([]).some((m) => /did not confirm the version of its succeeded update/.test(m)));
  const x = world();
  const a = upd(x).body.job;
  x.jobs.push({ ...x.jobs[0], id: 'job-90', state: 'accepted' });
  assert.ok(x.invariants([]).some((m) => /2 updates open/.test(m)), JSON.stringify(x.invariants([])));
  void a;
});

test('the coverage of the cases: each thing the cases must show is named when it is missing', () => {
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const c of f.cases) replayCase(c, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  const gap = (edit, re) => { const g = fresh(); edit(g); const m = coverageGaps(g); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  gap((g) => g.cited.delete('dm-session'), /no case exercises the rule dm-session/);
  gap((g) => g.seen.codes.delete('proof_invalid'), /no case asserts the error code proof_invalid/);
  gap((g) => g.seen.ops.delete('listJobs'), /no case calls listJobs/);
  gap((g) => g.seen.statuses.delete('applyPreview:202'), /applyPreview declares 202 and no case produces it/);
  gap((g) => g.seen.states.delete('refused'), /no case shows a job in the state refused/);
  gap((g) => g.seen.phases.delete('needs_recovery'), /no case shows an update in the phase needs_recovery/);
  gap((g) => g.seen.phases.delete('queued'), /no case shows an update in the phase queued/);
  gap((g) => g.seen.reasons.delete('agent_reported'), /no case shows a job ended for the reason agent_reported/);
  gap((g) => g.seen.actions.delete('recovery_cleared'), /no case writes the audit action recovery_cleared/);
  gap((g) => g.seen.featureStates.delete('not_enabled'), /no case shows a feature as not_enabled/);
  gap((g) => g.seen.featureStates.delete('available'), /no case shows a feature as available/);
  gap((g) => g.seen.availability.delete('unsupported'), /no case shows an operation as unsupported/);
  gap((g) => g.seen.availability.delete('available'), /no case shows an operation as available/);
  for (const r of ['not_owner', 'no_connection', 'no_route', 'already_sent', 'expired', 'terminal', 'authority', 'superseded']) gap((g) => g.seen.deliveries.delete(r), new RegExp(`delivery refusal ${r}`));
  for (const r of ['terminal', 'not_dispatched', 'wrong_result', 'out_of_order', 'unknown_event', 'not_requested', 'not_owner', 'unsigned', 'no_boot_evidence']) gap((g) => g.seen.ignored.delete(r), new RegExp(`ignored answer ${r}`));
  for (const v of ['valid', 'unchanged', 'invalid', 'unsupported']) gap((g) => g.seen.validity.delete(v), new RegExp(`previews a change that is ${v}`));
  for (const o of ['pending', 'applied', 'refused', 'unknown']) gap((g) => g.seen.outcomes.delete(o), new RegExp(`shows a change ${o}`));
  for (const p of ['requested', 'rebooting', 'confirmed', 'not_confirmed']) gap((g) => g.seen.reboot.delete(p), new RegExp(`shows a reboot ${p}`));
  gap((g) => g.seen.actions.delete('config_requested'), /no case writes the audit action config_requested/);
  gap((g) => g.seen.statuses.delete('getConfiguration:403'), /getConfiguration declares 403 and no case produces it/);
  for (const k of ['open', 'result', 'failed', 'refused', 'unknown', 'cancelled', 'phase', 'hello', 'needs_recovery']) gap((g) => g.seen.events.delete(k), new RegExp(`device event of the kind ${k}`));
  for (const k of ['events', 'jobs', 'audit', 'previews']) gap((g) => g.seen.peeks.delete(k), new RegExp(`reads the ${k}`));
  gap((g) => { g.planted.length = 0; }, /no literal a device reported is planted/);
});

test('the replay checks every provisioning a bind hands out, and an answer a case says is repeated byte for byte', () => {
  const orig = Backend.prototype.provisioningFor;
  const run = (patch, re) => {
    Backend.prototype.provisioningFor = function provisioningFor(en) { return patch(orig.call(this, en)); };
    try {
      const m = replayCase(findCase(doc('enrol'), 'enr-01'), buildContext());
      assert.ok(m.some((x) => re.test(x)), JSON.stringify(m.slice(0, 2)));
    } finally { Backend.prototype.provisioningFor = orig; }
  };
  run((p) => ({ ...p, deployment_text: `${p.deployment_text} ` }), /not the exact text/);
  run((p) => ({ ...p, deployment_text: JSON.stringify({ ...p.deployment, dak: '0'.repeat(64) }) }), /not the exact text/);
  run((p) => { const deployment = { ...p.deployment, node_public_key: '0'.repeat(64) }; return { ...p, deployment, deployment_text: JSON.stringify(deployment) }; }, /another node key/);
  run((p) => { const deployment = { ...p.deployment, authority_set: 'y'.repeat(4096) }; return { ...p, deployment, deployment_text: JSON.stringify(deployment) }; }, /larger than 4096 bytes/);
  // the steps and roles: broker_roles naming a profile no step writes, and a Wi-Fi step the Backend never issues. The replay
  // checks the bind's answer itself ("(bind): …"), not only through the reference's invariant ("the provisioning of …"),
  // so a Backend that does not check itself is still caught.
  run((p) => { const deployment = { ...p.deployment, broker_roles: [...p.deployment.broker_roles, { ...(p.deployment.broker_roles[0] ?? {}), profile: 9 }] }; return { ...p, deployment, deployment_text: JSON.stringify(deployment) }; }, /\(bind\): broker_roles names profile 9, which no step writes/);
  run((p) => ({ ...p, before: [...p.before, { step: p.before.length + 1, kind: 'wifi_profile', profile: 0, ssid: 'x', pwd: 'y' }] }), /\(bind\): step \d+ is a wifi_profile, which the Backend does not issue/);
  // the reference's own invariant refuses a provisioning that would not fit the device
  Backend.prototype.provisioningFor = function provisioningFor(en) { const p = orig.call(this, en); const deployment = { ...p.deployment, authority_set: 'y'.repeat(4096) }; return { ...p, deployment, deployment_text: JSON.stringify(deployment) }; };
  try {
    const w = world();
    w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
    w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1'));
    assert.ok(w.invariants([]).some((m) => /larger than the firmware takes/.test(m)));
  } finally { Backend.prototype.provisioningFor = orig; }
  const c = clone(findCase(doc('enrol'), 'enr-18'));
  const step = c.steps.find((x) => x.expect?.same_body_as);
  step.expect.same_body_as = 2;
  assert.ok(replayCase(c, buildContext()).some((m) => /not byte for byte the answer of step 2/.test(m)));
});

test('the replay checks every answer and every audit entry against its schema, and an event against the federation contract', () => {
  const stub = (name, re, caseFile, id) => {
    const ctx = buildContext();
    const orig = ctx.check[name];
    ctx.check[name] = Object.assign(() => false, { errors: [{ message: 'stub' }] });
    const m = replayCase(findCase(doc(caseFile), id), ctx);
    ctx.check[name] = orig;
    assert.ok(m.some((x) => re.test(x)), `${name}: ${JSON.stringify(m.slice(0, 2))}`);
  };
  stub('Error', /error body/, 'access', 'acc-01');
  stub('AuditEntry', /does not match AuditEntry/, 'assign', 'asg-01');
  stub('AuditStandalone', /does not match schemas\/audit-entry/, 'audit', 'aud-01');
  stub('FederationAssignment', /does not match the assignment entity/, 'assign', 'asg-01');
  for (const [name, file, id] of [['Capabilities', 'discovery', 'cap-01'], ['DeviceView', 'access', 'acc-04'], ['ReleaseList', 'update', 'upd-02'], ['EnrolmentResult', 'enrol', 'enr-01'], ['EnrolmentState', 'enrol', 'enr-26'], ['AccountList', 'fleets', 'fac-01'], ['BindResult', 'enrol', 'enr-01'], ['Preview', 'assign', 'asg-01'], ['AppliedChange', 'assign', 'asg-01'], ['FleetPreview', 'health', 'hlt-08'], ['ReadResult', 'reads', 'rd-01'], ['Job', 'reads', 'rd-01'], ['JobList', 'jobs', 'job-01'], ['AuditPage', 'audit', 'aud-01']]) stub(name, /answer does not match/, file, id);
  for (const [name, file, id] of [['CreateEnrolmentRequest', 'enrol', 'enr-01'], ['BindRequest', 'enrol', 'enr-01'], ['ConfirmRequest', 'enrol', 'enr-01'], ['PreviewRequest', 'assign', 'asg-01'], ['FleetPreviewRequest', 'health', 'hlt-08'], ['ApplyRequest', 'assign', 'asg-01'], ['StartReadRequest', 'reads', 'rd-01']]) stub(name, /request body does not match/, file, id);
  // the device list, the device map and the feature map a case may assert
  const ctx = buildContext();
  const c = clone(findCase(doc('discovery'), 'cap-01'));
  c.steps[0].expect.device_ids = ['dev-1'];
  assert.ok(replayCase(c, ctx).some((m) => /devices \[/.test(m)));
  const d = clone(findCase(doc('discovery'), 'cap-01'));
  d.steps[0].expect.devices['dev-1'].principals = ['assigned_user'];
  assert.ok(replayCase(d, buildContext()).some((m) => /device dev-1 is/.test(m)));
  const e = clone(findCase(doc('discovery'), 'cap-01'));
  e.steps[0].expect.features.downgrade.state = 'available';
  assert.ok(replayCase(e, buildContext()).some((m) => /feature downgrade is/.test(m)));
  const f = clone(findCase(doc('jobs'), 'job-07'));
  f.steps.find((s) => s.expect?.retryable === true).expect.retryable = false;
  assert.ok(replayCase(f, buildContext()).some((m) => /retryable/.test(m)));
  const g = clone(findCase(doc('access'), 'acc-01'));
  g.steps[0].expect.status = 401;
  g.steps[0].expect.code = 'forbidden';
  assert.ok(replayCase(g, buildContext()).some((m) => /error unauthenticated, expected forbidden/.test(m)));
  const h = clone(findCase(doc('access'), 'acc-01'));
  h.steps[0].expect = { status: 200 };
  assert.ok(replayCase(h, buildContext()).some((m) => /status 401, expected 200/.test(m)));
  const k = clone(findCase(doc('enrol'), 'enr-01'));
  k.steps[0].expect.code = 'forbidden';
  assert.ok(replayCase(k, buildContext()).some((m) => /expected error forbidden, got 201/.test(m)));
  const n = clone(findCase(doc('enrol'), 'enr-01'));
  n.steps[0].expect.status = 202;
  assert.ok(replayCase(n, buildContext()).some((m) => /status 201, expected 202/.test(m)));
  const o = clone(findCase(doc('enrol'), 'enr-01'));
  o.steps[0].do = 'jobs';
  assert.ok(replayCase(o, buildContext()).some((m) => /is not declared for listJobs/.test(m) || /status 200/.test(m)));
});

test('the replay refuses a request to an operation the document does not hold, and a fixture mark that is not a fixture the document references', () => {
  const ctx = buildContext();
  delete ctx.ops.getCapabilities;
  assert.ok(replayCase(findCase(doc('discovery'), 'cap-01'), ctx).some((m) => /is not in the document/.test(m)));
  const ctx2 = buildContext();
  ctx2.ops.getCapabilities.statuses = [401];
  assert.ok(replayCase(findCase(doc('discovery'), 'cap-01'), ctx2).some((m) => /is not declared for getCapabilities/.test(m)));
  const ctx3 = buildContext();
  const rs = replayCase(findCase(doc('discovery'), 'cap-01'), ctx3);
  assert.deepEqual(rs, []);
  assert.ok('capabilities' in ctx3.fixtures);
});

test('survivors of the first mutation run: each edge the first tests left open', () => {
  // a device enrolled here is held by this peer
  const w = world();
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1'));
  const done = w.confirmEnrolment('u-owner-a', 'enr-1', readBack(w));
  assert.equal(done.body.device_id, 'dev-101');
  const rj = w.startRead('u-owner-a', 'dev-101', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  assert.equal(w.deliver(rj).delivered, true);
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-2', signedBind(w, 'enr-2', 'new-0002')).body.device_id, 'dev-102');
  // one key, one read: another device is another read
  const r = world();
  assert.equal(r.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).status, 202);
  assert.equal(r.startRead('u-owner-a', 'dev-6', { operation: 'health.read' }, { idempotency_key: 'k' }).error.code, 'idempotency_conflict');
  // an open update is not a read
  const u = world();
  upd(u);
  for (let i = 0; i < MAX_OPEN_READS; i++) assert.equal(u.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: `k${i}` }).status, 202);
  // every end of an update frees the device, and a change of the device changes its revision
  for (const [kind, ev] of [['failed', { kind: 'failed' }], ['refused', { kind: 'refused' }], ['unknown', { kind: 'unknown' }]]) {
    const x = world();
    const id = running(x);
    const rev = x.revOf('dev-1');
    x.deviceEvent(id, ev);
    assert.equal(x.devices['dev-1'].update, null, kind);
    assert.equal(x.revOf('dev-1'), rev + 1, kind);
    assert.equal(x.getJob('u-owner-a', id).body.state, kind);
  }
  const ab = world();
  const abid = running(ab);
  const rev = ab.revOf('dev-1');
  ab.now += ABANDON_S;
  ab.sweepJobs();
  assert.equal(ab.devices['dev-1'].update.phase, 'unknown', 'the device stays busy: the Backend does not know what it did');
  assert.equal(ab.revOf('dev-1'), rev + 1);
  assert.equal(ab.getJob('u-owner-a', abid).body.update.phase, 'unknown');
  assert.equal(ab.previewOperation('u-owner-a', 'dev-1', { operation: 'firmware.update', release_id: 'rel-3' }).error.code, 'device_busy');
  ab.deviceHello('dev-1', { firmware_version: '0.3.20' });
  assert.equal(ab.devices['dev-1'].update, null);
  // a failed assignment step says so
  const f = world();
  const p = f.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).body;
  const fj = f.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).body.job.id;
  f.deliver(fj);
  f.deviceEvent(fj, { kind: 'failed' });
  assert.equal(f.devices['dev-3'].identity_sync, 'failed');
  // a device that moved to another fleet of the same owner is not delivered to
  const m = world({ fleets: { 'fl-b': { owners: ['u-owner-a', 'u-owner-b'] } } });
  const mid = upd(m).body.job.id;
  m.devices['dev-1'].fleet = 'fl-b';
  assert.equal(m.deliver(mid).reason, 'authority');
  // progress is reported only in the transfer
  const g = world();
  const gid = running(g);
  g.deviceEvent(gid, { kind: 'phase', phase: 'offered' });
  assert.equal(g.deviceEvent(gid, { kind: 'phase', phase: 'offered', percent: 5 }).reason, 'out_of_order');
  // a cancel after dispatch is audited, and the history of a job is the states it was in
  const c = world();
  const cid = running(c);
  c.cancelJob('u-owner-a', cid);
  assert.equal(c.audit.at(-1).action, 'job_cancelled');
  assert.deepEqual(c.jobs[0].history, ['accepted', 'dispatched']);
  c.deviceEvent(cid, { kind: 'cancelled' });
  assert.deepEqual(c.jobs[0].history, ['accepted', 'dispatched', 'cancelled']);
  // the audit of a fleet holds that fleet's entries only; the revision counts every change
  const a = world();
  a.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' });
  a.startRead('u-owner-b', 'dev-5', { operation: 'health.read' }, { idempotency_key: 'k' });
  assert.equal(a.readAudit('u-owner-a', { fleet_id: 'fl-a' }).body.entries.length, 1);
  assert.equal(a.readAudit('u-owner-b', { fleet_id: 'fl-b' }).body.entries.length, 1);
  const b = world();
  b.bump('dev-1');
  b.bump('dev-1');
  assert.equal(b.revOf('dev-1'), 2);
  // what a device reported is searched for in the events and in the previews too
  const s = world();
  s.events.push({ kind: 'assignment', entity: 'x', stamp: '1@a:1', data: { note: 'PLANTED-X' } });
  assert.ok(s.invariants(['PLANTED-X']).length > 0);
  const t = world();
  const tp = t.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).body;
  t.previews.get(tp.preview_id).note = 'PLANTED-Y';
  assert.ok(t.invariants(['PLANTED-Y']).length > 0);
  // the replay names an error that carries what a device reported, and a reference invariant that breaks
  const e1 = buildContext();
  e1.planted.push('device assigned');
  assert.ok(replayCase(findCase(doc('assign'), 'asg-02'), e1).some((m) => /an audit page or an error/.test(m)));
  const e2 = buildContext();
  e2.planted.push('job_requested');
  assert.ok(replayCase(findCase(doc('reads'), 'rd-04'), e2).some((m) => /a device-reported literal is in the audit/.test(m)));
});

test('survivors of the review run: a Repeater is not counted, an open is a report, and a hello does not free a device that is being updated', () => {
  const full = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`dev-o${i}`, { ...WORLD.devices['dev-3'], fingerprint: `fp-o-000${i}`, assigned: 'u-owner-a' }]));
  const w = world({ devices: full });
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'repeater' });
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1', 'new-0001', {}, { role: 'repeater', capabilities: [] })).status, 200);
  assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', readBack(w)).status, 200);
  // an open reported at 3000 seconds keeps the job for another 3600
  const r = world();
  const id = r.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  r.deliver(id);
  r.now += 3000;
  r.deviceEvent(id, { kind: 'open' });
  r.now += 3000;
  assert.deepEqual(r.sweepJobs(), { expired: 0, abandoned: 0 });
  r.now += 600;
  assert.deepEqual(r.sweepJobs(), { expired: 0, abandoned: 1 });
  // a device that says hello while it is being updated is not free of it
  const u = world();
  running(u);
  u.deviceHello('dev-1', { firmware_version: '0.3.20' });
  assert.notEqual(u.devices['dev-1'].update, null);
  assert.equal(u.previewOperation('u-owner-a', 'dev-1', { operation: 'firmware.update', release_id: 'rel-3' }).error.code, 'device_busy');
});

// ---- the validator refuses what it must
test('the validator refuses a case that proves nothing, and a case that cites nothing it exercises', () => {
  refuses((read, write) => { const f = read('cases/access.json'); delete f.cases[0].steps[0].expect; write('cases/access.json', f); }, /a request with no expectation/, 'no expectation');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].steps.push({ do: 'tick', seconds: 1 }); write('cases/access.json', f); }, /does not end on an assertion/, 'ends on an action');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].rules = ['dm-nothing']; write('cases/access.json', f); }, /cites a rule that does not exist/, 'a rule that does not exist');
  refuses((read, write) => { const f = read('cases/reads.json'); f.cases = f.cases.filter((c) => c.id !== 'rd-06'); write('cases/reads.json', f); }, /no case exercises the rule dm-read-bound/, 'an unexercised rule');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].steps[0].expect.status = 200; write('cases/access.json', f); }, /status 401, expected 200/, 'a wrong status');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[1].steps[0].expect.code = 'forbidden'; write('cases/access.json', f); }, /error not_found, expected forbidden/, 'a wrong code');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[3].steps[5].expect.body.assigned_user_id = 'u-nobody'; write('cases/access.json', f); }, /expected/, 'a wrong body');
  refuses((read, write) => { const f = read('cases/jobs.json'); delete findCase(f, 'job-02').steps[1].expect; write('cases/jobs.json', f); }, /a delivery that asserts nothing/, 'a delivery that asserts nothing');
  refuses((read, write) => { const f = read('cases/jobs.json'); findCase(f, 'job-02').steps[1].expect.reason = 'expired'; write('cases/jobs.json', f); }, /expected/, 'a wrong delivery');
  refuses((read, write) => { const f = read('cases/reads.json'); delete findCase(f, 'rd-08').steps[1].expect; write('cases/reads.json', f); }, /an event that asserts nothing/, 'an event that asserts nothing');
  refuses((read, write) => { const f = read('cases/reads.json'); findCase(f, 'rd-08').steps[1].expect.reason = 'terminal'; write('cases/reads.json', f); }, /expected/, 'a wrong event answer');
  refuses((read, write) => { const f = read('cases/update.json'); delete findCase(f, 'upd-15').steps[4].expect; write('cases/update.json', f); }, /a sweep that asserts nothing/, 'a sweep that asserts nothing');
  refuses((read, write) => { const f = read('cases/update.json'); findCase(f, 'upd-15').steps[4].expect.expired = 4; write('cases/update.json', f); }, /expected/, 'a wrong sweep');
  refuses((read, write) => { const f = read('cases/assign.json'); delete findCase(f, 'asg-01').steps[1].expect; write('cases/assign.json', f); }, /a peek that asserts nothing/, 'a peek that asserts nothing');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-01').steps[1].expect.count = 9; write('cases/assign.json', f); }, /jobs, expected 9/, 'a wrong peek count');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-01').steps.at(-2).expect.items[0].kind = 'setting'; write('cases/assign.json', f); }, /events\[0\]/, 'a wrong peek item');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-08').steps[4].expect.delivered = 3; write('cases/assign.json', f); }, /expected/, 'a wrong sync');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-08').steps[4].to = 'peer-z'; write('cases/assign.json', f); }, /unknown peer/, 'an unknown peer');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-08').steps[0].peer = 'peer-z'; write('cases/assign.json', f); }, /is not in the case/, 'a step at a peer that is not there');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-05').steps[1].op = 'explode'; write('cases/assign.json', f); }, /unknown world action/, 'an unknown world action');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-01').steps[1].what = 'weather'; write('cases/assign.json', f); }, /unknown peek/, 'an unknown peek');
  refuses((read, write) => { const f = read('cases/assign.json'); findCase(f, 'asg-01').steps[0].do = 'fly'; write('cases/assign.json', f); }, /cases\/assign\.json:/, 'a step the schema does not know');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[3].steps[0].do = 'device'; f.cases[3].steps[0].actor = 'u-user-4'; delete f.cases[3].steps[0].schema_invalid; f.cases[3].steps[2].schema_invalid = true; write('cases/access.json', f); }, /schema_invalid/, 'a request marked invalid that the schema accepts');
  refuses((read, write) => { const f = read('cases/enrol.json'); delete findCase(f, 'enr-04').steps[5].schema_invalid; write('cases/enrol.json', f); }, /request body does not match CreateEnrolmentRequest/, 'a request body the schema refuses');
  refuses((read, write) => { const f = read('cases/audit.json'); findCase(f, 'aud-01').steps.at(-1).schema_invalid = true; write('cases/audit.json', f); }, /schema_invalid on a step with no request body/, 'schema_invalid on a step with no body');
  refuses((read, write) => { const f = read('cases/enrol.json'); findCase(f, 'enr-01').steps[0].expect.body.job.id = 'job-9'; write('cases/enrol.json', f); }, /expected/, 'an answer that is not what the case says');
});

test('the validator refuses a case that is claimed to cover what it does not', () => {
  refuses((read, write) => { for (const n of ['access', 'enrol', 'assign', 'update', 'reads', 'jobs', 'discovery', 'audit']) { const f = read(`cases/${n}.json`); for (const c of f.cases) for (const s of c.steps) if (s.expect?.code === 'proof_invalid') s.expect.code = 'invalid_value'; write(`cases/${n}.json`, f); } }, /expected|no case asserts the error code proof_invalid/, 'an error code no case asserts');
  refuses((read, write) => { const f = read('cases/update.json'); f.cases = f.cases.filter((c) => c.id !== 'upd-09'); write('cases/update.json', f); }, /no case shows an update in the phase needs_recovery/, 'a recovery no case shows');
  refuses((read, write) => { const f = read('cases/update.json'); f.cases = f.cases.filter((c) => c.id !== 'upd-09'); write('cases/update.json', f); }, /no case shows a job ended for the reason agent_reported/, 'a reason no case shows');
  refuses((read, write) => { const f = read('cases/update.json'); f.cases = f.cases.filter((c) => !['upd-09', 'upd-17'].includes(c.id)); write('cases/update.json', f); }, /no case writes the audit action recovery_flagged/, 'an audit action no case writes');
  refuses((read, write) => { const f = read('cases/reads.json'); f.cases = f.cases.filter((c) => c.id !== 'rd-08'); write('cases/reads.json', f); }, /no case asserts the ignored answer (wrong_result|unknown_event|not_dispatched)/, 'ignored answers no case shows');
});

test('a draft bump of the document needs no change to the other files, and an answer of another version is refused', () => {
  const bumped = withCopy((read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace(/version: 1\.0\.0-draft\.\d+/, 'version: 1.0.0-draft.999')); });
  assert.equal(bumped.failures, 0, bumped.messages);
  const orig = Backend.prototype.capabilities;
  Backend.prototype.capabilities = function capabilities(...a) { const r = orig.apply(this, a); return r.body ? { ...r, body: { ...r.body, contract: 'mecon-device-management/1.0.0-draft.1' } } : r; };
  try {
    const m = replayCase(findCase(doc('discovery'), 'cap-01'), buildContext());
    assert.ok(m.some((x) => /the answer names mecon-device-management\/1\.0\.0-draft\.1, the document is/.test(x)), JSON.stringify(m.slice(0, 2)));
  } finally { Backend.prototype.capabilities = orig; }
});

test('the validator refuses a document that differs from the reference', () => {
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replace('version: 1.0.0-', 'version: 2.0.0-')), /is not of the reference's major 1/, 'another major version');
  refuses(yaml((t) => t.replace('enum: [bad_request, unauthenticated, forbidden, not_found,', 'enum: [bad_request, unauthenticated, not_found,')), /Error codes differ/, 'error codes');
  refuses(yaml((t) => t.replace('enum: [accepted, dispatched, running, succeeded, failed, refused, cancelled, expired, unknown]', 'enum: [accepted, dispatched, running, succeeded, failed, refused, cancelled, expired]')), /job states differ/, 'job states');
  refuses(yaml((t) => t.replace('enum: [assigned_user, enrolee, fleet_owner, instance_admin]', 'enum: [assigned_user, enrolee, fleet_owner]')), /principals differ/, 'principals');
  refuses(yaml((t) => t.replace('enum: [ota, serial_dfu]', 'enum: [ota]')), /update methods differ/, 'methods');
  refuses(yaml((t) => t.replace('enum: [health.read, diagnostics.read, logs.read]', 'enum: [health.read, diagnostics.read]')), /reads differ/, 'reads');
  refuses(yaml((t) => t.replace('maximum: 900 }', 'maximum: 901 }')), /longer than its default lifetime/, 'a longer enrolment');
  refuses(yaml((t) => t.replace('maximum: 200 }', 'maximum: 201 }')), /log bound differs/, 'the log bound');
  refuses(yaml((t) => t.replace('maximum: 200, default: 50 }', 'maximum: 500, default: 50 }')), /page bounds of an inventory differ/, 'the page bound');
  refuses(yaml((t) => t.replace('maximum: 200, default: 50 }', 'maximum: 200, default: 20 }')), /page bounds of an inventory differ/, 'the page default');
  refuses(yaml((t) => t.replace('minimum: 1, maximum: 200, default: 50 }', 'minimum: 0, maximum: 200, default: 50 }')), /page bounds of an inventory differ/, 'the page minimum');
  refuses(yaml((t) => t.replace(/(    InventoryItem:[\s\S]*?)device_rev: \{ type: integer, minimum: 0 \}/, '$1device_rev: { type: integer, minimum: 1 }')), /inventory item's device_rev is not the device view's/, 'an item that is not the device view');
  refuses(yaml((t) => t.replace('enum: [enrolment_created,', 'enum: [enrolment_made,')), /audit actions differ/, 'audit actions');
  refuses(yaml((t) => t.replace('enum: [enrolment, assignment,', 'enum: [enrol, assignment,')), /features differ/, 'features');
  refuses(yaml((t) => t.replace('enum: [available, not_enabled, unsupported]', 'enum: [available, unsupported]')), /feature states differ/, 'feature states');
  refuses(yaml((t) => t.replace('enum: [open, bound, completed, failed, cancelled, expired]', 'enum: [open, bound, completed, failed, cancelled]')), /enrolment states differ/, 'enrolment states');
  refuses(yaml((t) => t.replace('enum: [device_final, agent_reported,', 'enum: [device_final,')), /outcome reasons differ/, 'reasons');
  refuses(yaml((t) => t.replace('enum: [queued, offered, fetching, ready,', 'enum: [queued, offered, ready,')), /update phases differ/, 'phases');
  refuses(yaml((t) => t.replace('enum: [enrolment.create, enrolment.complete,', 'enum: [enrolment.complete,')), /operations differ/, 'operations');
  refuses(yaml((t) => t.replace('enum: [device.enrol, device.assign,', 'enum: [device.assign,')), /job operations differ/, 'job operations');
  refuses(yaml((t) => t.replace("        '401': { $ref: '#/components/responses/Unauthenticated' }\n        '404': { $ref: '#/components/responses/NotFound' }\n\n  /devices/{device_id}:", "        '404': { $ref: '#/components/responses/NotFound' }\n\n  /devices/{device_id}:")), /no 401 declared/, 'no 401');
  refuses(yaml((t) => t.replace("        '503': { $ref: '#/components/responses/Unavailable' }\n\n  /enrolments:", "\n  /enrolments:")), /declares|createEnrolment/, 'a status no longer declared is a status that a case produces undeclared');
  refuses(yaml((t) => `${t}\n`.replace("'422': { $ref: '#/components/responses/Unprocessable' }\n        '501'", "'422': { $ref: '#/components/responses/Unprocessable' }\n        '418': { $ref: '#/components/responses/Unprocessable' }\n        '501'")), /declares 418 and no case produces it/, 'a declared status no case produces');
});

test('the validator refuses a profile that differs from the reference', () => {
  const prof = (edit) => (read, write) => { const p = read('profile.json'); edit(p); write('profile.json', p); };
  refuses(prof((p) => { p.version = '2'; }), /profile\.json version/, 'version');
  refuses(prof((p) => { p.principals.push('x'); }), /principals differ/, 'principals');
  refuses(prof((p) => { p.job_states.pop(); }), /job_states differ/, 'job states');
  refuses(prof((p) => { p.transitions.running.push('accepted'); }), /transitions differ/, 'transitions');
  refuses(prof((p) => { p.outcome_reasons.failed.pop(); }), /outcome_reasons differ/, 'reasons');
  refuses(prof((p) => { p.update_phases.pop(); }), /update_phases differ/, 'phases');
  refuses(prof((p) => { p.cancellable_phases.push('transferring'); }), /cancellable_phases differ/, 'cancellable phases');
  refuses(prof((p) => { delete p.errors.not_found; }), /errors differ/, 'errors');
  refuses(prof((p) => { p.parameters.job_ttl_s = 1; }), /parameters differ/, 'parameters');
  refuses(prof((p) => { p.audit_actions.pop(); }), /audit_actions differ/, 'audit actions');
  refuses(prof((p) => { p.terminal_states.pop(); }), /terminal_states differ/, 'terminal states');
  refuses(prof((p) => { p.job_operations.pop(); }), /job_operations differ/, 'job operations');
  refuses(prof((p) => { p.update_methods.pop(); }), /update_methods differ/, 'methods');
  refuses(prof((p) => { p.update_final_phases.pop(); }), /update_final_phases differ/, 'final phases');
  refuses(prof((p) => { p.enrolment_states.pop(); }), /enrolment_states differ/, 'enrolment states');
  refuses(prof((p) => { p.features.pop(); }), /features differ/, 'features');
  refuses(prof((p) => { p.feature_states.pop(); }), /feature_states differ/, 'feature states');
  refuses(prof((p) => { p.operations.pop(); }), /another number of operations/, 'operations');
  refuses(prof((p) => { p.system_operations[0].job_operation = 'firmware.update'; }), /system_operations differ from the reference/, 'a system operation that makes another job');
  refuses(prof((p) => { p.operations.find((o) => o.operation === 'firmware.update').allow.push('assigned_user'); }), /allowlist: profile\.json: firmware\.update: assigned_user is wider than the documents allow/, 'a widened operation');
  refuses(prof((p) => { p.operations.find((o) => o.operation === 'firmware.update').kind = 'direct'; }), /differs from the reference/, 'a kind');
  refuses(prof((p) => { delete p.operations.find((o) => o.operation === 'health.read').capability; }), /differs from the reference|names the capability/, 'a capability');
  refuses(prof((p) => { p.operations.find((o) => o.operation === 'logs.read').operation = 'logs.tail'; }), /lacks the operation logs\.read/, 'an operation renamed');
  refuses(prof((p) => { p.builds_on.x = 'nowhere/v1'; }), /is not a contract directory/, 'a contract that is not there');
  refuses(prof((p) => { p.rules.push({ ...p.rules[0] }); }), /rule id repeats/, 'a repeated rule');
  refuses(prof((p) => { p.decisions[0].rules = ['dm-nothing']; }), /cites a rule that does not exist/, 'a decision citing nothing');
  refuses(prof((p) => { p.rules.push({ id: 'dm-extra', text: 'A rule the README does not state and no case exercises.' }); }), /README\.md does not state the rule dm-extra/, 'a rule the README omits');
  refuses(prof((p) => { p.decisions.push({ id: 'dc-extra', by: 'the coder', decision: 'A decision the README does not state.', rules: ['dm-session'] }); }), /README\.md does not state the decision dc-extra/, 'a decision the README omits');
  const choice = (question, options, recommendation) => (p) => { p.open_choices.push({ id: 'oc-extra', question, options, recommendation }); };
  refuses(prof(choice('A question the README does not state?', ['Who may ask for what', 'Who may ask for what'], 'Who may ask for what')), /does not state the open choice oc-extra/, 'an open choice the README omits');
  refuses(prof(choice('Who may ask for what', ['An option the README does not state', 'Who may ask for what'], 'Who may ask for what')), /does not state the open choice oc-extra/, 'an option the README omits');
  refuses(prof(choice('Who may ask for what', ['Who may ask for what', 'Who may ask for what'], 'A recommendation the README does not state')), /does not state the open choice oc-extra/, 'a recommendation the README omits');
  refuses(prof((p) => { p.decided.push({ id: 'dd-x', date: '2026-12-03', question: 'A question?', answer: 'Yes', effect: 'none', by: 'owner' }); }), /does not state the decision dd-x/, 'a decision the README omits with its answer');
  refuses(prof((p) => { delete p.rules; }), /does not match profile\.schema\.json/, 'a profile that is not the schema');
});

test('the validator refuses an example, a fixture and a README that is not what it must be', () => {
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.invalid.audit_with_a_version = f.audit_entry; write('fixtures/examples.json', f); }, /the schema must refuse audit_with_a_version/, 'an invalid example the schema accepts');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.invalid.audit_with_a_version = f.audit_entry; write('fixtures/examples.json', f); }, /the document's AuditEntry must refuse audit_with_a_version/, 'an invalid example the document accepts');
  refuses((read, write) => { const f = read('cases/enrol.json'); delete findCase(f, 'enr-01').steps[0].expect.fixture; write('cases/enrol.json', f); }, /no case produces the fixture enrolment-open/, 'a fixture no case produces');
  refuses((read, write) => { const f = read('cases/enrol.json'); findCase(f, 'enr-01').steps[0].expect.fixture = 'ghost'; write('cases/enrol.json', f); }, /a case produces the fixture ghost/, 'a fixture the document does not reference');
  refuses((read, write) => { const f = read('fixtures/examples.json'); delete f.audit_entry.actor_id; write('fixtures/examples.json', f); }, /does not match both audit schemas/, 'a golden entry the schema refuses');
  refuses((read, write) => { const f = read('fixtures/examples.json'); delete f.audit_entry_assignment.request_id; write('fixtures/examples.json', f); }, /does not match both audit schemas/, 'a second golden entry the schema refuses');
  refuses((read, write) => { const f = read('fixtures/capabilities.json'); f.caller.is_admin = 'yes'; write('fixtures/capabilities.json', f); }, /fixtures\/capabilities\.json does not match the schema/, 'a fixture the schema refuses');
  refuses((read, write) => { const f = read('fixtures/capabilities.json'); f.caller.user_id = 'u-other'; write('fixtures/capabilities.json', f); }, /is not the body the case produces/, 'a fixture that is not what a case produces');
  refuses((read, write, dir) => { rmSync(join(dir, 'fixtures/device.json')); }, /which does not exist/, 'a fixture that is gone');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'fixtures/orphan.json'), '{}\n'); }, /fixture not referenced by any operation: orphan\.json/, 'a fixture nobody references');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replaceAll('`dm-session`', 'dm-session')); }, /does not state the rule dm-session/, 'a README that omits a rule');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('`fixtures/device.json`', 'fixtures/device.json')); }, /does not reference fixtures\/device\.json/, 'a README that omits a file');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('`dc-placement`', 'dc-placement')); }, /does not state the decision dc-placement/, 'a README that omits a decision');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('## Open choices for the owner', '## Choices')); }, /no "Open choices for the owner" section/, 'a README with no open choices section');
  refuses((read, write) => { const f = read('cases/world.json'); f.contract = 'mecon-device-management/9'; write('cases/world.json', f); }, /cases\/world\.json names/, 'a world of another contract');
  refuses((read, write) => { const f = read('cases/access.json'); f.contract = 'mecon-device-management/9'; write('cases/access.json', f); }, /cases\/access\.json names/, 'a case file of another contract');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].id = 'acc-02'; write('cases/access.json', f); }, /id repeats/, 'a case id used twice');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].extra = 1; write('cases/access.json', f); }, /cases\/access\.json:/, 'a case file the schema refuses');
});

test('the validator refuses a private name, an issue number, a reserved-host breach and a token, in each file it scans', () => {
  // the names are written in pieces so that this file carries none of them
  const j = (...parts) => parts.join('');
  const names = { a: j('dei', 'mos'), b: j('F', '2'), c: j('os', 'lo'), d: j('/Us', 'ers/someone/x'), e: j('v3', 'test'), f: j('mecon', '.cloud'), g: j('aar', 'hus'), h: j('bil', 'bo'), i: j('no', 'madic'), k: j('e', 'dc'), l: j('wio', 'test') };
  const cases = [
    ['README.md', `the ${names.a} Backend`, /private name/], ['README.md', `see ${j('#', '123')} for it`, /issue-style number/], ['README.md', 'host example.com here', /host name that is not reserved/], ['README.md', 'Authorization: Bearer abcdefghijkl', /literal token/],
    ['README.md', `on ${names.b} only`, /private name/], ['README.md', `the board ${names.c}`, /private name/], ['README.md', `at ${names.d}`, /private name/], ['README.md', `a ${names.e} board`, /private name/], ['README.md', names.f, /private name/],
  ];
  for (const [file, add, re] of cases) refuses((read, write, dir) => { writeFileSync(join(dir, file), `${readFileSync(join(dir, file), 'utf8')}\n${add}\n`); }, re, `${add} in ${file}`);
  refuses((read, write) => { const p = read('profile.json'); p.status += ` see ${j('#', '5')}`; write('profile.json', p); }, /profile\.json: contains an issue-style number/, 'a number in the profile');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'openapi.yaml'), `${readFileSync(join(dir, 'openapi.yaml'), 'utf8')}\n# see ${names.g}\n`); }, /openapi\.yaml: contains a private name/, 'a name in the document');
  refuses((read, write) => { const f = read('cases/world.json'); f.note += ` ${names.h}`; write('cases/world.json', f); }, /cases\/world\.json: contains a private name/, 'a name in the world');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.note += ` ${names.i}`; write('fixtures/examples.json', f); }, /fixtures\/examples\.json: contains a private name/, 'a name in the examples');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].title += ` ${names.k}`; write('cases/access.json', f); }, /cases\/access\.json: contains a private name/, 'a name in a case file');
  refuses((read, write) => { const f = read('cases/access.json'); f.cases[0].title += ` ${names.l}`; write('cases/access.json', f); }, /private name/, 'a board in a case file');
});

test('no choice is open; twelve questions are decided by the owner (five on 3 December, six on 6 December: the lifecycle\'s two, a Companion\'s position, the Console, its confirmation and the live log; one on 8 December: a reassignment is an unassignment, then an offer), and the readings of the fleet reads, the configuration and the lifecycle are the coder\'s and say so, and the README says so', () => {
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.equal(profile.open_choices.length, 0);
  assert.equal(profile.decided.length, 53);
  const owner = profile.decided.filter((d) => d.by === 'owner');
  const coder = profile.decided.filter((d) => d.by === 'coder');
  assert.equal(owner.length, 14);
  assert.equal(coder.length, 39);
  // the confirmation of every console line is open with the owner: it is no decided row, and no owner-attributed decision states it as decided
  assert.ok(!profile.decided.some((d) => d.by === 'coder' && /console-confirm|confirm-every-line/.test(d.id)));
  assert.match(profile.decisions.find((d) => d.id === 'dc-console-signed-cli-run').decision, /a line runs as soon as it is sent, with no confirmation step, and is still audited/);
  for (const d of owner) { assert.match(d.date, /^2026-(12-0[368]|12-10|11-19)$/); assert.ok(d.effect.startsWith(`Decided by the owner, ${d.date}`)); }
  // The three answered on 6 December carry the option's own words, quoted, and name the later draft they shape.
  const later = owner.filter((d) => d.date === '2026-12-06');
  assert.deepEqual(later.map((d) => [d.id, d.answer]), [['dd-lifecycle-co-owners', 'Co-owners, previewed'], ['dd-console-cli-run', 'Any line via cli.run'], ['dd-live-log-owner-only', 'Fleet Owner only'], ['dd-console-runs-when-sent', 'Runs when sent'], ['dd-config-location-narrow', 'Repeater only'], ['dd-revoked-key-new-only', 'New key only']]);
  // Each carries exactly the option's text as it was shown, and nothing of the coder's in the owner's sentence: a coder's reading follows, marked as such.
  const shown = {
    'dd-lifecycle-co-owners': 'Any co-owner of the device\'s fleet, each act previewed, confirmed and audited. An Instance Admin acts only through disabling an account in the Admin API.',
    'dd-console-cli-run': 'Any console line, sent as the firmware\'s signed cli.run once that ships, under the firmware\'s own privilege table.',
    'dd-live-log-owner-only': 'The Fleet Owner only. It shows the device\'s own log lines, with secrets removed by the Backend and no message text or packet contents. A subscription lasts at most 15 minutes, renewable, ends when the page is left, and is recorded in the audit.',
    'dd-console-runs-when-sent': 'A line runs as soon as it is sent, with no confirmation step, and is still audited.',
    'dd-revoked-key-new-only': 'No. A revoked key is never accepted again. To bring the device back, factory-reset it by cable (new key; its settings are wiped), then enrol it as new. A stolen or copied key can never come back.',
    'dd-config-location-narrow': 'No. Position keys are a Repeater\'s only; a Companion\'s stored position never leaves the Backend through device management. Position stays under the existing consent rules, and the firmware\'s Companion settings table has no position key either.',
  };
  for (const d of later) {
    const owners = `Decided by the owner, 2026-12-06, the option worded "${shown[d.id]}".`;
    assert.ok(d.effect === owners || d.effect.startsWith(`${owners} Coder's note: `), `${d.id}: ${d.effect}`);
  }
  assert.match(later[1].effect, /Coder's note: this draft implements it as `console\.run`.*`cli\.run`/);
  assert.match(later[2].effect, /Coder's note: this draft implements it as `logtail\.subscribe`.*900 seconds/);
  assert.match(later[0].effect, /Coder's note: these are `device\.revoke`, `device\.report_lost` and `device\.remove` here/);
  assert.match(later[3].effect, /Coder's note: `console\.run` is a direct job/);
  assert.match(later[5].effect, /Coder's note: .*`already_enrolled`.*not enough/);
  for (const d of coder) assert.match(d.effect, /^Decided by the coder, \d{4}-\d{2}-\d{2}, not asked of the owner[.,]/);
  assert.deepEqual(coder.map((d) => d.id), ['dd-fleets-empty-not-refused', 'dd-fleets-not-paged', 'dd-null-is-not-reported', 'dd-inventory-no-location', 'dd-config-kinds-separate', 'dd-config-max-changes', 'dd-config-refusal-codes', 'dd-config-unchanged-sent', 'dd-config-ack-signed', 'dd-config-observed-not-stale', 'dd-reboot-confirmed-by-return', 'dd-version-null', 'dd-members-recorded', 'dd-move-owner-of-both', 'dd-move-idle-and-assignee', 'dd-remove-revokes', 'dd-revoke-refusals', 'dd-lost-is-revoked', 'dd-lifecycle-no-job', 'dd-console-audit-length', 'dd-console-output-secrets', 'dd-console-wait', 'dd-logtail-shape', 'dd-logtail-bounds', 'dd-logtail-what-passes', 'dd-enrol-replay-nonce', 'dd-enrol-read-who', 'dd-enrol-read-enrolee', 'dd-fleet-accounts-where', 'dd-enrol-step-secrets', 'dd-logtail-end-audit-down', 'dd-hardware-display-name', 'dd-offer-lifetime', 'dd-offer-preview-apply', 'dd-offer-withdraw-who', 'dd-offer-member-removed', 'dd-health-overdue-grace', 'dd-presence-state-names', 'dd-health-policy-fleet-change']);
  const readme = readFileSync('device-management/v1/README.md', 'utf8');
  assert.match(readme, /## Open choices for the owner\n\nNone\./);
  assert.match(readme, /\| In the device Console, does every line need a preview and a confirmation before it is sent, or does a line run as soon as it is sent\? \| "Runs when sent" \| the owner \|/);
  // the way back for a revoked device is a factory reset by cable, and an unenrol alone is not enough
  assert.match(readme, /factory reset by cable/);
  assert.match(readme, /An unenrol alone is not enough/);
  // Every time in the contract is Unix epoch seconds on the Backend's clock, and the README and the OpenAPI say so.
  assert.match(readme, /Unix epoch seconds on the Backend's clock/);
  assert.match(readFileSync('device-management/v1/openapi.yaml', 'utf8'), /Unix epoch seconds on the Backend's clock/);
  for (const d of profile.decided) assert.ok(readme.includes(d.question) && readme.includes(`"${d.answer}"`));
  // the owner's answer of 8 December, quoted with its time, and the readings of the offers that are the coder's
  const reassign = owner.find((d) => d.date === '2026-12-08');
  assert.deepEqual([reassign.id, reassign.question, reassign.answer], ['dd-offer-unassign-first', 'how should reassigning a device that someone already holds work?', 'Unassign, then offer']);
  assert.ok(reassign.effect.startsWith('Decided by the owner, 2026-12-08 05:54:24Z,'));
  assert.deepEqual(coder.filter((d) => d.date === '2026-12-08').map((d) => d.id), ['dd-offer-lifetime', 'dd-offer-preview-apply', 'dd-offer-withdraw-who', 'dd-offer-member-removed']);
  assert.ok(!/An assignment offer to an address that has no account/.test(readme));
  const byAddress = owner.find((d) => d.id === 'dd-offer-by-address');
  assert.deepEqual([byAddress.date, byAddress.answer], ['2026-11-19', 'An offer to an address that the person accepts']);
});

test('the planted literals: a case that reports one is replayed and an audit page that shows it is refused', () => {
  const ctx = buildContext();
  assert.ok(ctx.planted.length >= 1);
  assert.ok(ctx.planted.every((s) => s.includes('PLANTED')));
  const f = clone(doc('reads'));
  const c = findCase(f, 'rd-04');
  assert.deepEqual(replayCase(c, buildContext()), []);
  c.steps.find((s) => s.do === 'audit').expect.body.entries[0].job_id = 'job-1';
  // an audit page that carried a planted line would be refused: simulate by planting a literal the audit does hold
  const bad = buildContext();
  bad.planted.push('job_requested');
  assert.ok(replayCase(findCase(clone(doc('reads')), 'rd-04'), bad).some((m) => /something a device reported is in an audit page/.test(m)));
});

test('a Backend replays the cases its declared membership meets, and skips, counts and says so for the others: a skipped case is never a pass', () => {
  const lines = [];
  const logged = console.log;
  console.log = (...a) => { lines.push(a.join(' ')); };
  let rec;
  let asg;
  try {
    rec = quiet(() => validateDeviceManagement(undefined, { membership: 'recorded' }));
    console.log = (...a) => { lines.push(a.join(' ')); };
    asg = validateDeviceManagement(undefined, { membership: 'assignment' });
  } finally { console.log = logged; }
  assert.equal(rec.failures, 0);
  assert.deepEqual(rec.skipped, ['fac-06']);
  assert.equal(rec.replayed, rec.cases - 1);
  assert.equal(asg.failures, 0);
  assert.deepEqual(asg.skipped, ['asg-15', 'off-19', 'off-20']);
  assert.equal(asg.replayed, asg.cases - 3);
  assert.equal(asg.replayed + asg.skipped.length, asg.cases);
  // each skip is printed with its reason, and the summary says how many were replayed and skipped
  for (const id of asg.skipped) assert.ok(lines.some((l) => l.startsWith('skip') && l.includes(`${id}: requires`)), id);
  assert.ok(lines.some((l) => l.includes(`membership assignment: ${asg.replayed} of ${asg.cases} cases replayed, 3 skipped`)));
  assert.throws(() => validateDeviceManagement(undefined, { membership: 'elsewhere' }), /not one of recorded, assignment/);
  // what a case requires is met by the kind it names and by none other; a case that requires nothing is met by both
  assert.equal(meetsRequires({}, 'recorded'), true);
  assert.equal(meetsRequires({}, 'assignment'), true);
  assert.equal(meetsRequires({ requires: { membership: 'recorded' } }, 'recorded'), true);
  assert.equal(meetsRequires({ requires: { membership: 'recorded' } }, 'assignment'), false);
  assert.equal(meetsRequires({ requires: { membership: 'assignment' } }, 'recorded'), false);
  assert.equal(meetsRequires({ requires: { membership: 'assignment' } }, 'assignment'), true);
  // the reference's own run replays the other kind as well, so a case that requires `assignment` is run
  const f = doc('fleets');
  assert.deepEqual(findCase(f, 'fac-06').requires, { membership: 'assignment' });
  refuses((read, write) => { const g = read('cases/fleets.json'); const c = g.cases.find((x) => x.id === 'fac-06'); c.steps.find((x) => x.do === 'accounts').expect.body.items.pop(); write('cases/fleets.json', g); }, /as membership assignment: fac-06/, 'a case that requires assignment is replayed as assignment', { otherKind: true });
  refuses((read, write) => { const g = read('cases/assign.json'); delete g.cases.find((x) => x.id === 'asg-15').requires; write('cases/assign.json', g); }, /as membership assignment: asg-15/, 'a case that needs a recorded member is not run as assignment without its requires', { otherKind: true });
  // a case only the declared kind replays fails on its own run, not only on the other kind's
  refuses((read, write) => { const g = read('cases/assign.json'); g.cases.find((x) => x.id === 'asg-15').steps[4].expect.status = 200; write('cases/assign.json', g); }, /^(?!as membership)[^\n]*asg-15[^\n]*status 403, expected 200/m, 'a case that requires recorded fails on the run as recorded');
  refuses((read, write) => { const g = read('profile.json'); g.parameters.membership = 'assignment'; write('profile.json', g); }, /parameters differ from the reference/, 'a profile that declares the other kind than the reference');
  refuses((read, write) => { const g = read('cases/assign.json'); g.cases[0].requires = { membership: 'elsewhere' }; write('cases/assign.json', g); }, /cases\/assign\.json/, 'a requirement the schema does not know');
});

test('a Backend that keeps no membership apart from assignment counts as members exactly the accounts assigned a device of the fleet', () => {
  const w = world({ membership: 'assignment' });
  assert.deepEqual(w.membersOf('fl-a').sort(), ['u-owner-a', 'u-user-1', 'u-user-2', 'u-user-4']);
  assert.deepEqual(w.membersOf('fl-b'), ['u-owner-b']);
  assert.equal(w.isMember('u-user-3', 'fl-b'), false, 'recorded in the world, no device of the fleet');
  assert.equal(world().isMember('u-user-3', 'fl-b'), true, 'a Backend that records members keeps it');
  assert.equal(w.isMember('u-user-1', 'fl-b'), false, 'a device of another fleet makes no member');
  assert.equal(w.isMember('u-user-1', 'fl-nowhere'), false);
  assert.equal(w.listFleetAccounts('u-owner-a', 'fl-a').body.items.length, 4);
  assert.equal(w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'u-user-3' }).error.code, 'user_not_in_fleet');
  assert.equal(world().createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'u-user-1' }).status, 201);
});

test('the replay checks every list of enrolments itself: a nonce in it, one the caller may not read, and one left out are each named', () => {
  const orig = Backend.prototype.listEnrolments;
  const c = structuredClone(findCase(doc('enrol'), 'enr-39'));
  // The expectations of the case are dropped, so that what is found is found by the check and not by a comparison.
  c.steps = c.steps.map((st) => (st.do === 'enrolments' && st.expect.status === 200 ? { ...st, expect: { status: 200 } } : st));
  const found = (list) => {
    Backend.prototype.listEnrolments = list;
    try { return replayCase(c, buildContext()).join('\n'); } finally { Backend.prototype.listEnrolments = orig; }
  };
  assert.equal(found(orig), '');
  const all = (view) => function listEnrolments(actor) { return this.session(actor) ? this.ok(200, { enrolments: [...this.enrolments.values()].map((en) => view(this, en)) }) : this.fail('unauthenticated'); };
  assert.match(found(all((w, en) => w.enrolmentState(en))), /the enrolments of u-owner-a are enr-1, enr-2, enr-3, not enr-1, enr-2/);
  assert.match(found(function listEnrolments(actor) { const r = orig.call(this, actor); return r.status === 200 ? this.ok(200, { enrolments: r.body.enrolments.slice(1) }) : r; }), /the enrolments of u-owner-a are enr-2, not enr-1, enr-2/);
  // A nonce under a name the schema lets through is still a nonce.
  assert.match(found(function listEnrolments(actor) { const r = orig.call(this, actor); return r.status === 200 ? this.ok(200, { enrolments: r.body.enrolments.map((e) => ({ ...e, device_refusal: this.enrolments.get(e.enrolment_id).nonce })) }) : r; }), /a list of enrolments carries a binding nonce/);
});

test('the case files are what the README says: two hundred and eighty-eight cases, in seventeen files', () => {
  const ctx = buildContext();
  assert.equal(ctx.caseFiles.length, 17);
  assert.equal(Object.values(ctx.files).reduce((n, f) => n + f.cases.length, 0), 288);
  assert.equal(ctx.files['enrol.json'].cases.length, 39);
  assert.equal(ctx.files['health.json'].cases.length, 17);
  assert.equal(ctx.files['offers.json'].cases.length, 27);
  assert.equal(ctx.files['update.json'].cases.length, 21);
  assert.equal(ctx.files['console.json'].cases.length, 17);
  assert.equal(ctx.files['logtail.json'].cases.length, 13);
  assert.equal(ctx.files['debug.json'].cases.length, 15);
  assert.equal(ctx.files['config.json'].cases.length, 32);
  assert.equal(ctx.files['lifecycle.json'].cases.length, 18);
  for (const f of Object.values(ctx.files)) for (const c of f.cases) assert.ok(c.steps.length >= 1 && c.rules.length >= 1);
  assert.ok(ERRORS.forbidden === 403 && ERRORS.not_found === 404 && ERRORS.unsupported === 501);
  assert.deepEqual(PRINCIPALS, ['assigned_user', 'enrolee', 'fleet_owner', 'instance_admin']);
});

// ---- the system unassignment: an account disable on the accepting peer, the same job and audit as an owner's unassignment
const ownerUnassign = (w, dev) => {
  const p = w.previewOperation('u-owner-a', dev, { operation: 'device.unassign' }).body;
  return w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-own', confirm_token: p.confirm_token }).body;
};
const REV = 'revocation-1';

test('a disable makes the unassignment an owner\'s apply makes, with the job, the audit and the put of the same shape, and no preview', () => {
  const sys = world();
  const own = world();
  const owner = ownerUnassign(own, 'dev-1');
  const got = sys.accountDisabled('u-user-1', { revocation_id: REV });
  assert.deepEqual(got, { unassigned: ['dev-1'], deferred: [] });
  // the device: assigned to nobody, the device step pending, the revision raised once, as the owner's apply does
  for (const w of [sys, own]) {
    assert.equal(w.devices['dev-1'].assigned, null);
    assert.equal(w.devices['dev-1'].identity_sync, 'pending');
    assert.equal(w.revOf('dev-1'), 1);
  }
  // the job: the same operation, arguments, state, lifetime and owner peer, made by the system
  const a = sys.jobs[0];
  const b = own.jobs[0];
  assert.equal(a.caller, SYSTEM);
  assert.equal(b.caller, 'u-owner-a');
  for (const k of ['operation', 'device_id', 'fleet_id', 'state', 'created_at', 'expires_at', 'peer_id', 'deliveries', 'history']) assert.deepEqual(a[k], b[k], k);
  assert.deepEqual(a.args, { user_id: 'u-user-1' });
  assert.deepEqual(a.args, b.args);
  assert.equal(a.expires_at - a.created_at, JOB_TTL_S);
  assert.equal(owner.job.operation, 'device.unassign');
  // the audit: the owner's entry with the actor system, the revocation, and no preview
  const ea = sys.audit[0];
  const eb = own.audit[0];
  assert.equal(sys.audit.length, 1);
  assert.equal(sys.jobs[0].assignment_stamp, sys.events[0].stamp);
  assert.equal(own.jobs[0].assignment_stamp, own.events[0].stamp);
  assert.deepEqual(Object.keys(ea).sort(), ['action', 'actor_id', 'at', 'device_id', 'fleet_id', 'id', 'job_id', 'request_id', 'revocation_id', 'target_user_id']);
  const { preview_id: previewOfOwner, ...ownerRest } = eb;
  assert.equal(previewOfOwner, 'prv-1');
  assert.deepEqual({ ...ea, actor_id: 0, revocation_id: 0, request_id: 0 }, { ...ownerRest, actor_id: 0, revocation_id: 0, request_id: 0, target_user_id: 'u-user-1' });
  assert.equal(ea.actor_id, 'system');
  assert.equal(ea.revocation_id, REV);
  assert.equal(ea.target_user_id, 'u-user-1');
  assert.equal(ea.job_id, 'job-1');
  // the federated put: the same one
  assert.deepEqual(sys.events.map((e) => ({ ...e, stamp: 0 })), own.events.map((e) => ({ ...e, stamp: 0 })));
  assert.equal(sys.events[0].data.user_id, null);
  assert.equal(sys.previews.size, 0);
  assert.deepEqual(sys.invariants([]), []);
});

test('the system unassignment touches the devices of the account and no other, and a Repeater, a missing account and a missing revocation change nothing', () => {
  const w = world({ devices: { 'dev-3': { assigned: 'u-user-1' }, 'dev-8': { assigned: 'u-user-1' } } });
  assert.deepEqual(w.accountDisabled('u-user-1', { revocation_id: REV }), { unassigned: ['dev-1', 'dev-3', 'dev-8'], deferred: [] });
  assert.equal(w.devices['dev-2'].assigned, 'u-user-2');
  assert.equal(w.devices['dev-2'].identity_sync, 'none');
  assert.equal(w.devices['dev-6'].assigned, null);
  assert.equal(w.devices['dev-6'].identity_sync, 'none');
  assert.equal(w.revOf('dev-2'), 0);
  assert.equal(w.jobs.length, 3);
  assert.equal(w.users['u-user-1'].disabled, true);
  const x = world();
  assert.deepEqual(x.accountDisabled('u-nobody', { revocation_id: REV }), { unassigned: [], deferred: [] });
  assert.deepEqual(x.accountDisabled('u-user-1', {}), { unassigned: [], deferred: [] });
  assert.deepEqual(x.accountDisabled('u-user-1'), { unassigned: [], deferred: [] });
  assert.deepEqual(x.accountDisabled('u-user-1', { revocation_id: 5 }), { unassigned: [], deferred: [] });
  assert.equal(x.devices['dev-1'].assigned, 'u-user-1');
  assert.equal(x.users['u-user-1'].disabled, undefined);
  assert.equal(x.jobs.length, 0);
  assert.equal(x.audit.length, 0);
});

test('the same disable reported twice changes nothing the second time, and a device given to another account meanwhile is not taken from it', () => {
  const w = world();
  w.accountDisabled('u-user-1', { revocation_id: REV });
  const before = JSON.stringify([w.jobs, w.audit, w.events, w.devices]);
  assert.deepEqual(w.accountDisabled('u-user-1', { revocation_id: REV }), { unassigned: [], deferred: [] });
  assert.equal(JSON.stringify([w.jobs, w.audit, w.events, w.devices]), before);
  const p = w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.assign', user_id: 'u-user-2' }).body;
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).status, 202);
  assert.deepEqual(w.accountDisabled('u-user-1', { revocation_id: 'revocation-2' }), { unassigned: [], deferred: [] });
  assert.equal(w.devices['dev-1'].assigned, 'u-user-2');
});

test('an account that was disabled and enabled again holds no device it held, and an owner assigns it one again with a preview', () => {
  const w = world();
  w.accountDisabled('u-user-1', { revocation_id: REV });
  w.users['u-user-1'].disabled = false;
  assert.equal(w.getDevice('u-user-1', 'dev-1').error.code, 'forbidden');
  assert.deepEqual(w.capabilities('u-user-1').body.devices, []);
  assert.equal(w.devices['dev-1'].assigned, null);
  assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.assign', user_id: 'u-user-1' }).status, 200);
});

test('a disable is not stopped by an update that is open on the device, and the audit down defers it whole', () => {
  const w = world();
  upd(w, 'u-owner-a', 'dev-1');
  assert.deepEqual(w.accountDisabled('u-user-1', { revocation_id: REV }), { unassigned: ['dev-1'], deferred: [] });
  assert.equal(w.devices['dev-1'].update.phase, 'queued');
  assert.equal(w.jobs.length, 2);
  assert.deepEqual(w.invariants([]), []);
  const d = world({ devices: { 'dev-3': { assigned: 'u-user-1' } } });
  d.auditDown = true;
  assert.deepEqual(d.accountDisabled('u-user-1', { revocation_id: REV }), { unassigned: [], deferred: ['dev-1', 'dev-3'] });
  assert.equal(d.devices['dev-1'].assigned, 'u-user-1');
  assert.equal(d.devices['dev-1'].identity_sync, 'none');
  assert.equal(d.revOf('dev-1'), 0);
  assert.deepEqual([d.jobs.length, d.audit.length, d.events.length], [0, 0, 0]);
  assert.equal(d.users['u-user-1'].disabled, true);
  d.auditDown = false;
  assert.deepEqual(d.accountDisabled('u-user-1', { revocation_id: REV }), { unassigned: ['dev-1', 'dev-3'], deferred: [] });
});

test('the system job is delivered without the right of any caller, ends like an owner\'s, and expires like one', () => {
  const w = world();
  w.accountDisabled('u-user-1', { revocation_id: REV });
  assert.equal(w.deliver('job-1').delivered, true);
  assert.equal(w.deviceEvent('job-1', { kind: 'result', data: { kind: 'identity' } }).state, 'succeeded');
  assert.equal(w.devices['dev-1'].identity_sync, 'done');
  assert.equal(w.jobs[0].outcome.reason, 'device_final');
  assert.deepEqual(w.invariants([]), []);
  const f = world();
  f.accountDisabled('u-user-1', { revocation_id: REV });
  f.deliver('job-1');
  assert.equal(f.deviceEvent('job-1', { kind: 'failed' }).state, 'failed');
  assert.equal(f.devices['dev-1'].identity_sync, 'failed');
  const x = world({ devices: { 'dev-1': { online: false } } });
  x.accountDisabled('u-user-1', { revocation_id: REV });
  assert.equal(x.deliver('job-1').reason, 'no_connection');
  x.now += JOB_TTL_S - 1;
  assert.deepEqual(x.sweepJobs(), { expired: 0, abandoned: 0 });
  x.now += 1;
  assert.deepEqual(x.sweepJobs(), { expired: 1, abandoned: 0 });
  assert.equal(x.jobs[0].state, 'expired');
  assert.equal(x.devices['dev-1'].identity_sync, 'pending');
  assert.equal(x.audit.at(-1).action, 'job_expired');
  assert.notEqual(x.audit.at(-1).actor_id, SYSTEM);
  assert.deepEqual(x.invariants([]), []);
});

test('nobody reads or cancels a system job, an Instance Admin and a Fleet Owner included, and the audit shows it to the owner of the fleet only', () => {
  const w = world();
  w.accountDisabled('u-user-1', { revocation_id: REV });
  for (const a of ['u-owner-a', 'u-admin', 'u-user-1', 'u-user-2', 'u-outsider', 'u-owner-b']) {
    assert.equal(w.getJob(a, 'job-1').status, a === 'u-user-1' ? 401 : 404, a);
    assert.equal(w.cancelJob(a, 'job-1').status, a === 'u-user-1' ? 401 : 404, a);
  }
  assert.deepEqual(w.listJobs('u-owner-a').body.jobs, []);
  assert.equal(w.readAudit('u-owner-a', { device_id: 'dev-1' }).body.entries[0].actor_id, 'system');
  assert.equal(w.readAudit('u-admin', { device_id: 'dev-1' }).error.code, 'forbidden');
  assert.equal(w.readAudit('u-owner-b', { device_id: 'dev-1' }).error.code, 'not_found');
  assert.equal(w.jobs[0].state, 'accepted');
});

test('the system is not an account: it has no session even where a world names it, and it is assigned nothing and is in no fleet', () => {
  const w = world({ users: { system: { admin: true } }, fleets: { 'fl-a': { owners: ['u-owner-a', 'system'], members: ['u-user-1', 'u-user-2', 'u-user-4', 'system'] } } });
  assert.equal(w.session('system'), null);
  assert.equal(w.enabled('system'), false);
  assert.equal(w.getDevice('system', 'dev-1').status, 401);
  assert.equal(w.capabilities('system').status, 401);
  assert.equal(w.previewOperation('system', 'dev-1', { operation: 'device.unassign' }).status, 401);
  assert.equal(w.startRead('system', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).status, 401);
  assert.equal(w.createEnrolment('system', 'fl-a', { role: 'companion' }).status, 401);
  assert.equal(w.readAudit('system', { device_id: 'dev-1' }).status, 401);
  assert.equal(w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'system' }).error.code, 'user_not_in_fleet');
  assert.equal(w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion', assign_to: 'system' }).error.code, 'user_not_in_fleet');
  for (const op of ['system.device.unassign', 'device.unassign.system', 'account.disable']) assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: op }).error.code, 'invalid_value');
  assert.equal(w.jobs.length, 0);
});

test('the invariants name an audit entry of the system that is not its unassignment, a revocation on an entry of anyone else, and a system job that is not an identity job', () => {
  const w = world();
  w.accountDisabled('u-user-1', { revocation_id: REV });
  assert.deepEqual(w.invariants([]), []);
  const broken = (edit, re) => { const x = world(); x.accountDisabled('u-user-1', { revocation_id: REV }); edit(x); assert.ok(x.invariants([]).some((m) => re.test(m)), JSON.stringify(x.invariants([]))); };
  broken((x) => { delete x.audit[0].revocation_id; }, /the system's without being its unassignment/);
  broken((x) => { x.audit[0].actor_id = 'u-owner-a'; }, /the system's without being its unassignment/);
  broken((x) => { x.audit[0].action = 'job_requested'; }, /the system's without being its unassignment/);
  broken((x) => { x.jobs[0].operation = 'firmware.update'; x.jobs[0].update = { phase: 'queued' }; }, /is the system's and is not the identity job of an assignment put/);
  broken((x) => { x.jobs[0].enrolment_id = 'enr-1'; }, /is the system's and is not the identity job of an assignment put/);
  broken((x) => { delete x.jobs[0].assignment_stamp; }, /is the system's and is not the identity job of an assignment put/);
  broken((x) => { x.audit[0].action = 'job_cancelled'; delete x.audit[0].revocation_id; }, /the system's without being its unassignment/);
});

test('the system operations are in the profile and in no list a principal reads, and a table that offers one is refused', () => {
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.deepEqual(profile.system_operations, Object.entries(SYSTEM_OPERATIONS).map(([operation, o]) => ({ operation, ...o })));
  assert.equal(profile.system_operations.length, 2);
  assert.deepEqual(profile.system_operations[0], { operation: 'system.device.unassign', actor: 'system', trigger: 'account_disabled', job_operation: 'device.unassign', audit_action: 'device_unassigned', needs_preview: false, callable_by: [] });
  assert.deepEqual(profile.system_operations[1], { operation: 'system.offer.withdraw', actor: 'system', trigger: 'member_removed', job_operation: null, audit_action: 'offer_withdrawn', needs_preview: false, callable_by: [] });
  const ctx = buildContext();
  assert.deepEqual(systemOperationProblems(SYSTEM_OPERATIONS, OPERATIONS, ctx.doc), []);
  const name = 'system.device.unassign';
  const one = (o) => ({ [name]: { ...SYSTEM_OPERATIONS[name], ...o } });
  const has = (ps, re) => assert.ok(ps.some((m) => re.test(m)), JSON.stringify(ps));
  has(systemOperationProblems(SYSTEM_OPERATIONS, { ...OPERATIONS, [name]: OPERATIONS['device.unassign'] }, ctx.doc), /in the allowlist/);
  const withEnum = clone(ctx.doc);
  withEnum.components.schemas.Operation.enum.push(name);
  has(systemOperationProblems(SYSTEM_OPERATIONS, OPERATIONS, withEnum), /value of the operation enum/);
  const withPath = clone(ctx.doc);
  withPath.paths['/devices/{device_id}/previews'].post.description += ` ${name}`;
  has(systemOperationProblems(SYSTEM_OPERATIONS, OPERATIONS, withPath), /the document's paths name it/);
  has(systemOperationProblems(one({ callable_by: ['fleet_owner'] }), OPERATIONS, ctx.doc), /callable by fleet_owner/);
  has(systemOperationProblems(one({ actor: 'u-owner-a' }), OPERATIONS, ctx.doc), /not the system's/);
  has(systemOperationProblems(one({ needs_preview: true }), OPERATIONS, ctx.doc), /asks for a preview/);
  has(systemOperationProblems(one({ job_operation: 'device.factory_reset' }), OPERATIONS, ctx.doc), /names a job operation or an audit action/);
  has(systemOperationProblems(one({ audit_action: 'account_purged' }), OPERATIONS, ctx.doc), /names a job operation or an audit action/);
  // only an offer's withdrawal makes no job
  has(systemOperationProblems(one({ job_operation: null }), OPERATIONS, ctx.doc), /makes no job without being an offer's/);
  const offerOne = (o) => ({ 'system.offer.withdraw': { ...SYSTEM_OPERATIONS['system.offer.withdraw'], ...o } });
  has(systemOperationProblems(offerOne({ job_operation: 'device.unassign' }), OPERATIONS, ctx.doc), /makes one for an offer/);
  has(systemOperationProblems(offerOne({ job_operation: 'device.factory_reset' }), OPERATIONS, ctx.doc), /names a job operation or an audit action/);
  assert.deepEqual(systemOperationProblems(offerOne({}), OPERATIONS, ctx.doc), []);
  // the same refusals through the validator, on a copy of the contract
  refuses((read, write) => { const p = read('profile.json'); p.system_operations[0].callable_by.push('fleet_owner'); write('profile.json', p); }, /does not match profile\.schema\.json/, 'a system operation callable by someone');
  refuses((read, write) => { const p = read('profile.json'); p.system_operations = []; write('profile.json', p); }, /does not match profile\.schema\.json/, 'no system operation');
  refuses((read, write, dir) => { const f = join(dir, 'openapi.yaml'); writeFileSync(f, readFileSync(f, 'utf8').replace('summary: Do what a preview showed, once', 'summary: Do what a preview showed, once, or system.device.unassign')); }, /the document's paths name it/, 'a path that names it');
});

test('the audit schemas take the revocation of a system unassignment, and refuse one that is not an id of the Admin API\'s revocation', () => {
  const ex = JSON.parse(readFileSync('device-management/v1/fixtures/examples.json', 'utf8'));
  const ctx = buildContext();
  assert.ok(ctx.check.AuditStandalone(ex.audit_entry_system) && ctx.check.AuditEntry(ex.audit_entry_system));
  assert.equal(ex.audit_entry_system.actor_id, 'system');
  for (const bad of ['the disable', 'revocation-', 'revocation-x', 'rev-1', '', 'revocation-1 ']) {
    assert.equal(ctx.check.AuditStandalone({ ...ex.audit_entry_system, revocation_id: bad }), false, bad);
    assert.equal(ctx.check.AuditEntry({ ...ex.audit_entry_system, revocation_id: bad }), false, bad);
  }
  assert.equal(ctx.check.AuditStandalone({ ...ex.audit_entry_system, account_address: 'a@example.org' }), false);
});

test('the replay checks what a disable did: a wrong answer and a step that asserts nothing are refused', () => {
  const f = clone(doc('assign'));
  const good = findCase(f, 'asg-12');
  assert.deepEqual(replayCase(clone(good), buildContext()), []);
  const wrong = clone(good);
  wrong.steps.find((s) => s.op === 'account-disabled').expect = { unassigned: ['dev-2'], deferred: [] };
  assert.ok(replayCase(wrong, buildContext()).some((m) => /account-disabled|expected .*unassigned/.test(m)));
  const none = clone(good);
  delete none.steps.find((s) => s.op === 'account-disabled').expect;
  assert.ok(replayCase(none, buildContext()).some((m) => /an account disabled that asserts nothing/.test(m)));
});

// ---- who makes the identity-retirement job: the peer that holds the connection, once for each unassignment put
const peers = (patch = {}) => { const base = { peers: ['peer-a', 'peer-b'], ...patch }; return { a: new Backend(mergeWorld(WORLD, { ...base, instance: 'peer-a' })), b: new Backend(mergeWorld(WORLD, { ...base, instance: 'peer-b' })) }; };
const flow = (from, to) => from.events.map((ev) => to.receive(ev));

test('a disable at a peer that does not hold the device makes no job there and the holder makes it on receiving the put, once', () => {
  const { a, b } = peers();
  assert.deepEqual(b.accountDisabled('u-user-1', { revocation_id: REV }), { unassigned: ['dev-1'], deferred: [] });
  assert.equal(b.jobs.length, 0);
  assert.equal(b.audit[0].job_id, undefined);
  assert.equal(b.audit[0].revocation_id, REV);
  assert.deepEqual(b.devices['dev-1'].retire.was, 'u-user-1');
  assert.equal(b.retirePending().retired.length, 0);
  assert.equal(a.jobs.length, 0);
  assert.deepEqual(flow(b, a).map((x) => x.applied), [true]);
  assert.equal(a.jobs.length, 1);
  const j = a.jobs[0];
  assert.deepEqual([j.caller, j.operation, j.state, j.peer_id, j.args, j.assignment_stamp], [SYSTEM, 'device.unassign', 'accepted', 'peer-a', { user_id: 'u-user-1' }, b.events[0].stamp]);
  assert.equal(a.devices['dev-1'].identity_sync, 'pending');
  assert.deepEqual(a.audit.map((e) => [e.actor_id, e.action, e.job_id, e.revocation_id]), [[SYSTEM, 'job_requested', 'job-1', undefined]]);
  assert.deepEqual(flow(b, a).map((x) => x.received), [false]);
  assert.equal(a.retirePending().retired.length, 0);
  assert.equal(a.jobs.length, 1);
  assert.equal(a.deliver('job-1').delivered, true);
  assert.equal(b.deliver('job-1').reason, 'not_owner');
  assert.deepEqual([...a.invariants([]), ...b.invariants([])], []);
});

test('when no peer holds the device the job is made by the peer that gets it, if the unassignment is still the current assignment', () => {
  const patch = { devices: { 'dev-1': { connection_peer: 'peer-z' } } };
  const { a, b } = peers(patch);
  b.accountDisabled('u-user-1', { revocation_id: REV });
  flow(b, a);
  assert.deepEqual([a.jobs.length, b.jobs.length], [0, 0]);
  assert.deepEqual(a.deviceConnected('dev-1'), { retired: ['dev-1'], assigned: [] });
  assert.equal(a.devices['dev-1'].connection_peer, 'peer-a');
  assert.equal(a.jobs.length, 1);
  assert.deepEqual(a.deviceConnected('dev-1'), { retired: [], assigned: [] });
  assert.deepEqual(a.deviceConnected('dev-nowhere'), { retired: [], assigned: [] });
  // given to someone else before it was held: the older put is not current and is dropped
  const { a: c, b: d } = peers(patch);
  d.accountDisabled('u-user-1', { revocation_id: REV });
  flow(d, c);
  const p = c.previewOperation('u-owner-a', 'dev-1', { operation: 'device.assign', user_id: 'u-user-2' }).body;
  assert.equal(c.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token }).status, 202);
  assert.deepEqual(c.deviceConnected('dev-1'), { retired: [], assigned: [] });
  assert.equal(c.devices['dev-1'].retire, null);
  assert.equal(c.jobs.length, 1);
  assert.equal(c.jobs[0].operation, 'device.assign');
  assert.deepEqual(c.invariants([]), []);
});

test('a peer with its audit down keeps the debt of a retirement and pays it once, when the audit is back', () => {
  const { a, b } = peers();
  b.accountDisabled('u-user-1', { revocation_id: REV });
  a.auditDown = true;
  flow(b, a);
  assert.equal(a.jobs.length, 0);
  assert.equal(a.audit.length, 0);
  assert.deepEqual(a.retirePending(), { retired: [] });
  assert.equal(a.devices['dev-1'].retire.was, 'u-user-1');
  assert.deepEqual(a.deviceConnected('dev-1'), { retired: [], assigned: [] });
  a.auditDown = false;
  assert.deepEqual(a.retirePending(), { retired: ['dev-1'] });
  assert.deepEqual(a.retirePending(), { retired: [] });
  assert.equal(a.jobs.length, 1);
});

test('an owner\'s unassignment at a peer that does not hold the device is retired by the one that does, and the owner\'s job is not made twice', () => {
  const { a, b } = peers();
  const out = ownerUnassign(b, 'dev-1');
  assert.equal(out.job.peer_id, 'peer-b');
  assert.equal(b.jobs[0].assignment_stamp, b.events[0].stamp);
  assert.equal(b.deliver('job-1').reason, 'no_connection');
  flow(b, a);
  assert.deepEqual(a.jobs.map((j) => [j.caller, j.operation, j.peer_id]), [[SYSTEM, 'device.unassign', 'peer-a']]);
  // the accepting peer, if it gets the connection later, has the owner's job for that put and makes no other
  assert.deepEqual(b.deviceConnected('dev-1'), { retired: [], assigned: [] });
  assert.equal(b.jobs.length, 1);
  // the debt stays while that job waits, and is paid once it is delivered
  assert.equal(b.devices['dev-1'].retire.was, 'u-user-1');
  assert.equal(b.deliver('job-1').delivered, true);
  assert.deepEqual(b.retirePending(), { retired: [] });
  assert.equal(b.devices['dev-1'].retire, null);
  assert.deepEqual([...a.invariants([]), ...b.invariants([])], []);
  // an owner's unassignment at the peer that holds the device makes the owner's job there and no other
  const { a: c } = peers();
  ownerUnassign(c, 'dev-1');
  assert.deepEqual(c.retirePending(), { retired: [] });
  assert.equal(c.jobs.length, 1);
});

test('an identity job that expired undelivered at the accepting peer does not pay the debt: that peer makes one new job when it gets the device', () => {
  const patch = { devices: { 'dev-1': { connection_peer: 'peer-z' }, 'dev-3': { connection_peer: 'peer-z' } } };
  const { b } = peers(patch);
  ownerAssign(b, 'dev-3', 'u-user-2');
  ownerUnassign(b, 'dev-1');
  // a debt survives a pass while its job waits
  assert.deepEqual(b.assignPending(), { assigned: [] });
  assert.deepEqual(b.retirePending(), { retired: [] });
  b.now += JOB_TTL_S;
  b.sweepJobs();
  assert.deepEqual(b.jobs.map((j) => j.state), ['expired', 'expired']);
  assert.deepEqual(b.deviceConnected('dev-3'), { retired: [], assigned: ['dev-3'] });
  assert.deepEqual(b.deviceConnected('dev-1'), { retired: ['dev-1'], assigned: [] });
  assert.deepEqual(b.jobs.slice(2).map((j) => [j.caller, j.operation, j.state, j.args.user_id, j.assignment_stamp]), [
    [SYSTEM, 'device.assign', 'accepted', 'u-user-2', b.jobs[0].assignment_stamp],
    [SYSTEM, 'device.unassign', 'accepted', 'u-user-1', b.jobs[1].assignment_stamp],
  ]);
  // once: a second connection makes nothing more, and a delivered job pays the debt
  assert.deepEqual(b.deviceConnected('dev-3'), { retired: [], assigned: [] });
  assert.equal(b.deliver('job-3').delivered, true);
  assert.equal(b.deliver('job-4').delivered, true);
  assert.deepEqual(b.deviceConnected('dev-3'), { retired: [], assigned: [] });
  assert.deepEqual(b.deviceConnected('dev-1'), { retired: [], assigned: [] });
  assert.deepEqual([b.devices['dev-3'].grant, b.devices['dev-1'].retire], [null, null]);
  assert.equal(b.jobs.length, 4);
  assert.deepEqual(b.invariants([]), []);
  // the peer that held the device when it accepted the put owes it the same way, if its job expired after the device went away
  const { a } = peers();
  ownerAssign(a, 'dev-3', 'u-user-2');
  ownerUnassign(a, 'dev-1');
  a.now += JOB_TTL_S;
  a.sweepJobs();
  assert.deepEqual(a.jobs.map((j) => j.state), ['expired', 'expired']);
  assert.deepEqual(a.deviceConnected('dev-3'), { retired: [], assigned: ['dev-3'] });
  assert.deepEqual(a.deviceConnected('dev-1'), { retired: ['dev-1'], assigned: [] });
  assert.equal(a.jobs.length, 4);
});

test('an assignment put received for a device nobody was assigned to, or an assignment to someone, owes no retirement', () => {
  const { a, b } = peers();
  const p = b.previewOperation('u-owner-a', 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' }).body;
  b.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k', confirm_token: p.confirm_token });
  flow(b, a);
  // the holding peer owes the device the assignee's identity, and no retirement
  assert.deepEqual(a.jobs.map((j) => [j.caller, j.operation]), [[SYSTEM, 'device.assign']]);
  assert.equal(a.devices['dev-3'].retire, undefined);
  const { a: c, b: d } = peers({ devices: { 'dev-3': { assigned: null } } });
  d.emitAssignment('dev-3', null);
  flow(d, c);
  assert.equal(c.jobs.length, 0);
  assert.equal(c.devices['dev-3'].identity_sync, 'none');
});

test('the replay checks what a connection and a replay of the debt did: a wrong answer and a step that asserts nothing are refused', () => {
  const f = clone(doc('assign'));
  for (const [id, op] of [['asg-20', 'connect'], ['asg-17', 'retire-pending']]) {
    const good = findCase(f, id);
    assert.deepEqual(replayCase(clone(good), buildContext()), [], id);
    const wrong = clone(good);
    wrong.steps.find((s) => s.op === op && s.expect.retired.length > 0).expect = { retired: ['dev-9'] };
    assert.ok(replayCase(wrong, buildContext()).some((m) => /expected .*dev-9/.test(m)), id);
    const none = clone(good);
    delete none.steps.find((s) => s.op === op).expect;
    assert.ok(replayCase(none, buildContext()).some((m) => new RegExp(`a ${op} that asserts nothing`).test(m)), id);
  }
});

test('an unassignment that is not the device\'s current assignment any more is not retired, even if the device is still assigned to nobody', () => {
  const { a, b } = peers({ devices: { 'dev-1': { connection_peer: 'peer-z' } } });
  b.accountDisabled('u-user-1', { revocation_id: REV });
  flow(b, a);
  b.emitAssignment('dev-1', null);
  flow(b, a);
  assert.equal(a.devices['dev-1'].assigned, null);
  assert.deepEqual(a.deviceConnected('dev-1'), { retired: [], assigned: [] });
  assert.equal(a.jobs.length, 0);
  assert.equal(a.devices['dev-1'].retire, null);
});

const ownerAssign = (w, dev, user) => {
  const p = w.previewOperation('u-owner-a', dev, { operation: 'device.assign', user_id: user }).body;
  return w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: `k-${w.jobs.length}`, confirm_token: p.confirm_token }).body;
};

test('an assignment accepted at a peer that does not hold the device is given to it by the peer that does, once per put', () => {
  const { a, b } = peers();
  const out = ownerAssign(b, 'dev-3', 'u-user-2');
  assert.equal(out.job.peer_id, 'peer-b');
  assert.equal(b.jobs[0].assignment_stamp, b.events[0].stamp);
  assert.deepEqual(b.devices['dev-3'].grant, { stamp: b.events[0].stamp, user: 'u-user-2' });
  assert.equal(b.deliver('job-1').reason, 'no_connection');
  flow(b, a);
  assert.deepEqual(a.jobs.map((j) => [j.caller, j.operation, j.peer_id, j.args.user_id, j.assignment_stamp]), [[SYSTEM, 'device.assign', 'peer-a', 'u-user-2', b.events[0].stamp]]);
  assert.deepEqual(a.audit.map((e) => [e.actor_id, e.action, e.target_user_id, e.job_id]), [[SYSTEM, 'job_requested', 'u-user-2', 'job-1']]);
  assert.equal(a.devices['dev-3'].identity_sync, 'pending');
  // the same put again, or the debt replayed, makes nothing more
  flow(b, a);
  assert.deepEqual(a.assignPending(), { assigned: [] });
  assert.equal(a.jobs.length, 1);
  // the accepting peer that gets the connection later has the owner's job for that put and makes no other
  assert.deepEqual(b.deviceConnected('dev-3'), { retired: [], assigned: [] });
  assert.equal(b.jobs.length, 1);
  // the debt stays while that job waits, and is paid once it is delivered
  assert.equal(b.devices['dev-3'].grant.user, 'u-user-2');
  assert.equal(b.deliver('job-1').delivered, true);
  assert.deepEqual(b.assignPending(), { assigned: [] });
  assert.equal(b.devices['dev-3'].grant, null);
  assert.deepEqual([...a.invariants([]), ...b.invariants([])], []);
  // at the peer that holds the device the owner's job is the only one
  const { a: c } = peers();
  ownerAssign(c, 'dev-3', 'u-user-2');
  assert.deepEqual(c.assignPending(), { assigned: [] });
  assert.equal(c.jobs.length, 1);
  assert.equal(c.deliver('job-1').delivered, true);
});

test('a peer with its audit down keeps the debt of an assignment and pays it once, when the audit is back; a debt that is no longer current is dropped', () => {
  const { a, b } = peers();
  ownerAssign(b, 'dev-3', 'u-user-2');
  a.auditDown = true;
  flow(b, a);
  assert.equal(a.jobs.length, 0);
  assert.equal(a.devices['dev-3'].grant.user, 'u-user-2');
  a.auditDown = false;
  assert.deepEqual(a.assignPending(), { assigned: ['dev-3'] });
  assert.deepEqual(a.assignPending(), { assigned: [] });
  assert.equal(a.jobs.length, 1);
  // a debt whose put was overtaken is dropped, not paid
  const { a: c, b: d } = peers({ devices: { 'dev-3': { connection_peer: 'peer-z' } } });
  ownerAssign(d, 'dev-3', 'u-user-2');
  flow(d, c);
  assert.equal(c.devices['dev-3'].grant.user, 'u-user-2');
  d.emitAssignment('dev-3', null);
  flow(d, c);
  // the unassignment that overtook it is current, so the device is owed the retirement and not the identity
  assert.deepEqual(c.deviceConnected('dev-3'), { retired: ['dev-3'], assigned: [] });
  assert.equal(c.devices['dev-3'].grant, null);
  assert.deepEqual(c.jobs.map((j) => [j.caller, j.operation, j.args.user_id]), [[SYSTEM, 'device.unassign', 'u-user-2']]);
});

test('an identity job whose put was overtaken is never delivered: it is refused, audited and answered superseded, and the current one is delivered', () => {
  const { a, b } = peers({ devices: { 'dev-3': { connection_peer: 'peer-z' } } });
  ownerAssign(b, 'dev-3', 'u-user-2');
  const p = b.previewOperation('u-owner-a', 'dev-3', { operation: 'device.unassign' }).body;
  b.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-u', confirm_token: p.confirm_token });
  ownerAssign(b, 'dev-3', 'u-user-4');
  b.deviceConnected('dev-3');
  const before = b.audit.length;
  assert.deepEqual(b.deliver('job-1'), { delivered: false, reason: 'superseded' });
  assert.deepEqual([b.jobs[0].state, b.jobs[0].outcome.reason, b.jobs[0].deliveries], ['refused', 'nothing_ran', 0]);
  assert.deepEqual(b.audit.slice(before).map((e) => [e.action, e.job_id, e.device_id]), [['job_refused', 'job-1', 'dev-3']]);
  assert.equal(b.deliver('job-2').reason, 'superseded');
  assert.equal(b.jobs[1].operation, 'device.unassign');
  assert.equal(b.deliver('job-3').delivered, true);
  // a refused job is terminal: it is not delivered later, whatever happens
  assert.equal(b.deliver('job-1').reason, 'terminal');
  assert.deepEqual(b.invariants([]), []);
  void a;
});

test('a job that is not an identity job is delivered whatever the assignment does', () => {
  const { a } = peers();
  const r = a.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k-r' });
  assert.equal(r.status, 202);
  a.emitAssignment('dev-1', null);
  assert.equal(a.deliver(r.body.job.id).delivered, true);
});

// ---- the fleets the caller owns, and the inventory of one of them
const FLEET_WORLD = mergeWorld(WORLD, { fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] }, 'fl-b': { members: ['u-user-3', 'u-owner-a', 'u-admin'] } } });
const byNameThenId = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.fleet_id < b.fleet_id ? -1 : a.fleet_id > b.fleet_id ? 1 : 0);
const sortedIds = (ids) => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

test('for every account, the fleets listed are exactly the ones it owns, with their names and counts, by name; membership and the admin role add none', () => {
  let combos = 0;
  for (const actor of [...Object.keys(FLEET_WORLD.users), null, 'u-nobody']) {
    const w = new Backend(FLEET_WORLD);
    const r = w.listFleets(actor);
    if (actor === null || actor === 'u-nobody' || FLEET_WORLD.users[actor].disabled) { assert.equal(r.status, 401, String(actor)); assert.equal(r.error.code, 'unauthenticated'); continue; }
    assert.equal(r.status, 200, actor);
    const want = Object.entries(FLEET_WORLD.fleets).filter(([, f]) => f.owners.includes(actor))
      .map(([id, f]) => ({ fleet_id: id, name: f.name, device_count: Object.values(FLEET_WORLD.devices).filter((d) => d.fleet === id).length, owner_count: f.owners.length, health_policy: { every_s: 86400 } })).sort(byNameThenId);
    assert.deepEqual(r.body, { items: want }, actor);
    for (const it of r.body.items) assert.deepEqual(Object.keys(it).sort(), ['device_count', 'fleet_id', 'health_policy', 'name', 'owner_count'], `${actor}: only the five members`);
    assert.deepEqual(w.fleetListProblems(actor, r.body), [], actor);
    combos++;
  }
  assert.ok(combos >= 10, `${combos} accounts`);
  // an owner who is a member of another fleet, and an admin who is a member of one, list no more than they own
  assert.deepEqual(new Backend(FLEET_WORLD).listFleets('u-owner-a').body.items.map((x) => x.fleet_id), ['fl-a']);
  assert.deepEqual(new Backend(FLEET_WORLD).listFleets('u-admin').body.items, []);
  assert.deepEqual(new Backend(FLEET_WORLD).listFleets('u-both').body.items.map((x) => x.fleet_id), ['fl-c']);
  // an empty fleet is listed with 0, and a device moved into it is counted there
  const w = new Backend(FLEET_WORLD);
  assert.deepEqual(w.listFleets('u-owner-b').body.items.map((x) => [x.fleet_id, x.device_count]), [['fl-b', 1], ['fl-d', 0]]);
  w.devices['dev-5'].fleet = 'fl-d';
  assert.deepEqual(w.listFleets('u-owner-b').body.items.map((x) => [x.fleet_id, x.device_count]), [['fl-b', 0], ['fl-d', 1]]);
});

test('for every account and every fleet, the inventory answers what the fleet rule says: 401, not_found, forbidden or the fleet\'s own devices', () => {
  let combos = 0;
  for (const actor of [...Object.keys(FLEET_WORLD.users), null]) {
    for (const fleetId of [...Object.keys(FLEET_WORLD.fleets), 'fl-nobody']) {
      const w = new Backend(FLEET_WORLD);
      const r = w.listFleetDevices(actor, fleetId);
      const label = `${actor} on ${fleetId}`;
      const f = FLEET_WORLD.fleets[fleetId];
      const u = FLEET_WORLD.users[actor];
      if (actor === null || u.disabled) { assert.equal(r.status, 401, label); continue; }
      const owner = f?.owners.includes(actor) === true;
      const related = f !== undefined && (owner || f.members.includes(actor) || u.admin === true);
      if (!related) { assert.equal(r.status, 404, label); assert.equal(r.error.code, 'not_found', label); continue; }
      if (!owner) { assert.equal(r.status, 403, label); assert.equal(r.error.code, 'forbidden', label); continue; }
      assert.equal(r.status, 200, label);
      assert.deepEqual(r.body.items.map((x) => x.device_id), sortedIds(Object.keys(FLEET_WORLD.devices).filter((id) => FLEET_WORLD.devices[id].fleet === fleetId)), label);
      assert.equal(r.body.next_cursor, null, label);
      for (const it of r.body.items) assert.deepEqual(Object.fromEntries(Object.entries(it).filter(([k]) => k in w.deviceView(w.devices[it.device_id], it.device_id))), w.deviceView(w.devices[it.device_id], it.device_id), `${label}: ${it.device_id} is its device view`);
      assert.deepEqual(w.inventoryProblems(fleetId, r.body), [], label);
      combos++;
    }
  }
  assert.ok(combos >= 5, `${combos} owner and fleet pairs`);
});

test('the inventory pages: every limit walks every fleet once, with no device twice and none left out, and the bounds are exact', () => {
  // a fleet of 61 devices, added after the others and out of order, so that the order is the reference's own and not the world's
  const many = Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`dev-m${String(60 - i).padStart(2, '0')}`, { ...WORLD.devices['dev-3'], fleet: 'fl-d', assigned: null }]));
  const base = mergeWorld(WORLD, { devices: { ...many, 'dev-0': { ...WORLD.devices['dev-3'], fleet: 'fl-a' } } });
  const w = new Backend(base);
  for (const fleetId of ['fl-a', 'fl-d']) {
    const owner = base.fleets[fleetId].owners[0];
    const all = sortedIds(Object.keys(base.devices).filter((id) => base.devices[id].fleet === fleetId));
    for (const limit of [1, 2, 3, 6, 7, 8, 49, 50, 51, 60, 61, 62, 200]) {
      const got = [];
      let cursor;
      let pages = 0;
      for (;;) {
        const r = w.listFleetDevices(owner, fleetId, { cursor, limit });
        assert.equal(r.status, 200, `${fleetId} limit ${limit}`);
        assert.ok(r.body.items.length <= limit && r.body.items.length >= (r.body.next_cursor === null ? 0 : limit), `${fleetId} limit ${limit}: page of ${r.body.items.length}`);
        assert.deepEqual(w.inventoryProblems(fleetId, r.body), []);
        got.push(...r.body.items.map((x) => x.device_id));
        pages++;
        if (r.body.next_cursor === null) break;
        assert.equal(r.body.next_cursor, r.body.items.at(-1).device_id);
        cursor = r.body.next_cursor;
        assert.ok(pages <= all.length + 1, 'the walk ends');
      }
      assert.deepEqual(got, all, `${fleetId} limit ${limit}: every device once, in order`);
      assert.equal(pages, Math.max(1, Math.ceil(all.length / limit)), `${fleetId} limit ${limit}: pages`);
    }
  }
  assert.equal(w.listFleetDevices('u-owner-a', 'fl-a').body.items[0].device_id, 'dev-0', 'the order is by id, not by when a device was added');
  assert.equal(w.listFleetDevices('u-owner-b', 'fl-d').body.items.length, INVENTORY_LIMIT_DEFAULT, 'fifty by default');
  assert.equal(w.listFleetDevices('u-owner-b', 'fl-d').body.next_cursor, 'dev-m49');
  assert.equal(w.listFleetDevices('u-owner-b', 'fl-d', { limit: INVENTORY_LIMIT_MAX }).body.items.length, 61);
  assert.equal(INVENTORY_LIMIT_DEFAULT, 50);
  assert.equal(INVENTORY_LIMIT_MAX, 200);
  for (const limit of [0, -1, 201, 1.5, '5', NaN, Infinity]) assert.equal(w.listFleetDevices('u-owner-a', 'fl-a', { limit }).error?.code, 'invalid_value', `limit ${limit}`);
  for (const limit of [1, 200]) assert.equal(w.listFleetDevices('u-owner-a', 'fl-a', { limit }).status, 200, `limit ${limit}`);
  for (const cursor of ['..', '.', '', 'a/b', 'x'.repeat(65), 5]) assert.equal(w.listFleetDevices('u-owner-a', 'fl-a', { cursor }).error?.code, 'invalid_value', `cursor ${cursor}`);
  // the bounds are told only to an owner
  assert.equal(w.listFleetDevices('u-user-1', 'fl-a', { limit: 0 }).error.code, 'forbidden');
  assert.equal(w.listFleetDevices('u-outsider', 'fl-a', { limit: 0 }).error.code, 'not_found');
});

test('each reported fact is null when it was not reported, kept as reported when it was, zero included, and carries only its own members', () => {
  const t = (telemetry) => new Backend(mergeWorld(WORLD, { devices: { 'dev-3': { telemetry } } })).listFleetDevices('u-owner-a', 'fl-a').body.items.find((x) => x.device_id === 'dev-3');
  const NONE = { name: null, last_heard_at: null, battery: null, uptime: null, packets: null };
  const pick = (it) => ({ name: it.name, last_heard_at: it.last_heard_at, battery: it.battery, uptime: it.uptime, packets: it.packets });
  assert.deepEqual(pick(new Backend(WORLD).listFleetDevices('u-owner-a', 'fl-a').body.items.find((x) => x.device_id === 'dev-4')), NONE, 'no block at all');
  assert.deepEqual(pick(t(null)), NONE, 'a block that is null');
  assert.deepEqual(pick(t({})), NONE, 'an empty block');
  assert.deepEqual(pick(t({ name: { value: 'n', reported_at: 5 } })), { ...NONE, name: { value: 'n', reported_at: 5 } }, 'the name alone');
  assert.deepEqual(pick(t({ last_heard_at: 7 })), { ...NONE, last_heard_at: 7 }, 'last heard alone');
  assert.deepEqual(pick(t({ last_heard_at: 0 })), { ...NONE, last_heard_at: 0 }, 'last heard at zero');
  assert.deepEqual(pick(t({ battery: { millivolts: 3300, reported_at: 9 } })), { ...NONE, battery: { percent: null, millivolts: 3300, reported_at: 9 } }, 'a voltage and no percentage');
  assert.deepEqual(pick(t({ battery: { percent: 0, millivolts: null, reported_at: 9 } })), { ...NONE, battery: { percent: 0, millivolts: null, reported_at: 9 } }, 'an empty battery is 0, not null');
  assert.deepEqual(pick(t({ uptime: { seconds: 0, reported_at: 3 } })), { ...NONE, uptime: { seconds: 0, reported_at: 3 } }, 'the uptime alone, zero');
  assert.deepEqual(pick(t({ packets: { last_24h: 0, last_7d: 0, total: 0, counted_at: 4 } })), { ...NONE, packets: { last_24h: 0, last_7d: 0, total: 0, counted_at: 4 } }, 'no packets is 0, not null');
  // a member the contract does not name is never passed on, whatever the Backend keeps beside a fact
  const extra = t({ battery: { percent: 50, millivolts: 3700, reported_at: 1, cell_serial: 'PLANTED-SERIAL-Q1' }, name: { value: 'n', reported_at: 1, raw: 'PLANTED-RAW-Q2' }, uptime: { seconds: 1, reported_at: 1, boot_reason: 'PLANTED-BOOT-Q3' }, packets: { last_24h: 1, last_7d: 1, total: 1, counted_at: 1, last_text: 'PLANTED-TEXT-Q4' } });
  assert.ok(!JSON.stringify(extra).includes('PLANTED'), JSON.stringify(extra));
  assert.deepEqual(Object.keys(extra.battery), ['percent', 'millivolts', 'reported_at']);
  assert.deepEqual(Object.keys(extra.packets), ['last_24h', 'last_7d', 'total', 'counted_at']);
  // the reference does not invent a time: last heard is never the clock, and a device that was never heard is null however late it is
  const w = new Backend(WORLD);
  w.now += 999999;
  assert.equal(w.listFleetDevices('u-owner-a', 'fl-a').body.items.find((x) => x.device_id === 'dev-3').last_heard_at, null);
});

test('no inventory and no list of fleets carries a key, a secret, a location or a message text, and the checks name each leak', () => {
  const w = new Backend(WORLD);
  const lits = w.privateLiterals();
  for (const s of ['PLANTED-SECRET-DEV1-K9Q', 'PLANTED-SECRET-DEV5-R2T', 'PLANTED-MESSAGE-TEXT-M7X', 'PLANTED-MESSAGE-TEXT-B3Z', '1.2345678', '2.3456789', '3.4567891', '4.5678912', WORLD.devices['dev-1'].node_key]) assert.ok(lits.includes(s), `planted: ${s}`);
  for (const [actor, fleetId] of [['u-owner-a', 'fl-a'], ['u-owner-b', 'fl-b'], ['u-both', 'fl-c'], ['u-owner-b', 'fl-d']]) {
    const r = w.listFleetDevices(actor, fleetId, { limit: 200 });
    for (const s of lits) assert.ok(!JSON.stringify(r.body).includes(s), `${fleetId}: ${s}`);
    assert.deepEqual(w.inventoryProblems(fleetId, r.body), []);
  }
  const good = w.listFleetDevices('u-owner-a', 'fl-a', { limit: 2 }).body;
  const leak = (edit, re) => { const b = clone(good); edit(b); const m = w.inventoryProblems('fl-a', b); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  leak((b) => { b.items[0].name.value = 'PLANTED-SECRET-DEV1-K9Q'; }, /carries a key, a secret, a location or a message text/);
  leak((b) => { b.items[0].name.value = 'PLANTED-MESSAGE-TEXT-M7X'; }, /carries a key, a secret, a location or a message text/);
  leak((b) => { b.items[0].location = { latitude: 1.2345678, longitude: 2.3456789 }; }, /carries a key, a secret, a location or a message text/);
  leak((b) => { b.items[1].note = 'near 3.4567891'; }, /carries a key, a secret, a location or a message text/);
  leak((b) => { b.items[0].name.value = WORLD.devices['dev-4'].node_key; }, /carries a key, a secret, a location or a message text/);
  leak((b) => { b.items[1] = { ...b.items[1], device_id: 'dev-5', fleet_id: 'fl-b' }; }, /holds dev-5 of another fleet/);
  leak((b) => { b.items[1] = { ...b.items[1], device_id: 'dev-5' }; }, /holds dev-5 of another fleet/);
  leak((b) => { b.items[1].fleet_id = 'fl-b'; }, /holds dev-2 of another fleet/);
  leak((b) => { b.items[1] = clone(b.items[0]); }, /holds dev-1 twice/);
  const list = w.listFleets('u-owner-b').body;
  assert.deepEqual(w.fleetListProblems('u-owner-b', list), []);
  const bad = (edit, re) => { const b = clone(list); edit(b); const m = w.fleetListProblems('u-owner-b', b); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  bad((b) => { b.items.push({ fleet_id: 'fl-a', name: 'x', device_count: 0, owner_count: 1 }); }, /list fl-a, which they do not own/);
  bad((b) => { b.items.push(clone(b.items[0])); }, /list fl-b twice/);
  bad((b) => { b.items[0].name = 'PLANTED-SECRET-DEV5-R2T'; }, /carries a key, a secret, a location or a message text/);
  // the state invariants name a private literal in the audit too
  const x = new Backend(WORLD);
  x.audit.push({ id: 'aud-99', at: 0, actor_id: 'u-owner-a', action: 'job_requested', note: 'PLANTED-MESSAGE-TEXT-M7X', request_id: 'req-99' });
  assert.ok(x.invariants([]).some((m) => /a key, a secret, a location or a message text of a device is in the audit/.test(m)));
});

test('the replay checks every inventory and every list of fleets: a leak, another fleet\'s device and a fleet not owned are refused', () => {
  const run = (method, impl, caseFile, id, re) => {
    const orig = Backend.prototype[method];
    Backend.prototype[method] = impl(orig);
    try {
      const m = replayCase(findCase(clone(doc(caseFile)), id), buildContext());
      assert.ok(m.some((x) => re.test(x)), `${method} ${re}: ${JSON.stringify(m).slice(0, 600)}`);
    } finally { Backend.prototype[method] = orig; }
  };
  assert.deepEqual(replayCase(findCase(clone(doc('fleets')), 'inv-01'), buildContext()), []);
  assert.deepEqual(replayCase(findCase(clone(doc('fleets')), 'flt-01'), buildContext()), []);
  run('inventoryItem', (orig) => function inventoryItem(dev, id) { const it = orig.call(this, dev, id); return dev.secret ? { ...it, name: { value: dev.secret, reported_at: 1 } } : it; }, 'fleets', 'inv-09', /carries a key, a secret, a location or a message text/);
  run('listFleetDevices', (orig) => function listFleetDevices(actor, fleetId, o) { const r = orig.call(this, actor, fleetId, o); if (r.body?.items?.length) r.body.items[0] = { ...r.body.items[0], fleet_id: 'fl-z' }; return r; }, 'fleets', 'inv-01', /holds dev-1 of another fleet/);
  run('listFleetDevices', (orig) => function listFleetDevices(actor, fleetId, o) { const r = orig.call(this, actor, fleetId, o); if (r.body?.items) r.body.items.push(this.inventoryItem(this.devices['dev-5'], 'dev-5')); return r; }, 'fleets', 'inv-02', /holds dev-5 of another fleet/);
  run('listFleets', (orig) => function listFleets(actor) { const r = orig.call(this, actor); if (r.body) r.body.items.push({ fleet_id: 'fl-a', name: 'North fleet (synthetic)', device_count: 7, owner_count: 1 }); return r; }, 'fleets', 'flt-04', /list fl-a, which they do not own/);
});

test('the reads of a fleet are rows of the allowlist that no device lists, and the profile and README name both', () => {
  assert.deepEqual(FLEET_OPERATIONS, ['fleets.list', 'fleet.inventory', 'fleet.accounts']);
  for (const op of FLEET_OPERATIONS) { assert.equal(OPERATIONS[op].kind, 'direct'); assert.deepEqual(OPERATIONS[op].allow, ['fleet_owner']); }
  const w = world();
  for (const actor of ['u-owner-a', 'u-owner-b', 'u-both', 'u-user-1']) for (const d of w.capabilities(actor).body.devices) for (const op of FLEET_OPERATIONS) assert.ok(!d.operations.some((x) => x.operation === op), `${actor} ${d.device_id} lists ${op}`);
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.deepEqual(profile.parameters.inventory_limit_max, 200);
  for (const r of ['dm-fleets-list', 'dm-inventory', 'dm-inventory-page', 'dm-inventory-private']) assert.ok(profile.rules.some((x) => x.id === r), r);
  const readme = readFileSync('device-management/v1/README.md', 'utf8');
  assert.match(readme, /\| `fleets\.list` \| direct \| fleet owner \|/);
  assert.match(readme, /\| `fleet\.inventory` \| direct \| fleet owner \|/);
  assert.match(readme, /Not paged/);
});

// ---- the configuration of a device: its three states, the preview and apply of changes, the reboot
const cfgBody = (op, changes) => ({ operation: op, changes: changes.map(([key, value]) => ({ key, value })) });
/** A preview and an apply of a change by owner-a; returns the apply's answer. */
const cfgApply = (w, dev, body, actor = 'u-owner-a') => {
  const p = w.previewOperation(actor, dev, body);
  assert.equal(p.status, 200, JSON.stringify(p));
  return w.applyPreview(actor, p.body.preview_id, { idempotency_key: `k-${p.body.preview_id}`, confirm_token: p.body.confirm_token });
};
const signedFor = (dev, op, jobId, results, signer = dev) => signResult(syntheticKey(signer), op, { job_id: jobId, results });
const entryOf = (w, dev, key, actor = 'u-owner-a') => w.getConfiguration(actor, dev).body.keys.find((x) => x.key === key);
const SECRETS = ['PLANTED-WIFI-PASSWORD-W4K', 'PLANTED-BROKER-PASSWORD-Q8M', 'PLANTED-CHANNEL-KEY-C5V'];

test('for every account and every device, a configuration is read only by a Fleet Owner of the fleet, and holds exactly the keys of the role, each once, a Companion with no position', () => {
  const base = mergeWorld(WORLD, { fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  let read = 0;
  for (const actor of [...Object.keys(base.users), null]) {
    for (const deviceId of [...Object.keys(base.devices), 'dev-nobody']) {
      const w = new Backend(base);
      const r = w.getConfiguration(actor, deviceId);
      const label = `${actor} on ${deviceId}`;
      if (actor === null || w.users[actor].disabled) { assert.equal(r.status, 401, label); continue; }
      const dev = w.devices[deviceId];
      if (!dev) { assert.equal(r.status, 404, label); continue; }
      const o = oracle(w, actor, deviceId);
      if (!o.related) { assert.equal(r.status, 404, label); continue; }
      if (!o.ops['config.read']) { assert.equal(r.status, 403, label); continue; }
      assert.equal(r.status, 200, label);
      const want = Object.keys(CONFIG_KEYS).filter((k) => CONFIG_KEYS[k].roles.includes(dev.role));
      assert.deepEqual(r.body.keys.map((x) => x.key), want, label);
      if (dev.role === 'companion') for (const k of LOCATION_KEYS) assert.ok(!want.includes(k), `${label}: ${k}`);
      assert.deepEqual(w.configurationProblems(deviceId, r.body), [], label);
      for (const s of w.privateLiterals()) assert.ok(!JSON.stringify(r.body).includes(s), `${label}: ${s}`);
      read++;
    }
  }
  assert.ok(read >= 10, `${read} reads`);
});

test('the three states are kept apart: desired is set by an apply and only there, acknowledged only by the device\'s signed result naming the job, observed only by a report', () => {
  const w = world();
  const before = entryOf(w, 'dev-6', 'tx');
  assert.deepEqual([before.desired.value, before.acknowledged.value, before.observed.value], [20, 17, 17]);
  // a preview sets nothing
  const p = w.previewOperation('u-owner-a', 'dev-6', cfgBody('config.apply', [['tx', 22]]));
  assert.deepEqual(entryOf(w, 'dev-6', 'tx'), before);
  // an apply refused at the audit sets nothing
  w.auditDown = true;
  assert.equal(w.applyPreview('u-owner-a', p.body.preview_id, { idempotency_key: 'k', confirm_token: p.body.confirm_token }).status, 503);
  assert.deepEqual(entryOf(w, 'dev-6', 'tx'), before);
  w.auditDown = false;
  const a = w.applyPreview('u-owner-a', p.body.preview_id, { idempotency_key: 'k', confirm_token: p.body.confirm_token });
  assert.equal(a.status, 202);
  const j = a.body.job.id;
  const afterApply = entryOf(w, 'dev-6', 'tx');
  assert.deepEqual(afterApply.desired, { value: 22, set_at: w.now, job_id: j });
  assert.deepEqual(afterApply.acknowledged, before.acknowledged);
  assert.deepEqual(afterApply.observed, before.observed);
  // a report is observed and nothing else
  w.now += 5;
  w.deviceReport('dev-6', { tx: 22 });
  const afterReport = entryOf(w, 'dev-6', 'tx');
  assert.deepEqual(afterReport.observed, { value: 22, reported_at: w.now });
  assert.deepEqual(afterReport.acknowledged, before.acknowledged);
  assert.deepEqual(afterReport.desired, afterApply.desired);
  // a delivery, an open and every answer that is not the device's signed result naming the job change no acknowledgement
  w.deliver(j);
  w.deviceEvent(j, { kind: 'open' });
  for (const ev of [{ kind: 'result', signed: signedFor('dev-6', 'config.apply', j, { tx: { ok: true } }, 'dev-1') }, { kind: 'result', signed: signedFor('dev-6', 'config.apply', 'job-77', { tx: { ok: true } }) }, { kind: 'result', signed: signedFor('dev-6', 'power.saving', j, { tx: { ok: true } }) }, { kind: 'result', data: { kind: 'config' } }, { kind: 'result', signed: 'not a signed result' }, { kind: 'result', signed: signResult(syntheticKey('dev-6'), 'config.apply', { job_id: j, results: null }) }]) {
    assert.deepEqual(w.deviceEvent(j, ev), { applied: false, reason: 'unsigned' }, JSON.stringify(ev).slice(0, 80));
    assert.deepEqual(entryOf(w, 'dev-6', 'tx').acknowledged, before.acknowledged);
  }
  // a tampered signed result is not the device's
  const good = signedFor('dev-6', 'config.apply', j, { tx: { ok: true } });
  assert.deepEqual(w.deviceEvent(j, { kind: 'result', signed: good.replace('"ok":true', '"ok":false') }), { applied: false, reason: 'unsigned' });
  w.now += 5;
  assert.deepEqual(w.deviceEvent(j, { kind: 'result', signed: good }), { applied: true, state: 'succeeded' });
  const done = entryOf(w, 'dev-6', 'tx');
  assert.deepEqual(done.acknowledged, { value: 22, at: w.now });
  assert.deepEqual(done.desired, afterApply.desired);
  assert.deepEqual(done.observed, afterReport.observed);
  // the answer holds the three states with their own members only, never one merged value
  for (const e of w.getConfiguration('u-owner-a', 'dev-6').body.keys) {
    assert.deepEqual(Object.keys(e).filter((k) => !['writable', 'reason'].includes(k)), ['key', 'desired', 'acknowledged', 'observed']);
    if (e.desired) assert.deepEqual(Object.keys(e.desired), ['value', 'set_at', 'job_id']);
    if (e.acknowledged) assert.deepEqual(Object.keys(e.acknowledged), ['value', 'at']);
    if (e.observed) assert.deepEqual(Object.keys(e.observed), ['value', 'reported_at']);
  }
  // a stored state shows its own members and nothing else the Backend keeps beside them
  const extra = world({ devices: { 'dev-6': { config: { tx: { desired: { value: 20, set_at: 1, job_id: 'job-900', by: 'u-owner-a' }, acknowledged: { value: 17, at: 2, signature: 'x' }, observed: { value: 17, reported_at: 3, raw: 'tx 17' } } } } } });
  assert.deepEqual(entryOf(extra, 'dev-6', 'tx'), { key: 'tx', desired: { value: 20, set_at: 1, job_id: 'job-900' }, acknowledged: { value: 17, at: 2 }, observed: { value: 17, reported_at: 3 }, writable: 'available' });
  // a key with no state is null in all three, not filled from another key or another state
  assert.deepEqual(entryOf(w, 'dev-6', 'txdelay'), { key: 'txdelay', desired: null, acknowledged: null, observed: null, writable: 'available' });
  const af = entryOf(w, 'dev-6', 'af');
  assert.equal(af.desired, null);
  const name = entryOf(w, 'dev-6', 'name');
  assert.deepEqual([name.desired, name.acknowledged], [null, null]);
  const fm = entryOf(w, 'dev-6', 'flood.max');
  assert.equal(fm.observed, null);
});

test('each key is checked as the firmware checks it: its type, both edges of its range, its format', () => {
  const table = {
    radio: [['869.618,62.5,8,8', '100,7,5,5', '1000,500,12,8'], ['99,125,8,8', '869.5,6,8,8', '869.5,501,8,8', '869.5,250,4,5', '869.5,250,13,5', '869.5,250,8,4', '869.5,250,8,9', '869.5,250,8', '869.5,250,8,8,1', '-869.5,250,8,8', '869.5,250,8,8 ', 869.5, '1e3,250,8,8']],
    tx: [[-9, 0, 30], [-10, 31, 20.5, '20', true, null]],
    af: [[0, 9, 0.2, 4.5], [-0.1, 9.01, '9', 1e-7, 0.12345678901, null]],
    'agc.reset.interval': [[0, 1020], [-1, 1021, 1.5]],
    txdelay: [[0, 2, 1.25], [2.01, -1, '1']],
    'direct.txdelay': [[0, 2], [2.5, -0.5]],
    rxdelay: [[0, 20, 19.5], [20.5, -1]],
    'path.hash.mode': [[0, 1, 2], [3, -1, 0.5]],
    'multi.acks': [[0, 1], [2, -1, true]],
    'loop.detect': [['off', 'minimal', 'moderate', 'strict'], ['Off', 'loose', '', 0]],
    'flood.max': [[0, 64], [65, -1, 1.5]],
    'flood.max.advert': [[0, 64], [65, -1]],
    'flood.max.unscoped': [[0, 64], [65, -1]],
    'advert.interval': [[0, 60, 240, 121], [1, 59, 241, -1, 60.5]],
    'flood.advert.interval': [[0, 3, 168], [1, 2, 169, -1]],
    name: [['a', 'x'.repeat(31), 'Hilltop repeater', 'é'.repeat(15)], ['', 'x'.repeat(32), 'é'.repeat(16), 12, null]],
    lat: [[-90, 90, 0, 45.123456], [-90.5, 90.5, '45', 1e-7, 1.12345678901]],
    lon: [[-180, 180, 0], [-180.5, 180.5, '0']],
    'region.default': [['north', null, '#hashtag', '$private', 'a1-b2', 'x'.repeat(30), 'Über'], ['', 'x'.repeat(31), 'bad name', 'a.b', '*', 'a/b', 5, { name: 'north' }]],
    'region.flood': [[{ name: 'north', flood: 'allow' }, { name: '*', flood: 'deny' }], [{ name: 'north' }, { name: 'north', flood: 'maybe' }, { name: 'bad name', flood: 'allow' }, { name: 'north', flood: 'deny', parent: '*' }, 'north', null, [], { flood: 'deny' }]],
    'region.put': [[{ name: 'south' }, { name: 'south', parent: '*' }, { name: 'south', parent: 'north', flood: 'deny' }], [{ name: '*' }, { name: 'south', parent: 'bad name' }, { name: 'south', flood: 'maybe' }, { name: 'south', extra: 1 }, { parent: '*' }, 'south', null, []]],
    'power.saving.set': [[true, false], ['on', 1, 0, null]],
    'radio.fem.rxgain': [[true, false], ['on', 1]],
  };
  assert.deepEqual(Object.keys(table).sort(), Object.keys(CONFIG_KEYS).sort(), 'every key of the catalogue is checked here');
  for (const [key, [good, badValues]] of Object.entries(table)) {
    for (const v of good) assert.equal(configValueOk(key, v), true, `${key} takes ${JSON.stringify(v)}`);
    for (const v of badValues) assert.equal(configValueOk(key, v), false, `${key} refuses ${JSON.stringify(v)}`);
  }
  // the preview says the same: an edge is valid, one past it invalid with the key's range
  const w = world();
  const p = w.previewOperation('u-owner-a', 'dev-6', cfgBody('config.apply', [['tx', 30], ['flood.max', 65], ['advert.interval', 59]])).body.change;
  assert.deepEqual(p.changes.map((x) => [x.key, x.validity, x.range]), [['tx', 'valid', undefined], ['flood.max', 'invalid', CONFIG_KEYS['flood.max'].range], ['advert.interval', 'invalid', CONFIG_KEYS['advert.interval'].range]]);
  assert.equal(p.applicable, false);
});

test('a list of changes names 1 to 16 keys, each once, each a key of its kind, each a key and a value and nothing else', () => {
  const ask = (body, dev = 'dev-6') => world().previewOperation('u-owner-a', dev, body);
  const keys = Object.keys(CONFIG_KEYS).filter((k) => CONFIG_KEYS[k].kind === 'config.apply' && CONFIG_KEYS[k].roles.includes('repeater'));
  assert.ok(keys.length > CONFIG_CHANGES_MAX, 'a Repeater has more keys of config.apply than one preview takes');
  assert.equal(CONFIG_CHANGES_MAX, 16);
  const n = (count) => cfgBody('config.apply', keys.slice(0, count).map((k) => [k, 1]));
  assert.equal(ask(n(1)).status, 200);
  assert.equal(ask(n(CONFIG_CHANGES_MAX)).status, 200);
  assert.equal(ask(n(CONFIG_CHANGES_MAX + 1)).error.code, 'invalid_value');
  assert.equal(ask(n(0)).error.code, 'invalid_value');
  assert.equal(ask(cfgBody('config.apply', [['tx', 20], ['af', 8], ['tx', 21]])).error.code, 'invalid_value');
  assert.equal(ask(cfgBody('config.apply', [['region.default', 'north']])).error.code, 'invalid_value');
  assert.equal(ask(cfgBody('region.set', [['tx', 20]])).error.code, 'invalid_value');
  assert.equal(ask(cfgBody('power.saving', [['region.default', 'north']])).error.code, 'invalid_value');
  assert.equal(ask(cfgBody('config.apply', [['wifi.profile.1.pwd', 'x']])).error.code, 'invalid_value');
  assert.equal(ask(cfgBody('config.apply', [['toString', 'x']])).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply', changes: [{ key: 'tx' }] }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply', changes: [{ key: 'tx', value: 20, note: 'x' }] }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply', changes: [['tx', 20]] }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply', changes: [null] }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply', changes: [{ key: 5, value: 20 }] }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply', changes: { tx: 20 } }).error.code, 'invalid_value');
  assert.equal(ask({ operation: 'config.apply' }).error.code, 'invalid_value');
  // a value null is a value: a region default of none
  assert.equal(ask(cfgBody('region.set', [['region.default', null]])).body.change.changes[0].validity, 'valid');
  // the shape is checked once the caller is known to be the device's owner: anyone else is told what the device rule tells them
  assert.equal(world().previewOperation('u-outsider', 'dev-6', n(0)).error.code, 'not_found');
  assert.equal(world().previewOperation('u-user-1', 'dev-1', n(0)).error.code, 'forbidden');
  assert.equal(world().previewOperation('u-owner-a', 'dev-3', n(0)).error.code, 'unsupported');
});

test('a change\'s validity: unsupported for a key the role lacks or that has no remote form, before a bad value; unchanged only when equal to the acknowledged value', () => {
  const w = world();
  const ch = (dev, body) => w.previewOperation('u-owner-a', dev, body).body.change;
  const c1 = ch('dev-1', cfgBody('config.apply', [['flood.max', 999], ['lat', 'x'], ['radio.fem.rxgain', 'x'], ['tx', 22], ['name', 'Synthetic node one']]));
  assert.deepEqual(c1.changes.map((x) => [x.key, x.validity]), [['flood.max', 'unsupported'], ['lat', 'unsupported'], ['radio.fem.rxgain', 'unsupported'], ['tx', 'unchanged'], ['name', 'unchanged']]);
  assert.equal(c1.changes[0].reason, 'This operation does not apply to a device of this role.');
  assert.match(c1.changes[2].reason, /^USB console only/);
  for (const x of c1.changes.slice(0, 2)) assert.deepEqual([x.desired, x.acknowledged, x.observed], [null, null, null], x.key);
  // unchanged is against the acknowledged value, not the desired or the observed one
  const c2 = ch('dev-6', cfgBody('config.apply', [['tx', 20], ['loop.detect', 'moderate'], ['flood.max', 32]]));
  assert.deepEqual(c2.changes.map((x) => [x.key, x.validity]), [['tx', 'valid'], ['loop.detect', 'valid'], ['flood.max', 'unchanged']]);
  assert.equal(c2.applicable, true);
  // an unchanged change is sent with the others
  const a = cfgApply(w, 'dev-6', cfgBody('config.apply', [['flood.max', 32], ['tx', 21]]));
  assert.deepEqual(a.body.job.config.changes.map((x) => x.key), ['flood.max', 'tx']);
  // the region keys compare whole values
  const w2 = world();
  assert.equal(w2.previewOperation('u-owner-a', 'dev-6', cfgBody('region.set', [['region.default', 'north']])).body.change.changes[0].validity, 'unchanged');
  assert.equal(w2.previewOperation('u-owner-a', 'dev-6', cfgBody('region.set', [['region.default', 'North']])).body.change.changes[0].validity, 'valid');
});

test('a preview that is not applicable is never applied: unsupported before invalid, after the checks every apply makes and before the confirmation, and nothing is set', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  const mk = (dev, changes) => w.previewOperation('u-owner-a', dev, cfgBody('config.apply', changes)).body;
  const inv = mk('dev-6', [['tx', 31]]);
  const uns = mk('dev-1', [['lat', 1], ['tx', 99]]);
  assert.equal(inv.change.applicable, false);
  assert.equal(uns.change.applicable, false);
  // the preview checks come first: another caller is not told what is wrong with it
  assert.equal(w.applyPreview('u-owner-a2', inv.preview_id, { idempotency_key: 'k', confirm_token: inv.confirm_token }).error.code, 'preview_not_found');
  assert.equal(w.applyPreview('u-owner-a', inv.preview_id, {}).error.code, 'bad_request');
  // then the refusal, before the confirmation is even looked at
  assert.equal(w.applyPreview('u-owner-a', inv.preview_id, { idempotency_key: 'k1' }).error.code, 'invalid_value');
  assert.equal(w.applyPreview('u-owner-a', inv.preview_id, { idempotency_key: 'k1', confirm_token: inv.confirm_token }).error.code, 'invalid_value');
  assert.equal(w.applyPreview('u-owner-a', uns.preview_id, { idempotency_key: 'k2', confirm_token: uns.confirm_token }).error.code, 'unsupported');
  assert.equal(w.jobs.length, 0);
  assert.equal(w.audit.length, 0);
  assert.equal(w.revOf('dev-6'), 0);
  assert.equal(entryOf(w, 'dev-6', 'tx').desired.value, 20);
  // a stale preview is stale first, as for every apply
  const later = mk('dev-6', [['tx', 31]]);
  w.bump('dev-6');
  assert.equal(w.applyPreview('u-owner-a', later.preview_id, { idempotency_key: 'k3', confirm_token: later.confirm_token }).error.code, 'stale_preview');
});

test('each change of a job ends in its own outcome: applied only on the device\'s signed word in a job that succeeded, refused with a reason, unknown otherwise', () => {
  const start = (changes = [['tx', 22], ['af', 8], ['name', 'Hilltop repeater']]) => { const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } }); const j = cfgApply(w, 'dev-6', cfgBody('config.apply', changes)).body.job.id; return { w, j, job: () => w.jobs.find((x) => x.id === j) }; };
  const outcomes = (job) => job.config.changes.map((x) => [x.key, x.outcome, x.reason]);
  // the signed word, key by key; a word that is neither is unknown; a reason the firmware would not give is "refused"
  let t = start();
  t.w.deliver(t.j);
  t.w.deviceEvent(t.j, { kind: 'result', signed: signedFor('dev-6', 'config.apply', t.j, { tx: { ok: true }, af: { ok: false, error: 'remote-limited' }, name: { ok: 'yes' } }) });
  assert.deepEqual(outcomes(t.job()), [['tx', 'applied', undefined], ['af', 'refused', 'remote-limited'], ['name', 'unknown', undefined]]);
  assert.equal(t.job().state, 'succeeded');
  assert.equal(entryOf(t.w, 'dev-6', 'tx').acknowledged.value, 22);
  assert.equal(entryOf(t.w, 'dev-6', 'af').acknowledged.value, 9);
  assert.equal(entryOf(t.w, 'dev-6', 'name').acknowledged, null);
  t = start([['tx', 22]]);
  t.w.deliver(t.j);
  t.w.deviceEvent(t.j, { kind: 'result', signed: signedFor('dev-6', 'config.apply', t.j, { tx: { ok: false, error: 'Not A Reason!' } }) });
  assert.deepEqual(outcomes(t.job()), [['tx', 'refused', 'refused']]);
  // the device's refusal of the whole request
  t = start();
  t.w.deliver(t.j);
  t.w.deviceEvent(t.j, { kind: 'refused', code: 'confirm-required' });
  assert.deepEqual(outcomes(t.job()).map((x) => [x[1], x[2]]), [['refused', 'confirm-required'], ['refused', 'confirm-required'], ['refused', 'confirm-required']]);
  t = start([['tx', 22]]);
  t.w.deliver(t.j);
  t.w.deviceEvent(t.j, { kind: 'refused' });
  assert.deepEqual(outcomes(t.job()), [['tx', 'refused', 'refused']]);
  // the device's failure and its unknown, the abandon deadline: unknown, never applied
  for (const end of [(x) => x.w.deviceEvent(x.j, { kind: 'failed' }), (x) => x.w.deviceEvent(x.j, { kind: 'unknown' }), (x) => { x.w.now += ABANDON_S; x.w.sweepJobs(); }]) {
    t = start([['tx', 22]]);
    t.w.deliver(t.j);
    t.w.deviceEvent(t.j, { kind: 'open' });
    end(t);
    assert.deepEqual(outcomes(t.job()), [['tx', 'unknown', undefined]]);
    assert.equal(entryOf(t.w, 'dev-6', 'tx').acknowledged.value, 17);
    assert.equal(entryOf(t.w, 'dev-6', 'tx').desired.value, 22);
  }
  // the abandon deadline is exact
  t = start([['tx', 22]]);
  t.w.deliver(t.j);
  t.w.now += ABANDON_S - 1;
  t.w.sweepJobs();
  assert.deepEqual(outcomes(t.job()), [['tx', 'pending', undefined]]);
  // never delivered: cancelled, expired, refused on authority
  t = start([['tx', 22]]);
  t.w.cancelJob('u-owner-a', t.j);
  assert.deepEqual(outcomes(t.job()), [['tx', 'refused', 'not_delivered']]);
  t = start([['tx', 22]]);
  t.w.now += JOB_TTL_S;
  t.w.sweepJobs();
  assert.equal(t.job().state, 'expired');
  assert.deepEqual(outcomes(t.job()), [['tx', 'refused', 'not_delivered']]);
  t = start([['tx', 22]]);
  t.w.fleets['fl-a'].owners = ['u-owner-a2'];
  assert.deepEqual(t.w.deliver(t.j), { delivered: false, reason: 'authority' });
  assert.deepEqual(outcomes(t.job()), [['tx', 'refused', 'not_delivered']]);
  // once the device said the job runs, it can no longer say nothing ran: a refusal then is ignored and the change stays pending
  t = start([['tx', 22]]);
  t.w.deliver(t.j);
  t.w.deviceEvent(t.j, { kind: 'open' });
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'refused', code: 'confirm-required' }), { applied: false, reason: 'out_of_order' });
  assert.deepEqual([t.job().state, ...outcomes(t.job())[0]], ['running', 'tx', 'pending', undefined]);
  assert.deepEqual(t.w.invariants([]), []);
  // a job after dispatch is not cancelled
  t = start([['tx', 22]]);
  t.w.deliver(t.j);
  assert.equal(t.w.cancelJob('u-owner-a', t.j).error.code, 'not_cancellable');
  assert.deepEqual(outcomes(t.job()), [['tx', 'pending', undefined]]);
  // a signed result before the job left is not taken
  t = start([['tx', 22]]);
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'result', signed: signedFor('dev-6', 'config.apply', t.j, { tx: { ok: true } }) }), { applied: false, reason: 'not_dispatched' });
  assert.equal(entryOf(t.w, 'dev-6', 'tx').acknowledged.value, 17);
  // the region and power kinds take their own signed word only
  const w = world();
  const rj = cfgApply(w, 'dev-6', cfgBody('region.set', [['region.default', 'south']])).body.job.id;
  w.deliver(rj);
  assert.equal(w.deviceEvent(rj, { kind: 'result', signed: signedFor('dev-6', 'config.apply', rj, { 'region.default': { ok: true } }) }).reason, 'unsigned');
  assert.equal(w.deviceEvent(rj, { kind: 'result', signed: signedFor('dev-6', 'region.set', rj, { 'region.default': { ok: true } }) }).state, 'succeeded');
  assert.equal(entryOf(w, 'dev-6', 'region.default').acknowledged.value, 'south');
});

test('a reboot is confirmed only by the device\'s return: an acknowledgement, a result and a report are not one, and a reboot never seen to return is unknown', () => {
  const start = (patch) => { const w = world(patch); const a = cfgApply(w, 'dev-6', { operation: 'device.reboot' }); assert.equal(a.status, 202); return { w, j: a.body.job.id, job: () => w.jobs.find((x) => x.id === a.body.job.id) }; };
  const p = world().previewOperation('u-owner-a', 'dev-6', { operation: 'device.reboot' });
  assert.deepEqual(p.body.change, { consequence: 'offline_until_return' });
  let t = start();
  assert.deepEqual(t.job().reboot, { phase: 'requested' });
  assert.deepEqual(t.job().args, {});
  assert.equal(t.w.audit.at(-1).action, 'reboot_requested');
  assert.equal(t.w.audit.at(-1).config_keys, undefined);
  t.w.deliver(t.j);
  assert.deepEqual(t.job().reboot, { phase: 'requested' });
  t.w.deviceEvent(t.j, { kind: 'open' });
  assert.deepEqual([t.job().state, t.job().reboot.phase], ['running', 'rebooting']);
  assert.equal(t.w.deviceEvent(t.j, { kind: 'result', data: { kind: 'health' } }).reason, 'wrong_result');
  assert.equal(t.w.deviceEvent(t.j, { kind: 'result', signed: signedFor('dev-6', 'device.reboot', t.j, {}) }).reason, 'wrong_result');
  t.w.deviceReport('dev-6', { tx: 17 });
  t.w.deviceHello('dev-6', { firmware_version: '0.3.20' });
  assert.deepEqual([t.job().state, t.job().reboot.phase], ['running', 'rebooting']);
  // a hello without a boot counter higher than at dispatch is no return, the device's own hello outside the job included
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20' }), { applied: false, reason: 'no_boot_evidence' });
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: 4 }), { applied: false, reason: 'no_boot_evidence' });
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: '5' }), { applied: false, reason: 'no_boot_evidence' });
  assert.deepEqual([t.job().state, t.job().reboot.phase], ['running', 'rebooting']);
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: 5 }), { applied: true, state: 'succeeded' });
  assert.deepEqual([t.job().state, t.job().outcome.reason, t.job().reboot.phase, t.w.devices['dev-6'].boot], ['succeeded', 'device_final', 'confirmed', 5]);
  // before the acknowledgement a hello, even with a higher counter, leaves the job as it is: a reconnect after a blip is not a reboot
  t = start();
  t.w.deliver(t.j);
  assert.deepEqual(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: 9 }), { applied: false, reason: 'out_of_order' });
  assert.deepEqual([t.job().state, t.job().reboot.phase], ['dispatched', 'requested']);
  // the counter compared is the one the device had when the request left, not a later one
  t = start();
  t.w.deviceHello('dev-6', { firmware_version: '0.3.20', boot: 7 });
  t.w.deliver(t.j);
  t.w.deviceHello('dev-6', { firmware_version: '0.3.20', boot: 8 });
  t.w.deviceEvent(t.j, { kind: 'open' });
  assert.equal(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: 7 }).reason, 'no_boot_evidence');
  assert.equal(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: 8 }).state, 'succeeded');
  // a device whose boot counter is not known cannot prove a reboot
  t = start({ devices: { 'dev-6': { boot: null } } });
  t.w.deliver(t.j);
  t.w.deviceEvent(t.j, { kind: 'open' });
  assert.equal(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20', boot: 1 }).reason, 'no_boot_evidence');
  // never seen to return; refused; failed; cancelled: not confirmed
  for (const end of [(x) => { x.w.deviceEvent(x.j, { kind: 'open' }); x.w.now += ABANDON_S; x.w.sweepJobs(); }, (x) => x.w.deviceEvent(x.j, { kind: 'refused' }), (x) => x.w.deviceEvent(x.j, { kind: 'failed' }), (x) => x.w.deviceEvent(x.j, { kind: 'unknown' })]) {
    t = start();
    t.w.deliver(t.j);
    end(t);
    assert.notEqual(t.job().state, 'succeeded');
    assert.equal(t.job().reboot.phase, 'not_confirmed');
    assert.equal(t.w.deviceEvent(t.j, { kind: 'hello', firmware_version: '0.3.20' }).reason, 'terminal');
  }
  t = start();
  t.w.cancelJob('u-owner-a', t.j);
  assert.equal(t.job().reboot.phase, 'not_confirmed');
  // the device must advertise it, and an update open on it makes it busy
  assert.equal(world().previewOperation('u-owner-a', 'dev-2', { operation: 'device.reboot' }).error.code, 'unsupported');
  assert.equal(world({ devices: { 'dev-6': { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } } } }).previewOperation('u-owner-a', 'dev-6', { operation: 'device.reboot' }).error.code, 'device_busy');
  assert.equal(world({ devices: { 'dev-6': { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } } } }).previewOperation('u-owner-a', 'dev-6', cfgBody('config.apply', [['tx', 20]])).error.code, 'device_busy');
  assert.equal(world({ devices: { 'dev-6': { update: { job_id: 'job-9', release_id: 'rel-3', phase: 'queued' } } } }).previewOperation('u-owner-a', 'dev-6', cfgBody('power.saving', [['power.saving.set', true]])).error.code, 'device_busy');
});

test('the kinds of a change: each needs its capability, region and power saving a Repeater, and one apply is one job of that kind with its keys audited', () => {
  const w = world();
  for (const [op, cap] of [['config.apply', 'config.apply'], ['region.set', 'region.set'], ['power.saving', 'power.saving']]) {
    assert.equal(CONFIG_KINDS[op].capability, cap);
    const caps = WORLD.devices['dev-6'].capabilities.filter((c) => c !== cap);
    const x = world({ devices: { 'dev-6': { capabilities: caps } } });
    const key = Object.keys(CONFIG_KEYS).find((k) => CONFIG_KEYS[k].kind === op && CONFIG_KEYS[k].remote);
    const r = x.previewOperation('u-owner-a', 'dev-6', cfgBody(op, [[key, 1]]));
    assert.equal(r.error?.code, 'unsupported', `${op} without ${cap}`);
    assert.equal(r.error.message, 'The device does not advertise that it can do this.');
    assert.equal(entryOf(x, 'dev-6', key).writable, 'unsupported');
    assert.equal(entryOf(x, 'dev-6', key).reason, 'The device does not advertise that it can do this.');
  }
  for (const op of ['region.set', 'power.saving']) {
    const r = world({ devices: { 'dev-1': { capabilities: [...WORLD.devices['dev-1'].capabilities, 'region.set', 'power.saving'] } } }).previewOperation('u-owner-a', 'dev-1', cfgBody(op, [[op === 'region.set' ? 'region.default' : 'power.saving.set', true]]));
    assert.equal(r.error.code, 'unsupported', op);
    assert.equal(r.error.message, 'This operation does not apply to a device of this role.');
  }
  const a = cfgApply(w, 'dev-6', cfgBody('config.apply', [['tx', 22], ['name', 'Hilltop repeater']]));
  assert.equal(a.status, 202);
  assert.equal(a.body.job.operation, 'config.apply');
  assert.deepEqual(a.body.job.args, { changes: [{ key: 'tx', value: 22 }, { key: 'name', value: 'Hilltop repeater' }] });
  assert.deepEqual(w.audit.at(-1), { id: 'aud-1', at: w.now, actor_id: 'u-owner-a', action: 'config_requested', device_id: 'dev-6', fleet_id: 'fl-a', job_id: a.body.job.id, preview_id: 'prv-1', config_keys: ['tx', 'name'], request_id: w.audit.at(-1).request_id });
  assert.ok(!JSON.stringify(w.audit).includes('Hilltop'), 'the audit names keys, never values');
  assert.equal(a.body.device_rev, 1);
  assert.equal(w.jobs.length, 1);
  // the confirmation token is bound to what the preview names
  w.cancelJob('u-owner-a', a.body.job.id);
  const p1 = w.previewOperation('u-owner-a', 'dev-6', cfgBody('config.apply', [['tx', 23]])).body;
  const p2 = w.previewOperation('u-owner-a', 'dev-6', cfgBody('config.apply', [['tx', 24]])).body;
  assert.notEqual(p1.confirm_token, p2.confirm_token);
  assert.equal(w.applyPreview('u-owner-a', p1.preview_id, { idempotency_key: 'kx', confirm_token: p2.confirm_token }).error.code, 'confirmation_invalid');
});

test('a Companion\'s position is in no answer, preview, job or audit entry, stored, reported or asked for; a Repeater\'s is read and written', () => {
  const w = world();
  assert.ok(!('lat' in Object.fromEntries(w.getConfiguration('u-owner-a', 'dev-1').body.keys.map((x) => [x.key, x]))));
  w.deviceReport('dev-1', { lat: 6.6666661, lon: 7.7777771 });
  assert.ok(w.privateLiterals().includes('6.6666661') && w.privateLiterals().includes('1.2345678'));
  const text = () => JSON.stringify([w.getConfiguration('u-owner-a', 'dev-1').body, [...w.previews.values()], w.jobs, w.audit]);
  const pv = w.previewOperation('u-owner-a', 'dev-1', cfgBody('config.apply', [['lat', 3.5], ['lon', 4.5], ['tx', 21]]));
  assert.deepEqual(pv.body.change.changes.slice(0, 2).map((x) => [x.key, x.desired, x.acknowledged, x.observed, x.validity]), [['lat', null, null, null, 'unsupported'], ['lon', null, null, null, 'unsupported']]);
  assert.equal(w.applyPreview('u-owner-a', pv.body.preview_id, { idempotency_key: 'k', confirm_token: pv.body.confirm_token }).error.code, 'unsupported');
  for (const s of ['1.2345678', '2.3456789', '6.6666661', '7.7777771']) assert.ok(!text().includes(s), s);
  assert.deepEqual(w.invariants([]), []);
  assert.equal(w.devices['dev-1'].config.lat.desired, null, 'a Companion\'s position is never written');
  // a Repeater's
  const a = cfgApply(w, 'dev-6', cfgBody('config.apply', [['lat', -12.5], ['lon', 33.25]]));
  w.deliver(a.body.job.id);
  w.deviceEvent(a.body.job.id, { kind: 'result', signed: signedFor('dev-6', 'config.apply', a.body.job.id, { lat: { ok: true }, lon: { ok: true } }) });
  assert.deepEqual([entryOf(w, 'dev-6', 'lat').acknowledged.value, entryOf(w, 'dev-6', 'lon').acknowledged.value], [-12.5, 33.25]);
  // the checks name a Companion's position in a configuration answer, whatever its value
  const body = clone(w.getConfiguration('u-owner-a', 'dev-1').body);
  body.keys.push({ key: 'lat', desired: null, acknowledged: null, observed: { value: 99, reported_at: 1 }, writable: 'available' });
  assert.ok(w.configurationProblems('dev-1', body).some((m) => /the Companion dev-1 holds its position \(lat\)/.test(m)));
  assert.ok(w.configurationProblems('dev-1', body).some((m) => /holds lat, which a companion does not have/.test(m)));
});

test('no secret is in any answer, preview, job or audit entry: stored or reported, it is held and never shown, and a change cannot name one', () => {
  const w = world();
  for (const s of SECRETS) assert.ok(w.privateLiterals().includes(s), `planted: ${s}`);
  // a stored value too short to be told apart from any other text is not a literal the checks look for (it would match anywhere)
  const short = world();
  short.deviceReport('dev-6', { 'wifi.profile.4.pwd': 'k9' });
  assert.ok(!short.privateLiterals().includes('k9'));
  w.deviceReport('dev-6', { 'mqtt.profile.2.user': 'PLANTED-REPORTED-USER-77', 'wifi.profile.3.pwd': { nested: 'PLANTED-NESTED-SECRET-88' } });
  assert.ok(w.privateLiterals().includes('PLANTED-REPORTED-USER-77'));
  assert.ok(w.privateLiterals().some((x) => x.includes('PLANTED-NESTED-SECRET-88')));
  const a = cfgApply(w, 'dev-6', cfgBody('config.apply', [['tx', 22]]));
  w.deliver(a.body.job.id);
  w.deviceEvent(a.body.job.id, { kind: 'result', signed: signedFor('dev-6', 'config.apply', a.body.job.id, { tx: { ok: true }, 'wifi.profile.1.pwd': { ok: true } }) });
  const all = JSON.stringify([w.getConfiguration('u-owner-a', 'dev-6').body, w.getConfiguration('u-owner-a', 'dev-1').body, [...w.previews.values()], w.jobs, w.audit, w.getJob('u-owner-a', a.body.job.id).body, w.readAudit('u-owner-a', { device_id: 'dev-6' }).body]);
  for (const s of [...SECRETS, 'PLANTED-REPORTED-USER-77', 'PLANTED-NESTED-SECRET-88']) assert.ok(!all.includes(s), s);
  assert.equal(w.devices['dev-6'].config['wifi.profile.1.pwd'].acknowledged, null, 'a signed word on a key that was not asked for writes nothing');
  assert.deepEqual(w.invariants([]), []);
  for (const k of ['wifi.profile.1.pwd', 'mqtt.profile.1.pwd', 'mqtt.profile.1.user', 'channel.key', 'password', 'prv.key']) {
    assert.ok(!(k in CONFIG_KEYS), k);
    assert.equal(world().previewOperation('u-owner-a', 'dev-6', cfgBody('config.apply', [[k, 'x']])).error.code, 'invalid_value', k);
  }
  // the checks name a leak into an answer, a job and the audit
  const body = clone(w.getConfiguration('u-owner-a', 'dev-6').body);
  body.keys[0].observed = { value: SECRETS[0], reported_at: 1 };
  assert.ok(w.configurationProblems('dev-6', body).some((m) => /carries a key, a secret, a location or a message text/.test(m)));
  const body2 = clone(w.getConfiguration('u-owner-a', 'dev-6').body);
  body2.keys.push({ key: 'wifi.profile.1.pwd', desired: null, acknowledged: null, observed: null, writable: 'available' });
  assert.ok(w.configurationProblems('dev-6', body2).some((m) => /not a key of the catalogue/.test(m)));
  const body3 = clone(w.getConfiguration('u-owner-a', 'dev-6').body);
  body3.keys.push(clone(body3.keys[0]));
  assert.ok(w.configurationProblems('dev-6', body3).some((m) => /holds radio twice/.test(m)));
  const x = world();
  const j = cfgApply(x, 'dev-6', cfgBody('config.apply', [['tx', 22]])).body.job.id;
  x.jobs.find((y) => y.id === j).config.changes[0].value = SECRETS[1];
  assert.ok(x.invariants([]).some((m) => /is in a job/.test(m)));
  const y = world();
  y.audit.push({ id: 'aud-9', at: 0, actor_id: 'u-owner-a', action: 'config_requested', config_keys: ['tx'], note: SECRETS[2], request_id: 'req-9' });
  assert.ok(y.invariants([]).some((m) => /in the audit, an event or a preview/.test(m)));
});

test('the invariants name a change applied in a job that did not succeed, a pending change in a job that ended, a settled change in one that has not, a reboot confirmed without success, and keys on an entry that is not a configuration request', () => {
  const broken = (op, edit, re) => { const w = world(); const j = cfgApply(w, 'dev-6', op === 'device.reboot' ? { operation: op } : cfgBody(op, [['tx', 22]])).body.job.id; edit(w, w.jobs.find((x) => x.id === j)); const m = w.invariants([]); assert.ok(m.some((s) => re.test(s)), `${re}: ${JSON.stringify(m)}`); };
  const fine = world();
  fine.cancelJob('u-owner-a', cfgApply(fine, 'dev-6', cfgBody('config.apply', [['tx', 22]])).body.job.id);
  cfgApply(fine, 'dev-6', { operation: 'device.reboot' });
  assert.deepEqual(fine.invariants([]), []);
  broken('config.apply', (w, j) => { j.config.changes[0].outcome = 'applied'; }, /shows tx applied while it is accepted/);
  broken('config.apply', (w, j) => { w.move(j, 'unknown', 'abandon_deadline'); j.config.changes[0].outcome = 'applied'; }, /shows tx applied while it is unknown/);
  broken('config.apply', (w, j) => { j.config.changes[0].outcome = 'refused'; }, /shows tx refused while it is accepted/);
  broken('config.apply', (w, j) => { j.state = 'cancelled'; j.history.push('cancelled'); j.outcome = { reason: 'caller_before_dispatch' }; }, /shows tx pending while it is cancelled/);
  broken('device.reboot', (w, j) => { j.reboot.phase = 'confirmed'; }, /shows a reboot confirmed while it is accepted/);
  broken('device.reboot', (w, j) => { w.deliver(j.id); w.deviceEvent(j.id, { kind: 'open' }); w.deviceEvent(j.id, { kind: 'hello', boot: 5 }); j.reboot.phase = 'rebooting'; }, /shows a reboot rebooting while it is succeeded/);
  broken('device.reboot', (w, j) => { w.move(j, 'cancelled', 'caller_before_dispatch'); j.reboot.phase = 'requested'; }, /ended cancelled and its reboot is requested/);
  broken('device.reboot', (w) => { w.audit.at(-1).config_keys = ['tx']; }, /names keys without being a configuration request/);
  broken('config.apply', (w) => { delete w.audit.at(-1).config_keys; }, /names keys without being a configuration request, or is one that names none/);
});

test('the replay checks every configuration answer: a leak, a key of another role, a key twice and a Companion\'s position are refused', () => {
  const run = (impl, id, re) => {
    const orig = Backend.prototype.getConfiguration;
    Backend.prototype.getConfiguration = impl(orig);
    try {
      const m = replayCase(findCase(clone(doc('config')), id), buildContext());
      assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m).slice(0, 600)}`);
    } finally { Backend.prototype.getConfiguration = orig; }
  };
  for (const id of ['cfg-01', 'cfg-02', 'cfg-26', 'cfg-27']) assert.deepEqual(replayCase(findCase(clone(doc('config')), id), buildContext()), [], id);
  const patch = (fn) => (orig) => function getConfiguration(actor, dev) { const r = orig.call(this, actor, dev); if (r.body?.keys) fn(r.body, this.devices[dev]); return r; };
  run(patch((b) => { b.keys[0].observed = { value: 'PLANTED-WIFI-PASSWORD-W4K', reported_at: 1 }; }), 'cfg-01', /carries a key, a secret, a location or a message text/);
  run(patch((b, d) => { if (d.role === 'companion') b.keys.push({ key: 'lat', desired: null, acknowledged: null, observed: null, writable: 'available' }); }), 'cfg-02', /holds its position \(lat\)/);
  run(patch((b, d) => { if (d.role === 'companion') b.keys.push({ key: 'flood.max', desired: null, acknowledged: null, observed: null, writable: 'available' }); }), 'cfg-02', /holds flood\.max, which a companion does not have/);
  run(patch((b) => { b.keys.push(clone(b.keys[1])); }), 'cfg-01', /holds tx twice/);
});

test('the validator refuses a key catalogue, a bound, a validity, an outcome or a phase that differs from the reference, in the document, the profile or the README', () => {
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replace('enum: [radio, tx, af,', 'enum: [radio, af,')), /configuration keys differ/, 'a key dropped from the document');
  refuses(yaml((t) => t.replace('power.saving.set, radio.fem.rxgain]', 'power.saving.set, radio.fem.rxgain, wifi.pwd]')), /configuration keys differ/, 'a secret added to the document');
  refuses(yaml((t) => t.replace("      minItems: 1\n      maxItems: 16\n      description: 'The changes of one preview", "      minItems: 1\n      maxItems: 20\n      description: 'The changes of one preview")), /bounds on the changes of a preview differ/, 'twenty changes');
  refuses(yaml((t) => t.replace("      minItems: 1\n      maxItems: 16\n      description: 'The changes of one preview", "      minItems: 0\n      maxItems: 16\n      description: 'The changes of one preview")), /bounds on the changes of a preview differ/, 'no change');
  refuses(yaml((t) => t.replace('validity: { type: string, enum: [valid, unchanged, invalid, unsupported] }', 'validity: { type: string, enum: [valid, invalid, unsupported] }')), /validity of a change differs/, 'a validity');
  refuses(yaml((t) => t.replace('outcome: { type: string, enum: [pending, applied, refused, unknown]', 'outcome: { type: string, enum: [pending, applied, refused]')), /outcome of a change differs/, 'an outcome');
  refuses(yaml((t) => t.replace('phase: { type: string, enum: [requested, rebooting, confirmed, not_confirmed]', 'phase: { type: string, enum: [requested, rebooting, confirmed]')), /phases of a reboot differ/, 'a phase');
  refuses(yaml((t) => t.replace('operation: { type: string, enum: [firmware.update, device.assign, device.unassign, config.apply, region.set, power.saving, device.reboot, device.offer, device.offer_withdraw, device.move, device.remove, device.revoke, device.report_lost] }', 'operation: { type: string, enum: [firmware.update, device.assign, device.unassign, config.apply] }')), /operations a preview shows differ/, 'a preview operation');
  const prof = (edit) => (read, write) => { const p = read('profile.json'); edit(p); write('profile.json', p); };
  refuses(prof((p) => { p.configuration.keys.find((k) => k.key === 'lat').roles.push('companion'); }), /configuration keys differ/, 'a Companion position in the profile');
  refuses(prof((p) => { p.configuration.keys.find((k) => k.key === 'tx').max = 31; }), /configuration keys differ/, 'a range in the profile');
  refuses(prof((p) => { p.configuration.keys.find((k) => k.key === 'radio.fem.rxgain').remote = true; }), /configuration keys differ/, 'a console key made remote');
  refuses(prof((p) => { p.configuration.kinds.find((k) => k.kind === 'region.set').roles.push('companion'); }), /configuration kinds differ/, 'a kind widened');
  refuses(prof((p) => { p.configuration.reboot_phases.pop(); }), /configuration states differ/, 'the reboot phases');
  refuses(prof((p) => { p.configuration.outcomes.pop(); }), /configuration states differ/, 'the outcomes');
  refuses(prof((p) => { p.configuration.validity.pop(); }), /configuration states differ/, 'the validity');
  refuses(prof((p) => { p.configuration.reboot_capability = 'restart'; }), /configuration states differ/, 'the reboot capability');
  refuses(prof((p) => { p.parameters.config_changes_max = 20; }), /parameters differ/, 'the bound in the profile');
  refuses(prof((p) => { delete p.configuration; }), /does not match profile\.schema\.json/, 'no configuration');
  refuses((read, write, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('| `radio.fem.rxgain` |', '| radio.fem.rxgain |')); }, /does not list the configuration key radio\.fem\.rxgain/, 'a README without a key');
  refuses((read, write) => { const f = read('fixtures/examples.json'); delete f.audit_entry_config.request_id; write('fixtures/examples.json', f); }, /audit_entry_config does not match both audit schemas/, 'a golden configuration entry the schema refuses');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.invalid.audit_config_secret_key.config_keys = ['tx']; write('fixtures/examples.json', f); }, /must refuse audit_config_secret_key/, 'a configuration entry the schema must refuse');
});

test('the configuration numbers and names are what the profile, the document and the README say', () => {
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.equal(profile.parameters.config_changes_max, 16);
  assert.deepEqual(CONFIG_VALIDITY, ['valid', 'unchanged', 'invalid', 'unsupported']);
  assert.deepEqual(CONFIG_OUTCOMES, ['pending', 'applied', 'refused', 'unknown']);
  assert.deepEqual(REBOOT_PHASES, ['requested', 'rebooting', 'confirmed', 'not_confirmed']);
  assert.deepEqual(LOCATION_KEYS, ['lat', 'lon']);
  for (const k of LOCATION_KEYS) assert.deepEqual(CONFIG_KEYS[k].roles, ['repeater'], k);
  assert.equal(CONFIG_KEYS['radio.fem.rxgain'].remote, false);
  assert.equal(Object.values(CONFIG_KEYS).filter((d) => !d.remote).length, 1);
  for (const [key, d] of Object.entries(CONFIG_KEYS)) { assert.ok(d.source.startsWith('the public firmware, '), key); assert.ok(!/:\d+\b|line \d/.test(d.source), `${key}: a source names no line number`); assert.ok(CONFIG_KINDS[d.kind], key); }
  for (const op of ['config.read', 'config.apply', 'region.set', 'power.saving', 'device.reboot']) assert.deepEqual(OPERATIONS[op].allow, ['fleet_owner'], op);
  assert.equal(OPERATIONS['config.read'].kind, 'direct');
  for (const op of ['config.apply', 'region.set', 'power.saving', 'device.reboot']) assert.equal(OPERATIONS[op].kind, 'change', op);
  const readme = readFileSync('device-management/v1/README.md', 'utf8');
  for (const r of ['dm-config-read', 'dm-config-apply', 'dm-config-states', 'dm-config-outcome', 'dm-config-location', 'dm-config-no-secret', 'dm-reboot']) assert.ok(profile.rules.some((x) => x.id === r) && readme.includes(`\`${r}\``), r);
  assert.match(readme, /\| `config\.read` \| direct \| fleet owner \|/);
  assert.match(readme, /\| `device\.reboot` \| change \| fleet owner \|/);
  assert.match(readme, /## Configuration/);
});

test('a random walk of changes of settings and reboots never breaks an invariant, never shows a secret or a Companion\'s position, and reaches every outcome and phase', () => {
  const seen = { outcomes: new Set(), reboot: new Set(), validity: new Set() };
  let steps = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const r = rng(seed * 7919);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
    const previews = [];
    let n = 0;
    for (let i = 0; i < 80; i++) {
      const dev = pick(['dev-1', 'dev-6', 'dev-6', 'dev-3']);
      const actor = pick(['u-owner-a', 'u-owner-a', 'u-owner-a2', 'u-user-1', 'u-admin']);
      const roll = r();
      if (roll < 0.22) {
        const body = pick([
          cfgBody('config.apply', [pick([['tx', 20], ['tx', 17], ['tx', 31], ['af', 8], ['lat', 1.5], ['name', 'Walk node'], ['radio.fem.rxgain', true], ['flood.max', 12]])]),
          cfgBody('config.apply', [['tx', pick([18, 19, 40])], ['af', pick([7, 9])]]),
          cfgBody('region.set', [['region.default', pick(['north', 'south', null, 'bad name'])]]),
          cfgBody('power.saving', [['power.saving.set', pick([true, false, 'on'])]]),
          { operation: 'device.reboot' },
        ]);
        const p = w.previewOperation(actor, dev, body);
        if (p.status === 200) { previews.push({ actor, ...p.body }); for (const ch of p.body.change.changes ?? []) seen.validity.add(ch.validity); }
      } else if (roll < 0.40 && previews.length) {
        const p = previews.at(r() < 0.7 ? -1 : Math.floor(r() * previews.length));
        w.applyPreview(r() < 0.9 ? p.actor : actor, p.preview_id, { idempotency_key: `c${n++}`, ...(r() < 0.95 ? { confirm_token: p.confirm_token } : {}) });
      } else if (roll < 0.52 && w.jobs.length) w.deliver(pick(w.jobs).id);
      else if (roll < 0.80 && w.jobs.length) {
        const job = pick(w.jobs);
        const kind = job.reboot && job.state === 'running' && r() < 0.5 ? 'hello' : pick(['open', 'result', 'result', 'result', 'refused', 'failed', 'unknown', 'hello']);
        const results = Object.fromEntries((job.args?.changes ?? []).map((ch) => [ch.key, pick([{ ok: true }, { ok: true }, { ok: false, error: 'remote-limited' }, {}])]));
        const ev = kind === 'result' ? (r() < 0.85 ? { kind, signed: signResult(syntheticKey(r() < 0.9 ? job.device_id : 'dev-1'), job.operation, { job_id: r() < 0.9 ? job.id : 'job-99', results }) } : { kind, data: { kind: 'config' } }) : kind === 'hello' ? { kind, firmware_version: '0.3.20', boot: pick([undefined, 4, 5, 6]) } : kind === 'refused' ? { kind, code: pick(['confirm-required', undefined]) } : { kind };
        w.deviceEvent(job.id, ev);
      } else if (roll < 0.86) w.deviceReport(dev, pick([{ tx: 18 }, { lat: dev === 'dev-1' ? 6.1234567 : 11.5 }, { 'wifi.profile.1.pwd': `PLANTED-CFG-WALK-${dev}` }]));
      else if (roll < 0.90 && w.jobs.length) w.cancelJob(pick(['u-owner-a', 'u-owner-a2']), pick(w.jobs).id);
      else if (roll < 0.95) w.now += pick([1, 60, 300, ABANDON_S, JOB_TTL_S]);
      else if (roll < 0.98) w.sweepJobs();
      else w.auditDown = !w.auditDown;
      steps++;
      assert.deepEqual(w.invariants([]), [], `seed ${seed} step ${i}`);
      for (const d of ['dev-1', 'dev-6', 'dev-3']) { const c = w.getConfiguration('u-owner-a2', d); assert.equal(c.status, 200); assert.deepEqual(w.configurationProblems(d, c.body), [], `seed ${seed} step ${i} ${d}`); }
      for (const j of w.jobs) {
        for (const ch of j.config?.changes ?? []) {
          seen.outcomes.add(ch.outcome);
          // an applied change is the acknowledged value of its key until a later job acknowledges another
          if (ch.outcome === 'applied' && !w.jobs.some((k) => k.created_at >= j.created_at && k !== j && k.config?.changes.some((x) => x.key === ch.key && x.outcome === 'applied'))) assert.deepEqual(w.devices[j.device_id].config[ch.key].acknowledged.value, ch.value, `seed ${seed} step ${i} ${j.id} ${ch.key}`);
        }
        if (j.reboot) seen.reboot.add(j.reboot.phase);
      }
    }
  }
  assert.ok(steps >= 2000);
  for (const o of CONFIG_OUTCOMES) assert.ok(seen.outcomes.has(o), `the walk never showed a change ${o}`);
  for (const p of REBOOT_PHASES) assert.ok(seen.reboot.has(p), `the walk never showed a reboot ${p}`);
  for (const v of CONFIG_VALIDITY) assert.ok(seen.validity.has(v), `the walk never previewed a change that is ${v}`);
});

test('the outcomes of a change and the phase of a reboot are the creator\'s while they hold the right to the device, and withheld after, as a result is', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  const c = cfgApply(w, 'dev-6', cfgBody('config.apply', [['tx', 22]])).body.job.id;
  w.deliver(c);
  w.deviceEvent(c, { kind: 'result', signed: signedFor('dev-6', 'config.apply', c, { tx: { ok: true } }) });
  const r = cfgApply(w, 'dev-6', { operation: 'device.reboot' }).body.job.id;
  for (const [id, member] of [[c, 'config'], [r, 'reboot']]) {
    const v = w.getJob('u-owner-a', id).body;
    assert.ok(member in v, `${id} shows its ${member}`);
    assert.equal(v.result_withheld, undefined);
  }
  w.fleets['fl-a'].owners = ['u-owner-a2'];
  for (const [id, member] of [[c, 'config'], [r, 'reboot']]) {
    const v = w.getJob('u-owner-a', id).body;
    assert.ok(!(member in v), `${id} withholds its ${member}: ${JSON.stringify(v)}`);
    assert.equal(v.result_withheld, true);
    assert.ok(!JSON.stringify(v).includes('"outcome":"applied"') && !JSON.stringify(v).includes('"phase"'), id);
  }
  for (const v of w.listJobs('u-owner-a').body.jobs) { assert.ok(!('config' in v) && !('reboot' in v)); assert.equal(v.result_withheld, true); }
  w.fleets['fl-a'].owners = ['u-owner-a', 'u-owner-a2'];
  assert.ok('config' in w.getJob('u-owner-a', c).body, 'the right back, the outcome is shown again');
});

// ---- the lifecycle of a device: a move, a removal, a revocation and a report of loss
const WEST_FLEET = { name: 'West fleet (synthetic)', owners: ['u-owner-a'], members: ['u-user-1'] };
/** One change of the lifecycle, previewed and applied with its token under the key `k`; returns the preview and the apply. */
const lifecycleChange = (w, dev, body, actor = 'u-owner-a', k = `k-${body.operation}-${dev}`) => {
  const p = w.previewOperation(actor, dev, body);
  assert.equal(p.status, 200, JSON.stringify(p));
  return { p: p.body, a: w.applyPreview(actor, p.body.preview_id, { idempotency_key: k, confirm_token: p.body.confirm_token }) };
};
const LC_BODIES = { 'device.remove': { operation: 'device.remove' }, 'device.revoke': { operation: 'device.revoke' }, 'device.report_lost': { operation: 'device.report_lost' } };

test('a move: for every account and every destination, the destination is refused as any fleet is and never said to exist; the same fleet is invalid', () => {
  const base = mergeWorld(WORLD, { fleets: { 'fl-e': WEST_FLEET, 'fl-b': { members: ['u-user-3', 'u-owner-a'] } } });
  let combos = 0;
  for (const actor of Object.keys(base.users)) {
    for (const [dev, src] of [['dev-3', 'fl-a'], ['dev-9', 'fl-c'], ['dev-5', 'fl-b']]) {
      for (const to of [...Object.keys(base.fleets), 'fl-nobody']) {
        const w = new Backend(base);
        const r = w.previewOperation(actor, dev, { operation: 'device.move', fleet_id: to });
        const label = `${actor} moves ${dev} to ${to}`;
        const f = facts(w, actor);
        if (w.users[actor].disabled) { assert.equal(r.status, 401, label); continue; }
        const o = oracle(w, actor, dev);
        if (!o.related) { assert.equal(r.status, 404, label); continue; }
        if (!f.owns(src)) { assert.equal(r.status, 403, label); continue; }
        combos++;
        if (to === src) assert.equal(r.error?.code, 'invalid_value', label);
        else if (!(to in w.fleets) || !(f.owns(to) || f.member(to) || f.admin)) assert.equal(r.error?.code, 'not_found', label);
        else if (!f.owns(to)) assert.equal(r.error?.code, 'forbidden', label);
        else { assert.equal(r.status, 200, label); assert.deepEqual([r.body.change.fleet_before, r.body.change.fleet_after], [src, to], label); }
        assert.equal(w.previews.size, r.status === 200 ? 1 : 0, label);
      }
    }
  }
  assert.ok(combos >= 15, `${combos} combinations`);
  // a request with no fleet, or one that is not an id, is an invalid value
  for (const fleet_id of [undefined, '', '..', 12, 'a b']) assert.equal(new Backend(base).previewOperation('u-owner-a', 'dev-3', { operation: 'device.move', ...(fleet_id === undefined ? {} : { fleet_id }) }).error?.code, 'invalid_value', String(fleet_id));
});

test('a move keeps the assignee exactly when they may hold a device of the destination, and otherwise ends the assignment as an unassignment does', () => {
  const dest = { name: 'West fleet (synthetic)', owners: ['u-owner-a', 'u-owner-b'], members: ['u-user-1', 'u-gone', 'u-admin'] };
  for (const u of Object.keys(WORLD.users)) {
    const w = world({ fleets: { 'fl-e': dest }, devices: { 'dev-3': { assigned: u } } });
    const keeps = w.users[u].disabled !== true && (dest.owners.includes(u) || dest.members.includes(u));
    const { p, a } = lifecycleChange(w, 'dev-3', { operation: 'device.move', fleet_id: 'fl-e' });
    assert.equal(p.change.assigned_user_after, keeps ? u : null, u);
    assert.deepEqual(p.change.authorization_revoked_for, keeps ? [] : [u], u);
    assert.equal(p.change.identity_job, keeps ? undefined : true, u);
    assert.equal(a.status, 202, u);
    const dev = w.devices['dev-3'];
    assert.equal(dev.fleet, 'fl-e', u);
    assert.equal(dev.assigned, keeps ? u : null, u);
    assert.equal(w.events.length, keeps ? 0 : 1, u);
    if (keeps) { assert.equal(a.body.job, null, u); assert.equal(dev.identity_sync, 'none', u); } else {
      assert.deepEqual([a.body.job.operation, a.body.job.fleet_id, a.body.job.args.user_id, a.body.job.state], ['device.unassign', 'fl-e', u, 'accepted'], u);
      assert.equal(w.jobs[0].assignment_stamp, w.applied.get('dev-3'), u);
      assert.deepEqual(w.events[0].data, { device_id: 'dev-3', fleet_id: 'fl-e', user_id: null }, u);
      assert.equal(dev.identity_sync, 'pending', u);
    }
    const entry = w.audit.at(-1);
    assert.deepEqual([entry.action, entry.fleet_id, entry.from_fleet_id, entry.target_user_id, entry.job_id], ['device_moved', 'fl-e', 'fl-a', keeps ? undefined : u, keeps ? undefined : a.body.job.id], u);
    assert.deepEqual(w.invariants([]), [], u);
  }
});

test('a move waits for the device to be idle: an update, a read, a change of settings or a reboot that has not ended is busy, at the preview and at the apply; an identity step and an ended job are not', () => {
  const opens = {
    update: (w) => upd(w, 'u-owner-a', 'dev-1'),
    read: (w) => w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'r' }),
    config: (w) => lifecycleChange(w, 'dev-1', { operation: 'config.apply', changes: [{ key: 'tx', value: 20 }] }).a,
    reboot: (w) => lifecycleChange(w, 'dev-1', { operation: 'device.reboot' }).a,
    other: (w) => w.startRead('u-owner-a', 'dev-6', { operation: 'health.read' }, { idempotency_key: 'r' }),
  };
  for (const [name, open] of Object.entries(opens)) {
    const w = world({ fleets: { 'fl-e': WEST_FLEET } });
    const p = w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.move', fleet_id: 'fl-e' });
    assert.equal(p.status, 200, name);
    const r = open(w);
    assert.ok(r.status === 202, `${name}: ${JSON.stringify(r)}`);
    const busy = name !== 'other';
    const again = w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.move', fleet_id: 'fl-e' });
    assert.equal(again.status === 200, !busy, name);
    const a = w.applyPreview('u-owner-a', p.body.preview_id, { idempotency_key: 'k', confirm_token: p.body.confirm_token });
    // an update and a change of settings raise the revision, so the preview made before them is stale
    assert.equal(a.error?.code ?? 'applied', !busy ? 'applied' : ['update', 'config', 'reboot'].includes(name) ? 'stale_preview' : 'device_busy', name);
    if (busy) {
      const job = w.jobs.find((j) => j.device_id === 'dev-1');
      w.deliver(job.id);
      if (name === 'update') { w.deviceEvent(job.id, { kind: 'failed' }); } else if (name === 'reboot') w.deviceEvent(job.id, { kind: 'unknown' });
      else if (name === 'config') w.deviceEvent(job.id, { kind: 'unknown' });
      else w.deviceEvent(job.id, { kind: 'result', data: { kind: 'health' } });
      assert.ok(TERMINAL.includes(w.jobs.find((j) => j.id === job.id).state), name);
      assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.move', fleet_id: 'fl-e' }).status, 200, `${name} ended`);
    }
  }
  // a pending identity step does not hold the device: the move ends that assignment's put, so the step is refused at delivery
  const w = world({ fleets: { 'fl-e': { ...WEST_FLEET, members: [] } } });
  lifecycleChange(w, 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' });
  const { a } = lifecycleChange(w, 'dev-3', { operation: 'device.move', fleet_id: 'fl-e' });
  assert.equal(a.status, 202);
  assert.deepEqual(w.deliver(w.jobs[0].id), { delivered: false, reason: 'superseded' });
  assert.deepEqual(w.deliver(a.body.job.id), { delivered: true });
  assert.deepEqual(w.invariants([]), []);
});

test('a removal, a revocation and a report of loss end the credentials and the assignment, refuse a waiting job, and accept nothing the device says afterwards', () => {
  for (const op of Object.keys(LC_BODIES)) {
    const w = world();
    const readId = w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'r' }).body.job.id;
    assert.equal(w.deliver(readId).delivered, true);
    const cfg = lifecycleChange(w, 'dev-1', { operation: 'config.apply', changes: [{ key: 'tx', value: 20 }] }).a.body.job.id;
    const before = { firmware: w.devices['dev-1'].firmware, config: JSON.stringify(w.devices['dev-1'].config) };
    const { p, a } = lifecycleChange(w, 'dev-1', LC_BODIES[op]);
    assert.deepEqual([p.change.assigned_user_before, p.change.assigned_user_after, p.change.authorization_revoked_for], ['u-user-1', null, ['u-user-1']], op);
    assert.deepEqual([p.change.lifecycle_before, p.change.lifecycle_after], ['active', op === 'device.report_lost' ? 'lost' : 'revoked'], op);
    assert.equal(a.status, 202, op);
    assert.equal(a.body.job, null, op);
    const dev = w.devices['dev-1'];
    assert.equal(dev.assigned, null, op);
    assert.equal(dev.identity_sync, 'none', op);
    assert.equal(dev.lifecycle, op === 'device.report_lost' ? 'lost' : 'revoked', op);
    assert.equal(dev.fleet, op === 'device.remove' ? null : 'fl-a', op);
    assert.deepEqual(w.events.map((e) => e.data), [{ device_id: 'dev-1', fleet_id: 'fl-a', user_id: null }], op);
    // the job that waited is refused, its changes never left; the job that was sent is left to its abandon deadline
    const c = w.jobs.find((j) => j.id === cfg);
    assert.deepEqual([c.state, c.outcome.reason, c.config.changes[0].outcome, c.config.changes[0].reason], ['refused', 'nothing_ran', 'refused', 'not_delivered'], op);
    assert.equal(w.jobs.find((j) => j.id === readId).state, 'dispatched', op);
    assert.deepEqual(w.audit.filter((e) => e.action === 'job_refused').map((e) => e.job_id), [cfg], op);
    const ignoredBefore = w.ignored;
    for (const kind of ['open', 'result', 'failed', 'refused', 'unknown', 'cancelled', 'phase', 'hello', 'needs_recovery']) assert.deepEqual(w.deviceEvent(readId, { kind, data: { kind: 'health' }, firmware_version: '0.3.99', phase: 'offered' }), { applied: false, reason: 'revoked' }, `${op} ${kind}`);
    assert.equal(w.ignored, ignoredBefore + 9, op);
    assert.deepEqual(w.deviceHello('dev-1', { firmware_version: '0.3.99' }), { recorded: false }, op);
    assert.deepEqual(w.deviceReport('dev-1', { tx: 5 }), { recorded: false }, op);
    assert.deepEqual(w.deliver(cfg), { delivered: false, reason: 'terminal' }, op);
    assert.deepEqual({ firmware: dev.firmware, config: JSON.stringify(dev.config) }, before, op);
    // nothing is owed to it: no identity job is made for it, now or when a peer gets its connection
    assert.deepEqual(w.deviceConnected('dev-1'), { retired: [], assigned: [] }, op);
    w.now += ABANDON_S;
    w.sweepJobs();
    assert.deepEqual([w.jobs.find((j) => j.id === readId).state, w.jobs.find((j) => j.id === readId).outcome.reason], ['unknown', 'abandon_deadline'], op);
    // its node key is never enrolled again
    const en = w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }).body.enrolment_id;
    assert.equal(w.bindEnrolment('u-owner-a', en, signedBind(w, en, 'dev-1')).error?.code, 'already_enrolled', op);
    assert.equal(w.bindEnrolment('u-owner-a', en, signedBind(w, en, 'new-0042')).status, 200, op);
    assert.deepEqual(w.invariants([]), [], op);
  }
});

test('a removed device is no device: no caller is told of it, no list counts it, its audit stays with the fleet it left, and a put for it changes nothing', () => {
  const w = world();
  lifecycleChange(w, 'dev-2', { operation: 'device.remove' });
  for (const actor of Object.keys(w.users)) {
    for (const r of [w.getDevice(actor, 'dev-2'), w.getConfiguration(actor, 'dev-2'), w.listReleases(actor, { device_id: 'dev-2' }), w.readAudit(actor, { device_id: 'dev-2' }), w.previewOperation(actor, 'dev-2', { operation: 'device.remove' }), w.startRead(actor, 'dev-2', { operation: 'health.read' }, { idempotency_key: 'k' })]) assert.ok(r.status === 404 || r.status === 401, `${actor} ${JSON.stringify(r)}`);
    const caps = w.capabilities(actor);
    if (caps.status === 200) assert.ok(!caps.body.devices.some((d) => d.device_id === 'dev-2'), actor);
  }
  assert.equal(w.listFleets('u-owner-a').body.items[0].device_count, 7);
  assert.ok(!w.listFleetDevices('u-owner-a', 'fl-a').body.items.some((d) => d.device_id === 'dev-2'));
  assert.deepEqual(w.readAudit('u-owner-a', { fleet_id: 'fl-a' }).body.entries.map((e) => [e.action, e.device_id, e.target_user_id]), [['device_removed', 'dev-2', 'u-user-2']]);
  assert.equal(w.assignedCount('u-user-2'), 0);
  const peerB = world({ instance: 'peer-b' });
  lifecycleChange(peerB, 'dev-2', { operation: 'device.unassign' });
  assert.deepEqual(w.receive(peerB.events[0]), { received: true, applied: false, reason: 'removed' });
  assert.equal(w.devices['dev-2'].assigned, null);
  assert.deepEqual(w.invariants([]), []);
});

test('the capabilities and the requests agree on a device whose credentials are revoked: what is listed as unsupported is device_revoked, what is available is answered', () => {
  for (const [op, dev] of [['device.revoke', 'dev-1'], ['device.report_lost', 'dev-6'], ['device.revoke', 'dev-4']]) {
    const w = world({ fleets: { 'fl-e': WEST_FLEET } });
    lifecycleChange(w, dev, LC_BODIES[op]);
    const listed = w.capabilities('u-owner-a', { device_id: dev }).body.devices[0].operations;
    assert.deepEqual(listed.map((x) => x.operation), Object.keys(OPERATIONS).filter((o) => OPERATIONS[o].kind !== 'enrol' && !FLEET_OPERATIONS.includes(o) && !FLEET_CHANGES.includes(o)), dev);
    const ask = {
      'device.read': () => w.getDevice('u-owner-a', dev), 'releases.list': () => w.listReleases('u-owner-a', { device_id: dev }), 'audit.read': () => w.readAudit('u-owner-a', { device_id: dev }), 'config.read': () => w.getConfiguration('u-owner-a', dev),
      'health.read': () => w.startRead('u-owner-a', dev, { operation: 'health.read' }, { idempotency_key: 'h' }), 'diagnostics.read': () => w.startRead('u-owner-a', dev, { operation: 'diagnostics.read' }, { idempotency_key: 'd' }), 'logs.read': () => w.startRead('u-owner-a', dev, { operation: 'logs.read' }, { idempotency_key: 'l' }),
      'firmware.update': () => w.previewOperation('u-owner-a', dev, { operation: 'firmware.update', release_id: 'rel-3' }), 'device.assign': () => w.previewOperation('u-owner-a', dev, { operation: 'device.assign', user_id: 'u-user-4' }), 'device.unassign': () => w.previewOperation('u-owner-a', dev, { operation: 'device.unassign' }),
      'config.apply': () => w.previewOperation('u-owner-a', dev, { operation: 'config.apply', changes: [{ key: 'tx', value: 20 }] }), 'region.set': () => w.previewOperation('u-owner-a', dev, { operation: 'region.set', changes: [{ key: 'region.default', value: 'north' }] }), 'power.saving': () => w.previewOperation('u-owner-a', dev, { operation: 'power.saving', changes: [{ key: 'power.saving.set', value: true }] }),
      'device.reboot': () => w.previewOperation('u-owner-a', dev, { operation: 'device.reboot' }), 'device.move': () => w.previewOperation('u-owner-a', dev, { operation: 'device.move', fleet_id: 'fl-e' }),
      'device.remove': () => w.previewOperation('u-owner-a', dev, { operation: 'device.remove' }), 'device.revoke': () => w.previewOperation('u-owner-a', dev, { operation: 'device.revoke' }), 'device.report_lost': () => w.previewOperation('u-owner-a', dev, { operation: 'device.report_lost' }),
      'console.run': () => w.runConsole('u-owner-a', dev, { line: 'get name' }, { idempotency_key: 'c' }), 'logtail.subscribe': () => w.subscribeLogTail('u-owner-a', dev),
      'device.offer': () => w.previewOperation('u-owner-a', dev, { operation: 'device.offer', account_id: 'u-user-2' }), 'device.offer_withdraw': () => w.previewOperation('u-owner-a', dev, { operation: 'device.offer_withdraw', offer_id: 'aoff-1' }),
      'offers.list': () => w.listDeviceAssignmentOffers('u-owner-a', dev),
    };
    const lost = op === 'device.report_lost';
    for (const x of listed) {
      const r = ask[x.operation]();
      const free = ['device.read', 'releases.list', 'audit.read', 'config.read', 'device.remove', 'offers.list'].includes(x.operation) || (x.operation === 'device.report_lost' && !lost);
      if (free) { assert.equal(x.availability, 'available', `${dev} ${x.operation}`); assert.equal(r.status, 200, `${dev} ${x.operation}`); } else {
        assert.deepEqual([x.availability, x.reason], ['unsupported', 'The device\'s credentials are revoked: nothing is sent to it. It comes back only as a new device, after a factory reset by cable and a new enrolment.'], `${dev} ${x.operation}`);
        assert.deepEqual([r.status, r.error?.code], [409, 'device_revoked'], `${dev} ${x.operation}`);
      }
    }
    for (const k of w.getConfiguration('u-owner-a', dev).body.keys) assert.equal(k.writable, 'unsupported', `${dev} ${k.key}`);
    // a Device User of the fleet, an Instance Admin and the owner of another fleet are told what they were told before
    assert.equal(w.previewOperation('u-user-2', dev, { operation: 'device.remove' }).status, 403);
    assert.equal(w.previewOperation('u-admin', dev, { operation: 'device.remove' }).status, 403);
    assert.equal(w.previewOperation('u-owner-b', dev, { operation: 'device.remove' }).status, 404);
  }
});

test('the replay of a removal, a revocation and a report of loss is the first answer, given before the device is looked at; another key is told what the device is now', () => {
  for (const [op, next] of [['device.remove', 'not_found'], ['device.revoke', 'device_revoked'], ['device.report_lost', 'device_revoked']]) {
    const w = world();
    const { p, a } = lifecycleChange(w, 'dev-1', LC_BODIES[op], 'u-owner-a', 'k-1');
    const again = w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-1', confirm_token: p.confirm_token });
    assert.deepEqual([again.status, JSON.stringify(again.body)], [200, JSON.stringify(a.body)], op);
    // without the token, the replay is still the first answer: nothing is done again
    assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-1' }).status, 200, op);
    assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-2', confirm_token: p.confirm_token }).error.code, next, op);
    // another account never reads the replay: the preview is not theirs
    assert.equal(w.applyPreview('u-owner-a2', p.preview_id, { idempotency_key: 'k-1', confirm_token: p.confirm_token }).error.code, 'preview_not_found', op);
    assert.equal(w.audit.filter((e) => e.action === LIFECYCLE_ACTIONS[op]).length, 1, op);
  }
  // a move's replay takes the ordinary order: the caller still holds the device
  const w = world({ fleets: { 'fl-e': WEST_FLEET } });
  const { p, a } = lifecycleChange(w, 'dev-3', { operation: 'device.move', fleet_id: 'fl-e' }, 'u-owner-a', 'k-1');
  assert.equal(JSON.stringify(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-1', confirm_token: p.confirm_token }).body), JSON.stringify(a.body));
  w.fleets['fl-a'].owners = [];
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-1', confirm_token: p.confirm_token }).status, 200);
  w.fleets['fl-e'].owners = [];
  assert.equal(w.applyPreview('u-owner-a', p.preview_id, { idempotency_key: 'k-1', confirm_token: p.confirm_token }).status, 404);
});

test('a revocation of a revoked device is refused, a loss of a revoked one only marks it, and a removal of a lost one keeps it lost; each is one audit entry', () => {
  const w = world();
  lifecycleChange(w, 'dev-2', { operation: 'device.revoke' });
  assert.equal(w.previewOperation('u-owner-a', 'dev-2', { operation: 'device.revoke' }).error.code, 'device_revoked');
  const events = w.events.length;
  const { p } = lifecycleChange(w, 'dev-2', { operation: 'device.report_lost' });
  assert.deepEqual([p.change.lifecycle_before, p.change.lifecycle_after, p.change.assigned_user_before], ['revoked', 'lost', null]);
  assert.equal(w.events.length, events, 'a device already unassigned makes no second put');
  assert.equal(w.devices['dev-2'].lifecycle, 'lost');
  assert.equal(w.previewOperation('u-owner-a', 'dev-2', { operation: 'device.report_lost' }).error.code, 'device_revoked');
  const r = lifecycleChange(w, 'dev-2', { operation: 'device.remove' });
  assert.deepEqual([r.p.change.lifecycle_before, r.p.change.lifecycle_after, r.p.change.fleet_after], ['lost', 'lost', null]);
  assert.equal(w.devices['dev-2'].lifecycle, 'lost');
  assert.deepEqual(w.audit.map((e) => e.action), ['credentials_revoked', 'device_reported_lost', 'device_removed']);
  assert.deepEqual(w.invariants([]), []);
  // a Repeater, assigned to nobody, is revoked and moved like a Companion
  const x = world({ fleets: { 'fl-e': WEST_FLEET } });
  assert.equal(lifecycleChange(x, 'dev-6', { operation: 'device.move', fleet_id: 'fl-e' }).a.status, 202);
  assert.equal(lifecycleChange(x, 'dev-6', { operation: 'device.revoke' }).a.status, 202);
  assert.equal(x.events.length, 0);
});

test('the invariants name a removed device in a fleet, a device in no fleet, a job made or moved after a revocation, a change after it, a state that is not one, and a fleet left on an entry that is not a move', () => {
  const broken = (edit, re) => { const x = world(); lifecycleChange(x, 'dev-1', { operation: 'device.revoke' }); lifecycleChange(x, 'dev-2', { operation: 'device.remove' }); assert.deepEqual(x.invariants([]), []); edit(x); const m = x.invariants([]); assert.ok(m.some((s) => re.test(s)), `${re}: ${JSON.stringify(m)}`); };
  broken((x) => { x.devices['dev-2'].fleet = 'fl-a'; }, /was removed and is still in a fleet/);
  broken((x) => { x.devices['dev-2'].assigned = 'u-user-2'; }, /was removed and is still in a fleet or assigned/);
  broken((x) => { x.devices['dev-3'].fleet = 'fl-nobody'; }, /dev-3 is in no fleet of the Deployment/);
  broken((x) => { x.devices['dev-3'].fleet = null; }, /dev-3 is in no fleet of the Deployment/);
  broken((x) => { x.makeJob('health.read', 'u-owner-a', x.devices['dev-1'], 'dev-1', {}, READ_TTL_S); }, /was made for dev-1 after its credentials were revoked/);
  broken((x) => { x.devices['dev-1'].firmware = '0.3.99'; }, /dev-1 changed after its credentials were revoked/);
  broken((x) => { x.devices['dev-1'].config.tx.observed = { value: 5, reported_at: 1 }; }, /dev-1 changed after its credentials were revoked/);
  broken((x) => { x.devices['dev-1'].needs_recovery = true; }, /dev-1 changed after its credentials were revoked/);
  broken((x) => { x.devices['dev-1'].lifecycle = 'active'; }, /dev-1 is active and its credentials were revoked/);
  broken((x) => { x.devices['dev-3'].lifecycle = 'revoked'; }, /dev-3 is revoked and its credentials were not revoked/);
  broken((x) => { x.devices['dev-1'].lifecycle = 'stolen'; }, /dev-1 is stolen, which is not a lifecycle state/);
  broken((x) => { x.audit.push({ id: 'aud-99', at: 0, actor_id: 'u-owner-a', action: 'credentials_revoked', from_fleet_id: 'fl-a', request_id: 'req-99' }); }, /names a fleet left without being a move/);
  broken((x) => { x.audit.push({ id: 'aud-99', at: 0, actor_id: 'u-owner-a', action: 'device_moved', fleet_id: 'fl-a', request_id: 'req-99' }); }, /is a move that names none/);
  // a job that was sent and then ends other than at its abandon deadline, after the revocation
  const x = world();
  const id = x.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  x.deliver(id);
  lifecycleChange(x, 'dev-1', { operation: 'device.revoke' });
  assert.deepEqual(x.invariants([]), []);
  const job = x.jobs.find((j) => j.id === id);
  x.move(job, 'succeeded', 'device_final');
  assert.ok(x.invariants([]).some((m) => /moved after its credentials were revoked, other than at its abandon deadline/.test(m)), JSON.stringify(x.invariants([])));
  const y = world();
  const jid = y.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  y.deliver(jid);
  lifecycleChange(y, 'dev-1', { operation: 'device.revoke' });
  y.move(y.jobs.find((j) => j.id === jid), 'unknown', 'device_reported_unknown');
  assert.ok(y.invariants([]).some((m) => /other than at its abandon deadline/.test(m)), JSON.stringify(y.invariants([])));
});

test('the four lifecycle operations are rows of the allowlist that are the Fleet Owner\'s alone, and a widened table is refused', () => {
  const bad = (edit, re) => { const t = clone(OPERATIONS); edit(t); const p = allowlistProblems(t); assert.ok(p.some((m) => re.test(m)), `${re}: ${JSON.stringify(p)}`); };
  assert.deepEqual(LIFECYCLE_OPERATIONS, ['device.move', 'device.remove', 'device.revoke', 'device.report_lost']);
  for (const op of LIFECYCLE_OPERATIONS) {
    assert.deepEqual(OPERATIONS[op], { allow: ['fleet_owner'], kind: 'change' }, op);
    assert.deepEqual(CEILING[op], ['fleet_owner'], op);
    bad((t) => { t[op].allow.push('instance_admin'); }, /Instance Admin who does not own the fleet operates no device/);
    bad((t) => { t[op].allow.push('assigned_user'); }, /changes nothing of the device/);
    bad((t) => { t[op].allow.push('assigned_user'); }, /wider than the documents allow/);
    bad((t) => { delete t[op]; }, /missing from the table/);
  }
  assert.deepEqual(LIFECYCLE_STATES, ['active', 'revoked', 'lost']);
  assert.deepEqual(Object.values(LIFECYCLE_ACTIONS), ['device_moved', 'device_removed', 'credentials_revoked', 'device_reported_lost']);
  for (const a of Object.values(LIFECYCLE_ACTIONS)) assert.ok(AUDIT_ACTIONS.includes(a), a);
  assert.equal(ERRORS.device_revoked, 409);
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.deepEqual(profile.lifecycle, { states: LIFECYCLE_STATES, operations: LIFECYCLE_OPERATIONS, audit_actions: LIFECYCLE_ACTIONS });
  for (const op of LIFECYCLE_OPERATIONS) assert.ok(!JOB_OPERATIONS.includes(op), `${op} is not a job`);
});

test('the validator refuses a lifecycle that differs from the reference in the document, the profile or the examples, and a case set that never shows it', () => {
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replaceAll("lifecycle: { type: string, enum: [active, revoked, lost], description: 'Whether", "lifecycle: { type: string, enum: [active, revoked], description: 'Whether")), /lifecycle states of a device differ/, 'a state dropped from the device view');
  refuses(yaml((t) => t.replace(/(    InventoryItem:[\s\S]*?)lifecycle: \{ type: string, enum: \[active, revoked, lost\]/, '$1lifecycle: { type: string, enum: [active, lost]')), /inventory item's lifecycle is not the device view's/, 'an item that is not the device view');
  refuses(yaml((t) => t.replace('lifecycle_after: { type: string, enum: [active, revoked, lost]', 'lifecycle_after: { type: string, enum: [revoked, lost]')), /lifecycle states a preview names differ/, 'a state a preview names');
  refuses(yaml((t) => t.replace('lifecycle_before: { type: string, enum: [active, revoked, lost] }', 'lifecycle_before: { type: string, enum: [active] }')), /lifecycle states a preview names differ/, 'a state a preview names before');
  refuses(yaml((t) => t.replace('not_cancellable, device_revoked, device_contested, subscription_limit,', 'not_cancellable, device_contested, subscription_limit,')), /Error codes differ/, 'no device_revoked');
  const prof = (edit) => (read, write) => { const p = read('profile.json'); edit(p); write('profile.json', p); };
  refuses(prof((p) => { p.lifecycle.states.pop(); }), /profile\.json lifecycle differs/, 'a state of the profile');
  refuses(prof((p) => { p.lifecycle.operations.pop(); }), /profile\.json lifecycle differs/, 'an operation of the profile');
  refuses(prof((p) => { p.lifecycle.audit_actions['device.revoke'] = 'device_unassigned'; }), /profile\.json lifecycle differs/, 'an action of the profile');
  refuses(prof((p) => { delete p.lifecycle; }), /does not match profile\.schema\.json/, 'no lifecycle');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.audit_entry_move.from_fleet_id = 'the north fleet'; write('fixtures/examples.json', f); }, /audit_entry_move does not match both audit schemas/, 'a golden move the schema refuses');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.invalid.audit_move_from_not_an_id.from_fleet_id = 'fl-a'; write('fixtures/examples.json', f); }, /must refuse audit_move_from_not_an_id/, 'a move entry the schema must refuse');
  // the coverage: a lifecycle state, a lifecycle operation and the ignored answer of a revoked device are each required
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const c of f.cases) replayCase(c, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  const gap = (edit, re) => { const g = fresh(); edit(g); const m = coverageGaps(g); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  for (const s of LIFECYCLE_STATES) gap((g) => g.seen.lifecycle.delete(s), new RegExp(`no case shows a device ${s}`));
  for (const o of LIFECYCLE_OPERATIONS) gap((g) => g.seen.lifecycleApplied.delete(o), new RegExp(`no case applies ${o.replace('.', '\\.')}`));
  gap((g) => g.seen.ignored.delete('revoked'), /ignored answer revoked/);
  gap((g) => g.seen.codes.delete('device_revoked'), /no case asserts the error code device_revoked/);
  for (const a of Object.values(LIFECYCLE_ACTIONS)) gap((g) => g.seen.actions.delete(a), new RegExp(`writes the audit action ${a}`));
  for (const r of ['dm-move', 'dm-remove', 'dm-revoke', 'dm-lost', 'dm-revoked', 'dm-lifecycle-owners']) gap((g) => g.cited.delete(r), new RegExp(`exercises the rule ${r}`));
});

test('the replay collects the lifecycle a case shows: a device view and an inventory item give its state, an apply the operation it made', () => {
  const ctx = buildContext();
  const c = findCase(doc('lifecycle'), 'lc-12');
  assert.deepEqual(replayCase(c, ctx), []);
  assert.deepEqual([...ctx.seen.lifecycle].sort(), ['active', 'lost']);
  assert.deepEqual([...ctx.seen.lifecycleApplied].sort(), ['device.remove', 'device.report_lost', 'device.revoke']);
  const c2 = clone(findCase(doc('lifecycle'), 'lc-09'));
  const ctx2 = buildContext();
  assert.deepEqual(replayCase(c2, ctx2), []);
  assert.ok(ctx2.seen.lifecycle.has('revoked'));
  // a case that says a revoked device is active is refused
  c2.steps.find((s) => s.do === 'device' && s.expect.body?.lifecycle === 'revoked').expect.body.lifecycle = 'active';
  assert.ok(replayCase(c2, buildContext()).some((m) => /expected/.test(m)));
});

// ---- a random walk of moves, removals, revocations and losses among the other operations
test('a random walk of moves, removals, revocations and losses never breaks an invariant: a revoked or lost device is never acted on as live, a removed device is in no fleet, a moved device is in exactly one', () => {
  const seenStates = new Set();
  const applied = new Set();
  let steps = 0;
  const devices = ['dev-1', 'dev-2', 'dev-3', 'dev-4', 'dev-6', 'dev-7'];
  for (let seed = 1; seed <= 30; seed++) {
    const r = rng(seed * 104729);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] }, 'fl-e': { name: 'West fleet (synthetic)', owners: ['u-owner-a', 'u-owner-b'], members: ['u-user-1', 'u-user-4'] } } });
    const previews = [];
    let n = 0;
    for (let i = 0; i < 90; i++) {
      const dev = pick(devices);
      const actor = pick(['u-owner-a', 'u-owner-a', 'u-owner-a2', 'u-owner-b', 'u-user-1', 'u-admin']);
      const roll = r();
      if (roll < 0.22) {
        const body = pick([{ operation: 'device.move', fleet_id: pick(['fl-e', 'fl-a', 'fl-b']) }, { operation: 'device.remove' }, { operation: 'device.revoke' }, { operation: 'device.report_lost' }, { operation: 'device.revoke' },
          { operation: 'firmware.update', release_id: 'rel-3' }, { operation: 'device.assign', user_id: pick(['u-user-1', 'u-user-4', 'u-user-2']) }, { operation: 'device.unassign' }, { operation: 'config.apply', changes: [{ key: 'tx', value: 20 }] }, { operation: 'device.reboot' }]);
        const p = w.previewOperation(actor, dev, body);
        if (p.status === 200) previews.push({ actor, ...p.body });
      } else if (roll < 0.40 && previews.length) {
        const p = previews.at(r() < 0.7 ? -1 : Math.floor(r() * previews.length));
        const a = w.applyPreview(r() < 0.9 ? p.actor : actor, p.preview_id, { idempotency_key: `l${n++ % 11}`, ...(r() < 0.95 ? { confirm_token: p.confirm_token } : {}) });
        if (a.status === 202 && LIFECYCLE_OPERATIONS.includes(p.operation)) applied.add(p.operation);
      } else if (roll < 0.50) w.startRead(actor, dev, { operation: pick(['health.read', 'logs.read']) }, { idempotency_key: `r${n++ % 5}` });
      else if (roll < 0.60 && w.jobs.length) w.deliver(pick(w.jobs).id);
      else if (roll < 0.76 && w.jobs.length) {
        const job = pick(w.jobs);
        const kind = pick(['open', 'result', 'failed', 'refused', 'unknown', 'phase', 'hello', 'needs_recovery']);
        w.deviceEvent(job.id, kind === 'result' ? (job.config ? { kind, signed: signResult(syntheticKey(job.device_id), job.operation, { job_id: job.id, results: { tx: { ok: true } } }) } : { kind, data: { kind: 'health' } }) : kind === 'phase' ? { kind, phase: pick(UPDATE_PHASES) } : kind === 'hello' ? { kind, firmware_version: pick(['0.3.20', '0.3.21']) } : { kind });
      } else if (roll < 0.80) w.deviceHello(dev, { firmware_version: pick(['0.3.20', '0.3.21']) });
      else if (roll < 0.84) w.deviceReport(dev, { tx: pick([17, 18]) });
      else if (roll < 0.90) w.now += pick([1, 300, ABANDON_S, JOB_TTL_S]);
      else if (roll < 0.94) w.sweepJobs();
      else if (roll < 0.97) w.deviceConnected(dev);
      else w.auditDown = !w.auditDown;
      steps++;
      assert.deepEqual(w.invariants([]), [], `seed ${seed} step ${i}`);
      for (const id of devices) {
        const d = w.devices[id];
        seenStates.add(d.removed ? 'removed' : w.lifecycleOf(d));
        // a device is listed by the inventories of exactly one fleet, and by none once it is removed
        const listedIn = ['fl-a', 'fl-e'].filter((f) => w.listFleetDevices('u-owner-a', f).body.items.some((x) => x.device_id === id));
        assert.deepEqual(listedIn, d.removed ? [] : [d.fleet], `seed ${seed} step ${i} ${id}`);
        if (d.removed) assert.equal(w.getDevice('u-owner-a', id).status, 404, `seed ${seed} step ${i} ${id}`);
        else if (!w.live(d)) {
          // nothing that would treat it as live is offered or done
          const caps = w.capabilities('u-owner-a', { device_id: id });
          if (caps.status === 200) for (const x of caps.body.devices[0].operations) if (!w.stillAllowed(x.operation, d)) assert.equal(x.availability, 'unsupported', `seed ${seed} step ${i} ${id} ${x.operation}`);
          assert.ok(w.jobs.every((j) => j.device_id !== id || TERMINAL.includes(j.state) || j.dispatched_at !== null), `seed ${seed} step ${i} ${id}: a job of a revoked device waits to be sent`);
        }
      }
    }
  }
  assert.ok(steps >= 2500);
  for (const s of ['active', 'revoked', 'lost', 'removed']) assert.ok(seenStates.has(s), `the walk never reached ${s}`);
  for (const o of LIFECYCLE_OPERATIONS) assert.ok(applied.has(o), `the walk never applied ${o}`);
});

test('a put received for a device whose credentials are revoked here keeps its stamp and gives it no assignee, and owes it no identity job: a sync never brings an assignee back', () => {
  for (const op of ['device.revoke', 'device.report_lost']) {
    const a = world();
    const b = world({ instance: 'peer-b' });
    lifecycleChange(a, 'dev-3', LC_BODIES[op]);
    lifecycleChange(b, 'dev-3', { operation: 'device.assign', user_id: 'u-user-4' });
    assert.deepEqual(a.receive(b.events[0]), { received: true, applied: true }, op);
    assert.equal(a.applied.get('dev-3'), b.events[0].stamp, `${op}: the stamp is kept, so the peers converge`);
    assert.equal(a.devices['dev-3'].assigned, null, op);
    assert.equal(a.getDevice('u-user-4', 'dev-3').status, 403, op);
    assert.ok(!a.standing('u-user-4', 'dev-3').held.has('assigned_user'), op);
    assert.equal(a.assignedCount('u-user-4'), 1, `${op}: dev-m1 only`);
    assert.ok(!a.capabilities('u-user-4').body.devices.some((d) => d.device_id === 'dev-3'), op);
    // the owner is not left with an assignment they cannot undo
    assert.equal(a.previewOperation('u-owner-a', 'dev-3', { operation: 'device.unassign' }).error.code, 'device_revoked', op);
    assert.equal(a.getDevice('u-owner-a', 'dev-3').body.assigned_user_id, null, op);
    assert.equal(a.devices['dev-3'].identity_sync, 'none', op);
    assert.equal(a.devices['dev-3'].grant, null, op);
    assert.equal(a.jobs.length, 0, op);
    lifecycleChange(b, 'dev-3', { operation: 'device.unassign' });
    assert.deepEqual(a.receive(b.events[1]), { received: true, applied: true }, op);
    assert.equal(a.devices['dev-3'].retire, null, op);
    assert.deepEqual([a.assignPending(), a.retirePending(), a.deviceConnected('dev-3')], [{ assigned: [] }, { retired: [] }, { retired: [], assigned: [] }], op);
    assert.equal(a.jobs.length, 0, op);
    assert.deepEqual(a.invariants([]), [], op);
  }
});

test('survivors of the lifecycle mutation run: an update that ended unknown holds a move, a revocation ends a pending identity step, and a job of a revoked device may only end unknown', () => {
  // an update the Backend no longer knows the end of keeps the device busy, with no job open, and so holds a move
  const w = world({ fleets: { 'fl-e': WEST_FLEET } });
  const id = running(w, 'dev-1');
  w.now += ABANDON_S;
  w.sweepJobs();
  assert.equal(w.jobs.find((j) => j.id === id).state, 'unknown');
  assert.ok(w.devices['dev-1'].update);
  assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.move', fleet_id: 'fl-e' }).error?.code, 'device_busy');
  w.deviceHello('dev-1', { firmware_version: '0.3.20' });
  assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.move', fleet_id: 'fl-e' }).status, 200);
  // a revocation of a device whose identity step is pending leaves no step pending: nothing will be sent to it
  for (const op of Object.keys(LC_BODIES)) {
    const x = world();
    lifecycleChange(x, 'dev-3', { operation: 'device.assign', user_id: 'u-user-1' });
    assert.equal(x.devices['dev-3'].identity_sync, 'pending');
    lifecycleChange(x, 'dev-3', LC_BODIES[op]);
    assert.equal(x.devices['dev-3'].identity_sync, 'none', op);
  }
  // a job of a revoked device that ends in another state than unknown is named, whatever its reason
  const y = world();
  const jid = y.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k' }).body.job.id;
  y.deliver(jid);
  lifecycleChange(y, 'dev-1', { operation: 'device.revoke' });
  y.move(y.jobs.find((j) => j.id === jid), 'failed', 'abandon_deadline');
  assert.ok(y.invariants([]).some((m) => /moved after its credentials were revoked, other than at its abandon deadline/.test(m)), JSON.stringify(y.invariants([])));
});

test('a version a device never reported is null, never a placeholder: it is not listed as reported, the releases name none, no update is offered, and the replay refuses a view that says otherwise', () => {
  const w = world({ devices: { 'dev-3': { firmware: null } } });
  delete w.devices['dev-2'].firmware;
  for (const id of ['dev-3', 'dev-2']) {
    const v = w.getDevice('u-owner-a', id).body;
    assert.equal(v.firmware_version, null, id);
    assert.ok(!v.reported.includes('firmware_version'), id);
    assert.equal(w.listReleases('u-owner-a', { device_id: id }).body.current_version, null, id);
    const item = w.listFleetDevices('u-owner-a', 'fl-a').body.items.find((x) => x.device_id === id);
    assert.deepEqual([item.firmware_version, item.reported.includes('firmware_version')], [null, false], id);
    const p = w.previewOperation('u-owner-a', id, { operation: 'firmware.update', release_id: 'rel-3' });
    assert.deepEqual([p.status, p.error.message], [501, 'The device has not reported the version it runs, so no release can be shown to be newer.'], id);
  }
  // a device that reported one lists it, and its update is offered once it says hello with one
  assert.ok(w.getDevice('u-owner-a', 'dev-1').body.reported.includes('firmware_version'));
  w.deviceHello('dev-3', { firmware_version: '0.3.20' });
  assert.equal(w.getDevice('u-owner-a', 'dev-3').body.firmware_version, '0.3.20');
  assert.ok(w.getDevice('u-owner-a', 'dev-3').body.reported.includes('firmware_version'));
  assert.equal(w.previewOperation('u-owner-a', 'dev-3', { operation: 'firmware.update', release_id: 'rel-3' }).status, 200);
  // the replay refuses a view that lists an unreported version as reported, and requires a case that shows one
  const c = clone(findCase(doc('discovery'), 'cap-05'));
  assert.deepEqual(replayCase(c, buildContext()), []);
  const orig = Backend.prototype.reportedOf;
  Backend.prototype.reportedOf = function (dev) { return [...(dev.reported ?? ['hardware', 'firmware_version', 'capabilities'])]; };
  try {
    const m = replayCase(clone(findCase(doc('discovery'), 'cap-05')), buildContext());
    assert.ok(m.some((x) => /dev-3 reports no version and lists firmware_version as reported/.test(x)), JSON.stringify(m));
  } finally { Backend.prototype.reportedOf = orig; }
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const k of f.cases) replayCase(k, ctx);
  assert.equal(ctx.seen.noVersion, true);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const seen = { ...ctx.seen, noVersion: false };
  assert.ok(coverageGaps({ seen, ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] }).some((x) => /never reported its version/.test(x)));
  // the document allows null and nothing else in place of a version
  const yaml = (edit) => (read, write, dir) => { const pth = join(dir, 'openapi.yaml'); writeFileSync(pth, edit(readFileSync(pth, 'utf8'))); };
  refuses(yaml((t) => t.replace(/(    DeviceView:[\s\S]*?)firmware_version: \{ oneOf: \[\{ \$ref: '#\/components\/schemas\/Version' \}, \{ type: 'null' \}\]/, "$1firmware_version: { $ref: '#/components/schemas/Version'")), /firmware_version is not the device view's|answer does not match DeviceView/, 'a device view that may not be null');
});

test('an owner of a fleet and a member are the accounts the Backend records as such, and a Backend with one owner per fleet answers owner_count 1', () => {
  const w = world();
  for (const f of w.listFleets('u-owner-a').body.items.concat(w.listFleets('u-owner-b').body.items)) assert.equal(f.owner_count, w.fleets[f.fleet_id].owners.length, f.fleet_id);
  assert.deepEqual(w.listFleets('u-owner-a').body.items.map((f) => f.owner_count), [1]);
  // an account assigned a device of a fleet it is not recorded in is no member: it is related to that device only
  const x = world({ devices: { 'dev-3': { assigned: 'u-user-3' } } });
  assert.equal(x.isMember('u-user-3', 'fl-a'), false);
  assert.equal(x.getDevice('u-user-3', 'dev-3').status, 200);
  assert.equal(x.getDevice('u-user-3', 'dev-1').status, 404);
  const readme = readFileSync('device-management/v1/README.md', 'utf8');
  assert.ok(readme.includes('a member is an account assigned a device of the fleet') || readme.includes('counts as members exactly the accounts assigned a device of the fleet'));
  assert.ok(readme.includes('1 where a fleet has a single owner'));
});

test('review of draft.7: a revoked device is not cancelled, connected or delivered to, its assignee never holds it, and a used key on a removed device is a conflict', () => {
  // the assignee of a revoked device holds nothing, even where a record says otherwise, and the invariants name such a record
  const w = world();
  lifecycleChange(w, 'dev-1', { operation: 'device.revoke' });
  w.devices['dev-1'].assigned = 'u-user-1';
  assert.ok(!w.standing('u-user-1', 'dev-1').held.has('assigned_user'));
  assert.equal(w.getDevice('u-user-1', 'dev-1').status, 403);
  assert.equal(w.startRead('u-user-1', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'h' }).status, 403);
  assert.ok(w.invariants([]).some((m) => /dev-1 is revoked and has an assignee/.test(m)), JSON.stringify(w.invariants([])));
  // a cancel of one of its jobs is refused as revoked, whatever state the job is in
  for (const op of Object.keys(LC_BODIES)) {
    const x = world();
    const sent = x.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'r' }).body.job.id;
    x.deliver(sent);
    const upd1 = upd(x, 'u-owner-a', 'dev-6').body.job.id;
    x.deliver(upd1);
    lifecycleChange(x, 'dev-1', LC_BODIES[op]);
    lifecycleChange(x, 'dev-6', LC_BODIES[op]);
    for (const id of [sent, upd1]) {
      const r = x.cancelJob('u-owner-a', id);
      assert.deepEqual([r.status, r.error?.code], [409, 'device_revoked'], `${op} ${id}`);
      assert.equal(x.jobs.find((j) => j.id === id).cancel_requested_at, null, `${op} ${id}`);
    }
    // another caller's job is still not theirs to know of
    assert.equal(x.cancelJob('u-owner-a2', sent).error.code, 'not_found', op);
    assert.deepEqual(x.invariants([]), [], op);
  }
  // a connection to it is not taken: it is not shown online and no peer becomes its holder
  const c = world();
  c.devices['dev-1'].online = false;
  c.devices['dev-1'].connection_peer = 'peer-z';
  lifecycleChange(c, 'dev-1', { operation: 'device.revoke' });
  assert.deepEqual(c.deviceConnected('dev-1'), { retired: [], assigned: [] });
  assert.deepEqual([c.devices['dev-1'].online, c.devices['dev-1'].connection_peer, c.getDevice('u-owner-a', 'dev-1').body.online], [false, 'peer-z', false]);
  // a job of it is never delivered, whatever the queue holds
  const d = world();
  lifecycleChange(d, 'dev-1', { operation: 'device.revoke' });
  const stray = d.makeJob('health.read', 'u-owner-a', d.devices['dev-1'], 'dev-1', {}, READ_TTL_S);
  assert.deepEqual(d.deliver(stray.id), { delivered: false, reason: 'revoked' });
  assert.equal(stray.state, 'accepted');
  assert.equal(stray.deliveries, 0);
  // a key used for a removal, given with another preview, is a conflict, not the device's absence; so is any used key on a removed device
  const k = world({ fleets: { 'fl-e': WEST_FLEET } });
  lifecycleChange(k, 'dev-1', { operation: 'device.remove' }, 'u-owner-a', 'k-1');
  const other = k.previewOperation('u-owner-a', 'dev-3', { operation: 'device.revoke' }).body;
  assert.equal(k.applyPreview('u-owner-a', other.preview_id, { idempotency_key: 'k-1', confirm_token: other.confirm_token }).error.code, 'idempotency_conflict');
  const y = world();
  const pr = y.previewOperation('u-owner-a', 'dev-2', { operation: 'device.remove' }).body;
  y.startRead('u-owner-a', 'dev-3', { operation: 'health.read' }, { idempotency_key: 'k-r' });
  lifecycleChange(y, 'dev-2', { operation: 'device.remove' }, 'u-owner-a', 'k-2');
  assert.equal(y.applyPreview('u-owner-a', pr.preview_id, { idempotency_key: 'k-r', confirm_token: pr.confirm_token }).error.code, 'idempotency_conflict');
  assert.equal(y.applyPreview('u-owner-a', pr.preview_id, { idempotency_key: 'k-new', confirm_token: pr.confirm_token }).error.code, 'not_found');
  // the first answer of a removal holds only the caller's own ids
  const first = k.applyPreview('u-owner-a', k.idem.get('u-owner-a|k-1').preview, { idempotency_key: 'k-1' });
  assert.equal(first.status, 200);
  assert.deepEqual(Object.keys(first.body).sort(), ['audit_id', 'device_rev', 'job', 'preview_id']);
});

// ---- draft.8: the Console as the firmware's signed cli.run, and the live log tail
const COOWNERS_A = { fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } };
const withCaps = (more, devs = ['dev-1', 'dev-6'], patch = {}) => world(mergeWorld({ devices: Object.fromEntries(devs.map((d) => [d, { capabilities: [...WORLD.devices[d].capabilities, ...more] }])) }, patch));
const conSend = (w, dev, line, actor = 'u-owner-a', k = `k-${line}`) => w.runConsole(actor, dev, { line }, { idempotency_key: k });
const conApply = (w, dev, line, actor = 'u-owner-a', k = `k-${line}`) => { const r = conSend(w, dev, line, actor, k); assert.equal(r.status, 202, JSON.stringify(r)); return r; };
const conSigned = (dev, jobId, members, signer = dev) => signResult(syntheticKey(signer), 'cli.run', { job_id: jobId, ...members }, 1, 9);
const ran = (reply, o = {}) => ({ class: 'write', status: 'ran', reply, truncated: false, ...o });
const PLANTED_ALL = ['PLANTED-SECRET-DEV1-K9Q', 'PLANTED-MESSAGE-TEXT-M7X', 'PLANTED-PACKET-RAW-P6N', 'PLANTED-CHANNEL-KEY-C5V', 'PLANTED-WIFI-PASSWORD-W4K', 'PLANTED-BROKER-PASSWORD-Q8M', 'PLANTED-SECRET-DEV5-R2T', 'PLANTED-MESSAGE-TEXT-B3Z', 'PLANTED-PACKET-RAW-Q1W'];

test('a console line is bounded only to be one line the firmware takes: both edges of its length in bytes, every control character, spaces only and any other type', () => {
  assert.equal(CONSOLE_LINE_MAX_BYTES, 159);
  for (const ok of ['x', 'x'.repeat(159), `set name ${'ø'.repeat(75)}`, 'erase', 'get prv.key', 'a b', ' get name ', 'region load']) assert.equal(consoleLineOk(ok), true, JSON.stringify(ok));
  for (const no of ['', 'x'.repeat(160), 'a\u2028b', 'a\u2029b', 'a\u200bb', 'a\u200db', 'a\u202eb', 'a\u2066b', '\ufeffa', 'a\u00adb', '\u00f8'.repeat(80), `set name ${'ø'.repeat(76)}`, 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0080b', 'a\u009fb', 'a\nb', 'a\rb', 'a\tb', ' ', '   ', 42, null, undefined, ['get'], { line: 'get' }]) assert.equal(consoleLineOk(no), false, JSON.stringify(no));
  // the Backend refuses no line by what it says: the firmware's privilege table decides
  const w = withCaps(['cli.run']);
  for (const line of ['erase', 'get prv.key', 'reboot', 'set posture normal confirm', 'region load', 'xx|get name']) { const x = withCaps(['cli.run']); const r = conSend(x, 'dev-6', line); assert.equal(r.status, 202, line); assert.deepEqual(r.body.job.args, { line_bytes: Buffer.byteLength(line) }); }
  void w;
});

test('a console line is kept apart and only until it leaves: no job, answer, event or audit entry holds it, a replay is told by a hash, and it leaves exactly as typed', () => {
  const w = withCaps(['cli.run']);
  const line = 'set name KEPT-APART-LINE-Z8';
  const a = conSend(w, 'dev-6', line, 'u-owner-a', 'k');
  assert.equal(a.status, 202);
  const p = { body: null };
  const id = a.body.job.id;
  assert.deepEqual([...w.consoleLines.entries()], [[id, line]]);
  const seen = () => JSON.stringify([w.audit, w.events, [...w.previews.values()], w.jobs, p.body, a.body, w.getJob('u-owner-a', id).body]);
  assert.ok(!seen().includes('KEPT-APART'), seen());
  assert.deepEqual(w.audit.at(-1).line_bytes, Buffer.byteLength(line));
  assert.deepEqual(w.deliver(id), { delivered: true, request: { op: 'cli.run', line } });
  assert.equal(w.consoleLines.size, 0);
  assert.deepEqual(w.invariants([]), []);
  // the idempotency record holds a hash of the line, never the line
  assert.ok(!JSON.stringify([...w.idem.values()]).includes('KEPT-APART'));
  // the same key with the same line is the same job; with another line of the same length, a conflict
  const t = withCaps(['cli.run']);
  const first = conSend(t, 'dev-6', 'get aaaa', 'u-owner-a', 'k');
  assert.deepEqual(conSend(t, 'dev-6', 'get aaaa', 'u-owner-a', 'k'), { status: 200, body: first.body });
  assert.equal(conSend(t, 'dev-6', 'get bbbb', 'u-owner-a', 'k').error.code, 'idempotency_conflict');
  assert.equal(conSend(t, 'dev-1', 'get aaaa', 'u-owner-a', 'k').error.code, 'idempotency_conflict');
  assert.equal(t.jobs.length, 1);
  // a key is its caller's own: another owner's same key is a new job
  const co = world(mergeWorld({ devices: { 'dev-6': { capabilities: [...WORLD.devices['dev-6'].capabilities, 'cli.run'] }, 'dev-1': { capabilities: [...WORLD.devices['dev-1'].capabilities, 'cli.run'] } } }, COOWNERS_A));
  assert.equal(conSend(co, 'dev-6', 'get a', 'u-owner-a', 'k').status, 202);
  assert.equal(conSend(co, 'dev-1', 'get a', 'u-owner-a2', 'k').status, 202);
  // a console line is not previewed
  assert.equal(t.previewOperation('u-owner-a', 'dev-6', { operation: 'console.run', line: 'get name' }).error.code, 'invalid_value');
  assert.equal(t.previews.size, 0);
  // a line that never leaves is dropped when its job ends: cancelled, expired, refused at delivery or by a revocation
  const ends = {
    cancel: (x, j) => x.cancelJob('u-owner-a', j),
    expire: (x) => { x.now += CONSOLE_TTL_S; x.sweepJobs(); },
    authority: (x, j) => { x.fleets['fl-a'].owners = ['u-owner-b']; x.deliver(j); },
    revoke: (x) => lifecycleChange(x, 'dev-6', { operation: 'device.revoke' }),
  };
  for (const [name, end] of Object.entries(ends)) {
    const x = withCaps(['cli.run']);
    const j = conApply(x, 'dev-6', 'get name').body.job.id;
    end(x, j);
    assert.equal(x.consoleLines.size, 0, name);
    const job = x.jobs.find((y) => y.id === j);
    assert.deepEqual([job.console.outcome, job.console.refusal], ['refused', 'not_delivered'], name);
    assert.deepEqual(x.invariants([]), [], name);
  }
});

test('a console line is a Fleet Owner\'s direct job, with every check at the request in its order: the right, the lifecycle, cli.run, the bounds, a replay, a busy device, the audit', () => {
  const bare = world();
  for (const id of Object.keys(bare.devices)) {
    const x = bare.capabilities('u-owner-a', { device_id: id });
    if (x.status !== 200 || !x.body.devices[0].principals.includes('fleet_owner')) continue;
    assert.deepEqual(x.body.devices[0].operations.find((o) => o.operation === 'console.run'), { operation: 'console.run', allowed: true, availability: 'unsupported', reason: 'The device does not list cli.run: the Console is unsupported until its firmware has the signed cli.run.' }, id);
    assert.equal(conSend(bare, id, 'get name').error?.code, 'unsupported', id);
  }
  const w = withCaps(['cli.run']);
  assert.equal(w.capabilities('u-owner-a', { device_id: 'dev-6' }).body.devices[0].operations.find((o) => o.operation === 'console.run').availability, 'available');
  assert.equal(w.runConsole('u-owner-a', 'dev-6', { line: 'get name' }, {}).error.code, 'bad_request');
  const a = conSend(w, 'dev-6', 'get name');
  assert.equal(a.status, 202);
  assert.equal(a.body.job.expires_at - a.body.job.created_at, CONSOLE_TTL_S);
  assert.equal(conSend(w, 'dev-6', 'get radio').error.code, 'device_busy');
  assert.equal(w.previewOperation('u-owner-a', 'dev-6', { operation: 'device.reboot' }).error.code, 'device_busy');
  assert.equal(w.previewOperation('u-owner-a', 'dev-6', { operation: 'config.apply', changes: [{ key: 'tx', value: 20 }] }).error.code, 'device_busy');
  // who: only a Fleet Owner of the fleet
  const who = withCaps(['cli.run']);
  for (const [actor, code] of [['u-user-1', 'forbidden'], ['u-user-2', 'forbidden'], ['u-admin', 'forbidden'], ['u-owner-b', 'not_found'], ['u-outsider', 'not_found'], ['u-gone', 'unauthenticated']]) assert.equal(conSend(who, 'dev-1', 'get name', actor).error?.code, code, actor);
  // the order: each refusal is the earliest that applies, whatever else is wrong
  const ord = withCaps(['cli.run']);
  assert.equal(conSend(ord, 'dev-1', '', 'u-user-1').error.code, 'forbidden');
  assert.equal(conSend(ord, 'dev-1', '', 'u-owner-b').error.code, 'not_found');
  assert.equal(conSend(ord, 'dev-4', '').error.code, 'unsupported');
  assert.equal(conSend(ord, 'dev-6', '', 'u-owner-a', 'k-e').error.code, 'invalid_value');
  assert.equal(conSend(ord, 'dev-6', 'get name', 'u-owner-a', 'k-1').status, 202);
  assert.equal(conSend(ord, 'dev-6', 'get name', 'u-owner-a', 'k-1').status, 200);
  assert.equal(conSend(ord, 'dev-6', 'get radio', 'u-owner-a', 'k-1').error.code, 'idempotency_conflict');
  ord.auditDown = true;
  assert.equal(conSend(ord, 'dev-6', 'get radio', 'u-owner-a', 'k-2').error.code, 'device_busy');
  assert.equal(conSend(ord, 'dev-1', 'get radio', 'u-owner-a', 'k-3').error.code, 'unavailable');
  ord.auditDown = false;
  lifecycleChange(ord, 'dev-1', { operation: 'device.report_lost' });
  assert.equal(conSend(ord, 'dev-1', '', 'u-owner-a', 'k-4').error.code, 'device_revoked');
  assert.equal(conSend(ord, 'dev-1', '', 'u-user-2', 'k-4').error.code, 'forbidden');
  // revoked
  const r = withCaps(['cli.run']);
  lifecycleChange(r, 'dev-6', { operation: 'device.revoke' });
  assert.equal(conSend(r, 'dev-6', 'get name').error.code, 'device_revoked');
  // an update open
  const u = withCaps(['cli.run']);
  assert.equal(upd(u, 'u-owner-a', 'dev-6').status, 202);
  assert.equal(conSend(u, 'dev-6', 'get name').error.code, 'device_busy');
});

test('a console job ends only on the device\'s signed result: ran, unknown_command or refused with the firmware\'s reason; anything else is ignored and counted, and a job nothing settles is unknown', () => {
  const mk = () => { const w = withCaps(['cli.run']); const id = conApply(w, 'dev-6', 'get name').body.job.id; w.deliver(id); return [w, id]; };
  let [w, id] = mk();
  assert.deepEqual(w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, ran('Name: x', { class: 'read' })) }), { applied: true, state: 'succeeded' });
  assert.deepEqual(w.getJob('u-owner-a', id).body.console, { line_bytes: 8, outcome: 'ran', class: 'read', lines: ['Name: x'], truncated: false, redacted: false });
  [w, id] = mk();
  w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, ran('?', { status: 'unknown-command' })) });
  assert.equal(w.jobs.find((j) => j.id === id).console.outcome, 'unknown_command');
  for (const code of ['secret-class', 'not-permitted', 'reboots', 'multi-line', 'no-unlock-secret']) {
    [w, id] = mk();
    assert.deepEqual(w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, { error: code }) }), { applied: true, state: 'refused' });
    const j = w.getJob('u-owner-a', id).body;
    assert.deepEqual([j.outcome.reason, j.console.outcome, j.console.refusal], ['nothing_ran', 'refused', code]);
  }
  [w, id] = mk();
  w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, { error: 'NOT A CODE' }) });
  assert.equal(w.jobs.find((j) => j.id === id).console.refusal, 'refused');
  // ignored: unsigned, by another key, another job, another op, too long, another shape, an unsigned refusal
  [w, id] = mk();
  const ignored = [
    [{ kind: 'refused', code: 'not-permitted' }, 'unsigned'],
    [{ kind: 'result', signed: conSigned('dev-6', id, ran('ok'), 'dev-1') }, 'unsigned'],
    [{ kind: 'result', signed: conSigned('dev-6', 'job-99', ran('ok')) }, 'unsigned'],
    [{ kind: 'result', signed: signResult(syntheticKey('dev-6'), 'config.apply', { job_id: id, ...ran('ok') }) }, 'unsigned'],
    [{ kind: 'result', data: ran('ok') }, 'unsigned'],
    [{ kind: 'result', signed: conSigned('dev-6', id, ran('x'.repeat(CONSOLE_REPLY_MAX_BYTES + 1))) }, 'wrong_result'],
    [{ kind: 'result', signed: conSigned('dev-6', id, ran('ok', { class: 'admin' })) }, 'wrong_result'],
    [{ kind: 'result', signed: conSigned('dev-6', id, ran('ok', { status: 'done' })) }, 'wrong_result'],
    [{ kind: 'result', signed: conSigned('dev-6', id, ran('ok', { truncated: 'no' })) }, 'wrong_result'],
    [{ kind: 'result', signed: conSigned('dev-6', id, { class: 'read', status: 'ran', truncated: false }) }, 'wrong_result'],
  ];
  for (const [ev, reason] of ignored) assert.deepEqual(w.deviceEvent(id, ev), { applied: false, reason }, JSON.stringify(ev).slice(0, 120));
  assert.equal(w.ignored, ignored.length);
  assert.equal(w.jobs.find((j) => j.id === id).state, 'dispatched');
  // a reply of exactly 512 bytes is taken
  assert.deepEqual(w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, ran('y'.repeat(CONSOLE_REPLY_MAX_BYTES))) }), { applied: true, state: 'succeeded' });
  // a refusal after it ran is out of order; nothing settles it: unknown
  [w, id] = mk();
  w.deviceEvent(id, { kind: 'open' });
  assert.deepEqual(w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, { error: 'not-permitted' }) }), { applied: false, reason: 'out_of_order' });
  w.now += ABANDON_S;
  w.sweepJobs();
  assert.deepEqual([w.jobs.find((j) => j.id === id).state, w.jobs.find((j) => j.id === id).console.outcome], ['unknown', 'unknown']);
  for (const kind of ['failed', 'unknown']) { [w, id] = mk(); w.deviceEvent(id, { kind }); assert.equal(w.jobs.find((j) => j.id === id).console.outcome, 'unknown', kind); }
  // the outcome is withheld from a creator who lost the right
  [w, id] = mk();
  w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, ran('ok')) });
  w.fleets['fl-a'].owners = ['u-owner-b'];
  const v = w.getJob('u-owner-a', id).body;
  assert.equal(v.console, undefined);
  assert.equal(v.result_withheld, true);
  assert.deepEqual(CONSOLE_OUTCOMES, ['pending', 'ran', 'unknown_command', 'refused', 'unknown']);
});

test('the Backend removes from a console reply every secret, key, message text, packet and position it holds, strips control characters and shows at most 64 lines', () => {
  const w = withCaps(['cli.run']);
  const lits = w.privateLiterals();
  for (const s of PLANTED_ALL) assert.ok(lits.includes(s), s);
  assert.ok(lits.includes(w.devices['dev-6'].node_key));
  for (const s of [...PLANTED_ALL, w.devices['dev-1'].node_key, '1.2345678']) {
    const out = w.consoleOutput(`before ${s} after`);
    assert.deepEqual(out, { lines: ['before *** after'], truncated: false, redacted: true }, s);
  }
  assert.deepEqual(w.consoleOutput('a\r\nb\u0007c\n\u0085d'), { lines: ['a', 'bc', 'd'], truncated: false, redacted: false });
  const many = w.consoleOutput(Array.from({ length: CONSOLE_OUTPUT_LINES_MAX + 1 }, (_, i) => `l${i}`).join('\n'));
  assert.deepEqual([many.lines.length, many.truncated, many.lines.at(-1)], [CONSOLE_OUTPUT_LINES_MAX, true, `l${CONSOLE_OUTPUT_LINES_MAX - 1}`]);
  const exact = w.consoleOutput(Array.from({ length: CONSOLE_OUTPUT_LINES_MAX }, (_, i) => `l${i}`).join('\n'));
  assert.deepEqual([exact.lines.length, exact.truncated], [CONSOLE_OUTPUT_LINES_MAX, false]);
  // through the job: the truncation of the device and of the Backend are both said
  const id = conApply(w, 'dev-6', 'neighbors').body.job.id;
  w.deliver(id);
  w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-6', id, ran('PLANTED-WIFI-PASSWORD-W4K [cut]', { truncated: true })) });
  assert.deepEqual(w.getJob('u-owner-a', id).body.console, { line_bytes: 9, outcome: 'ran', class: 'write', lines: ['*** [cut]'], truncated: true, redacted: true });
  assert.deepEqual(w.answerProblems('x', w.getJob('u-owner-a', id).body), []);
  assert.deepEqual(w.answerProblems('x', { a: 'PLANTED-PACKET-RAW-P6N' }), ['x carries a key, a secret, a location, a packet or a message text']);
});

test('a live log subscription: a Fleet Owner\'s, its creator\'s alone, unsupported without stream.logs, out of reach unless held online here, and bounded per device and per caller', () => {
  const bare = world();
  assert.deepEqual([bare.subscribeLogTail('u-owner-a', 'dev-1').status, bare.subscribeLogTail('u-owner-a', 'dev-1').error.code], [501, 'unsupported']);
  const w = withCaps(['stream.logs'], ['dev-1', 'dev-2', 'dev-3', 'dev-6', 'dev-8'], COOWNERS_A);
  for (const [actor, code] of [['u-user-1', 'forbidden'], ['u-user-2', 'forbidden'], ['u-admin', 'forbidden'], ['u-owner-b', 'not_found'], ['u-outsider', 'not_found'], ['u-gone', 'unauthenticated'], [null, 'unauthenticated']]) assert.equal(w.subscribeLogTail(actor, 'dev-1').error?.code, code, actor);
  assert.equal(w.subscribeLogTail('u-owner-a', 'dev-8').error.code, 'not_reachable');
  w.devices['dev-3'].connection_peer = 'peer-b';
  assert.equal(w.subscribeLogTail('u-owner-a', 'dev-3').error.code, 'not_reachable');
  assert.equal(w.audit.length, 0);
  const a = w.subscribeLogTail('u-owner-a', 'dev-1');
  assert.deepEqual(a.body, { subscription_id: 'tail-1', device_id: 'dev-1', fleet_id: 'fl-a', state: 'active', started_at: w.now, renewed_at: w.now, expires_at: w.now + LOGTAIL_LEASE_S, lease_s: LOGTAIL_LEASE_S, ended_reason: null, audit_id: 'aud-1' });
  for (const other of ['u-owner-a2', 'u-user-1', 'u-admin']) {
    assert.equal(w.renewLogTail(other, 'tail-1').error.code, 'not_found', other);
    assert.equal(w.endLogTail(other, 'tail-1').error.code, 'not_found', other);
    assert.equal(w.readLogTail(other, 'tail-1').error.code, 'not_found', other);
  }
  assert.equal(w.subscribeLogTail('u-owner-a', 'dev-1').status, 201);
  assert.equal(w.subscribeLogTail('u-owner-a2', 'dev-1').error.code, 'subscription_limit');
  assert.equal(w.subscribeLogTail('u-owner-a', 'dev-2').status, 201);
  assert.equal(w.subscribeLogTail('u-owner-a', 'dev-6').status, 201);
  assert.equal([...w.tails.values()].filter((t) => t.actor === 'u-owner-a' && t.state === 'active').length, LOGTAIL_MAX_PER_CALLER);
  assert.equal(w.subscribeLogTail('u-owner-a', 'dev-6').error.code, 'subscription_limit');
  assert.equal(w.subscribeLogTail('u-owner-a2', 'dev-6').status, 201);
  assert.equal(LOGTAIL_MAX_PER_DEVICE, 2);
  assert.deepEqual(w.invariants([]), []);
});

test('the lease of a live log is 900 seconds from its making or its last renewal, never more; nothing passes at or after its end, and a renewal of an ended one is refused', () => {
  const w = withCaps(['stream.logs']);
  w.subscribeLogTail('u-owner-a', 'dev-6');
  const t = w.tails.get('tail-1');
  w.now += 100;
  assert.equal(w.renewLogTail('u-owner-a', 'tail-1').body.expires_at, w.now + LOGTAIL_LEASE_S);
  assert.equal(w.renewLogTail('u-owner-a', 'tail-1').body.expires_at, w.now + LOGTAIL_LEASE_S);
  w.now += LOGTAIL_LEASE_S - 1;
  assert.equal(w.deviceLog('dev-6', { event: 'reset', caller: 'system' }).passed, 1);
  w.now += 1;
  assert.equal(w.deviceLog('dev-6', { event: 'reset', caller: 'system' }).passed, 0);
  assert.deepEqual([t.state, t.ended_reason, t.events.at(-1).kind, t.events.at(-1).reason], ['ended', 'expired', 'ended', 'expired']);
  assert.equal(w.renewLogTail('u-owner-a', 'tail-1').error.code, 'subscription_ended');
  assert.deepEqual(w.audit.map((e) => [e.action, e.actor_id]), [['logtail_started', 'u-owner-a'], ['logtail_renewed', 'u-owner-a'], ['logtail_renewed', 'u-owner-a'], ['logtail_expired', 'peer-a']]);
  // an end is answered with the subscription, once audited, and is never refused for the audit
  const x = withCaps(['stream.logs']);
  x.subscribeLogTail('u-owner-a', 'dev-6');
  x.auditDown = true;
  assert.equal(x.subscribeLogTail('u-owner-a', 'dev-6').error.code, 'unavailable');
  assert.equal(x.renewLogTail('u-owner-a', 'tail-1').error.code, 'unavailable');
  assert.equal(x.endLogTail('u-owner-a', 'tail-1').body.state, 'ended');
  assert.equal(x.deviceLog('dev-6', { event: 'reset', caller: 'system' }).passed, 0);
  assert.equal(x.audit.length, 1);
  x.auditDown = false;
  x.sweepJobs();
  assert.deepEqual(x.audit.map((e) => e.action), ['logtail_started', 'logtail_ended']);
  assert.equal(x.endLogTail('u-owner-a', 'tail-1').body.state, 'ended');
  x.sweepJobs();
  assert.equal(x.audit.length, 2);
  // the stream resumes after Last-Event-ID
  const y = withCaps(['stream.logs']);
  y.subscribeLogTail('u-owner-a', 'dev-6');
  for (let i = 0; i < 3; i++) y.deviceLog('dev-6', { event: 'reset', caller: 'system', count: i + 1 });
  assert.deepEqual(y.readLogTail('u-owner-a', 'tail-1', { after: 'ev-2' }).body.events.map((e) => e.id), ['ev-3']);
  assert.deepEqual(y.readLogTail('u-owner-a', 'tail-1').body.events.map((e) => e.line.count), [1, 2, 3]);
  // the buffer keeps the last LOGTAIL_BUFFER lines
  for (let i = 0; i < LOGTAIL_BUFFER; i++) y.deviceLog('dev-6', { event: 'mode', caller: 'ble', what: 'wifi' });
  const kept = y.tails.get('tail-1').events.filter((e) => e.kind === 'line');
  assert.deepEqual([kept.length, y.tails.get('tail-1').dropped, kept[0].id], [LOGTAIL_BUFFER, [1, 2, 3], 'ev-4']);
  // a resume from before the dropped lines starts with one gap event, under the id of the last dropped, and counts only those after it
  assert.deepEqual(y.readLogTail('u-owner-a', 'tail-1').body.events[0], { id: 'ev-3', kind: 'gap', at: y.now, dropped: 3 });
  assert.deepEqual(y.readLogTail('u-owner-a', 'tail-1', { after: 'ev-1' }).body.events[0], { id: 'ev-3', kind: 'gap', at: y.now, dropped: 2 });
  assert.deepEqual(y.readLogTail('u-owner-a', 'tail-1', { after: 'ev-3' }).body.events[0].id, 'ev-4');
  assert.equal(y.readLogTail('u-owner-a', 'tail-1', { after: 'ev-3' }).body.events.length, LOGTAIL_BUFFER);
  assert.deepEqual(y.invariants([]), []);
});

test('only the firmware\'s named fields of a logs event pass, with a what that is a short name and no secret; nothing of another stream or name passes, and a revoked device passes nothing', () => {
  const w = withCaps(['stream.logs'], ['dev-1'], { devices: { 'dev-1': { config: { 'wifi.profile.2.pwd': { observed: { value: 'planted.wifi.k7q2', reported_at: 1 } } } } } });
  w.subscribeLogTail('u-owner-a', 'dev-1');
  const r = rng(8);
  const extra = ['text', 'raw', 'payload', 'message', 'packet', 'lat', 'lon', 'location', 'key', 'secret', 'body', 'data'];
  for (let i = 0; i < 300; i++) {
    const ev = { event: LOG_EVENTS[Math.floor(r() * LOG_EVENTS.length)], caller: LOG_CALLERS[Math.floor(r() * LOG_CALLERS.length)], what: ['write', 'hardened', 'PLANTED-SECRET-DEV1-K9Q', 'planted.wifi.k7q2', 'a b', 'x'.repeat(33), 'x'.repeat(32), 7, null][Math.floor(r() * 9)], ts: [5, -1, 1.5, 'x', null][Math.floor(r() * 5)], count: [1, 255, 256, 0, 'x'][Math.floor(r() * 5)], dropped: [0, 4, -1, 'x'][Math.floor(r() * 4)] };
    for (const k of extra) if (r() < 0.3) ev[k] = PLANTED_ALL[Math.floor(r() * PLANTED_ALL.length)];
    const line = w.logLine(ev);
    assert.deepEqual(Object.keys(line), ['ts', 'event', 'caller', 'what', 'count', 'dropped', 'redacted']);
    const shortClean = typeof ev.what === 'string' && /^[a-z0-9._-]{1,32}$/.test(ev.what) && ev.what !== 'planted.wifi.k7q2';
    assert.equal(line.what, shortClean ? ev.what : null, JSON.stringify(ev));
    assert.equal(line.redacted, typeof ev.what === 'string' && !shortClean, JSON.stringify(ev));
    assert.equal(line.ts, Number.isInteger(ev.ts) && ev.ts >= 0 ? ev.ts : null);
    assert.equal(line.count, Number.isInteger(ev.count) && ev.count >= 1 && ev.count <= 255 ? ev.count : 1);
    assert.equal(line.dropped, Number.isInteger(ev.dropped) && ev.dropped >= 0 ? ev.dropped : 0);
    assert.equal(w.deviceLog('dev-1', ev).passed, 1);
  }
  for (const s of PLANTED_ALL) assert.ok(!JSON.stringify(w.readLogTail('u-owner-a', 'tail-1').body).includes(s), s);
  assert.ok(!JSON.stringify(w.tails.get('tail-1').events).includes('planted.wifi'));
  for (const ev of [{ event: 'message', caller: 'mqtt' }, { event: 'reset', caller: 'radio' }, { caller: 'mqtt' }, { event: 'reset' }, 'PLANTED-MESSAGE-TEXT-M7X', null, [], 5]) assert.deepEqual(w.deviceLog('dev-1', ev), { passed: 0, withheld: 'not_a_log_line' }, JSON.stringify(ev));
  for (const stream of ['packets', 'radio', 'location', 'runtime']) assert.deepEqual(w.deviceLog('dev-1', { event: 'reset', caller: 'system' }, stream), { passed: 0, withheld: 'not_logs' }, stream);
  assert.deepEqual(w.invariants([]), []);
  lifecycleChange(w, 'dev-1', { operation: 'device.revoke' });
  assert.deepEqual(w.deviceLog('dev-1', { event: 'reset', caller: 'system' }), { passed: 0, withheld: 'revoked' });
  assert.equal(w.tails.get('tail-1').ended_reason, 'revoked');
});

test('a live log ends with the right: a demoted owner, a disabled account, an owner who left, a moved device and a removed one each end it, and the caller is answered as the device rule says', () => {
  const mk = () => { const w = withCaps(['stream.logs'], ['dev-1', 'dev-5'], COOWNERS_A); w.subscribeLogTail('u-owner-a2', 'dev-1'); return w; };
  let w = mk();
  w.fleets['fl-a'].owners = ['u-owner-a'];
  w.fleets['fl-a'].members.push('u-owner-a2');
  assert.equal(w.deviceLog('dev-1', { event: 'reset', caller: 'system' }).passed, 0);
  assert.equal(w.tails.get('tail-1').ended_reason, 'authority');
  assert.equal(w.readLogTail('u-owner-a2', 'tail-1').error.code, 'forbidden');
  assert.equal(w.renewLogTail('u-owner-a2', 'tail-1').error.code, 'forbidden');
  w.fleets['fl-a'].members.pop();
  assert.equal(w.readLogTail('u-owner-a2', 'tail-1').error.code, 'not_found');
  w = mk();
  w.users['u-owner-a2'].disabled = true;
  w.sweepJobs();
  assert.equal(w.tails.get('tail-1').ended_reason, 'authority');
  w = mk();
  lifecycleChange(w, 'dev-1', { operation: 'device.remove' });
  assert.equal(w.tails.get('tail-1').ended_reason, 'revoked');
  const m = withCaps(['stream.logs'], ['dev-5']);
  m.subscribeLogTail('u-owner-b', 'dev-5');
  lifecycleChange(m, 'dev-5', { operation: 'device.move', fleet_id: 'fl-d' }, 'u-owner-b');
  assert.equal(m.tails.get('tail-1').ended_reason, 'moved');
  assert.deepEqual(LOGTAIL_END_REASONS, ['client', 'expired', 'authority', 'revoked', 'moved']);
  assert.deepEqual(m.invariants([]), []);
});

test('the invariants name a console line kept after it left, a console outcome against its job, a length on another entry, a lease too long, a line after the end, to a caller without the right or past the bounds, and a secret in a live log', () => {
  const name = (edit, re) => { const w = withCaps(['cli.run', 'stream.logs']); const id = conApply(w, 'dev-6', 'get name').body.job.id; w.subscribeLogTail('u-owner-a', 'dev-6'); w.deviceLog('dev-6', { event: 'reset', caller: 'system' }); assert.deepEqual(w.invariants([]), []); edit(w, id); const m = w.invariants([]); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  name((w, id) => { w.jobs.find((j) => j.id === id).state = 'dispatched'; }, /is kept after it was sent/);
  name((w) => { w.consoleLines.set('job-77', 'x'); }, /is kept after it was sent, or for nothing/);
  name((w, id) => { w.jobs.find((j) => j.id === id).console.outcome = 'ran'; }, /shows a console line ran while it is accepted/);
  name((w, id) => { const j = w.jobs.find((x) => x.id === id); j.state = 'succeeded'; j.console.outcome = 'refused'; w.consoleLines.clear(); }, /shows a console line refused while it is succeeded/);
  name((w, id) => { delete w.jobs.find((j) => j.id === id).console; }, /console line without its console view/);
  name((w, id) => { w.jobs.find((j) => j.id === id).expires_at += 1; }, /may wait longer than 600 seconds/);
  name((w, id) => { w.jobs.find((j) => j.id === id).console.lines = Array(65).fill('x'); }, /more console output than the bound/);
  name((w, id) => { w.jobs.find((j) => j.id === id).console.lines = ['a\u0007']; }, /more console output than the bound, or a control character/);
  name((w) => { w.audit[0].line_bytes = 3; w.audit.at(-1).line_bytes = 3; }, /names a line's length without being a console request/);
  name((w) => { delete w.audit[0].line_bytes; }, /is one that names none/);
  name((w) => { w.tails.get('tail-1').expires_at += 1; }, /has a lease longer than 900 seconds/);
  name((w) => { w.tails.get('tail-1').owner_at_start = false; }, /made by a caller who is not a Fleet Owner/);
  name((w) => { w.tails.get('tail-1').trail[0].owner = false; }, /passed a line outside its lease, to a caller without the right/);
  name((w) => { w.tails.get('tail-1').trail[0].at = w.tails.get('tail-1').trail[0].lease_until; }, /passed a line outside its lease/);
  name((w) => { w.tails.get('tail-1').trail[0].live = false; }, /of a device not live in its fleet/);
  name((w) => { w.tails.get('tail-1').trail[0].fleet = false; }, /of a device not live in its fleet/);
  name((w) => { const t = w.tails.get('tail-1'); t.events.unshift({ id: 'ev-0', kind: 'ended', at: 0, reason: 'client' }); }, /goes on after its end/);
  name((w) => { w.tails.get('tail-1').state = 'ended'; }, /stream disagrees/);
  name((w) => { const t = w.tails.get('tail-1'); for (let i = 0; i < LOGTAIL_BUFFER; i++) t.events.push({ ...t.events[0] }); }, /keeps more lines than its buffer/);
  name((w) => { for (let i = 0; i < 2; i++) w.tails.set(`tail-x${i}`, { ...w.tails.get('tail-1'), id: `tail-x${i}`, actor: `u-owner-a${i}`, trail: [], events: [] }); }, /has more live tails than the bound/);
  name((w) => { for (let i = 0; i < 4; i++) w.tails.set(`tail-x${i}`, { ...w.tails.get('tail-1'), id: `tail-x${i}`, device: `dev-x${i}`, trail: [], events: [] }); }, /u-owner-a has more live tails than the bound/);
  name((w) => { w.tails.get('tail-1').events[0].line.what = 'PLANTED-CHANNEL-KEY-C5V'; }, /a key, a secret, a location, a packet or a message text of a device is in a live log/);
  name((w) => { w.audit.find((e) => e.action === 'logtail_started').subscription_id = undefined; }, /is one's that names none/);
  name((w) => { w.audit[0].subscription_id = 'tail-1'; }, /names a subscription without being one's/);
});

test('a random walk of console lines, live logs, device answers, lost rights, revocations and ticks never breaks an invariant, shows no secret, lets nobody but a Fleet Owner subscribe, and leaves no subscription past its lease', () => {
  const r = rng(270);
  const actors = ['u-owner-a', 'u-owner-a2', 'u-user-1', 'u-user-2', 'u-admin', 'u-owner-b', 'u-outsider'];
  const devs = ['dev-1', 'dev-2', 'dev-6'];
  const reached = new Set();
  for (let walk = 0; walk < 20; walk++) {
    const w = withCaps(['cli.run', 'stream.logs'], devs, COOWNERS_A);
    for (let step = 0; step < 120; step++) {
      const actor = actors[Math.floor(r() * actors.length)];
      const dev = devs[Math.floor(r() * devs.length)];
      const pick = (a) => a[Math.floor(r() * a.length)];
      const tails = [...w.tails.keys()];
      const jobs = w.jobs.map((j) => j.id);
      const x = r();
      let ans = null;
      if (x < 0.12) ans = conSend(w, dev, pick(['get name', 'erase', 'set wifi.pwd PLANTED-WIFI-PASSWORD-W4K', 'x'.repeat(160), 'a\nb']), actor, pick([`k${walk}-${step}`, 'k-shared']));
      else if (x < 0.22) { const s = w.subscribeLogTail(actor, dev); ans = s; if (s.status === 201) { reached.add('subscribed'); assert.ok(w.standing(actor, dev).held.has('fleet_owner'), `${actor} subscribed to ${dev}`); } }
      else if (x < 0.30 && tails.length) ans = w.renewLogTail(actor, pick(tails));
      else if (x < 0.36 && tails.length) { const t = pick(tails); ans = w.endLogTail(pick([actor, w.tails.get(t).actor]), t); }
      else if (x < 0.46 && tails.length) { ans = w.readLogTail(pick([actor, w.tails.get(tails[0]).actor]), pick(tails)); if (ans.status === 200) for (const e of ans.body.events) if (e.kind === 'ended') reached.add(e.reason); }
      else if (x < 0.60) w.deviceLog(dev, { event: pick(LOG_EVENTS), caller: pick(LOG_CALLERS), what: pick(['write', 'PLANTED-SECRET-DEV1-K9Q', 'PLANTED-MESSAGE-TEXT-M7X']), text: pick(PLANTED_ALL), raw: pick(PLANTED_ALL) }, pick(['logs', 'logs', 'packets']));
      else if (x < 0.66 && jobs.length) w.deliver(pick(jobs));
      else if (x < 0.74 && jobs.length) { const id = pick(jobs); const j = w.jobs.find((y) => y.id === id); w.deviceEvent(id, { kind: 'result', signed: conSigned(j.device_id, id, pick([ran(`out ${pick(PLANTED_ALL)}`), ran('ok', { status: 'unknown-command' }), { error: 'secret-class' }])) }); }
      else if (x < 0.82) w.now += pick([1, 60, 300, 600, 899, 900]);
      else if (x < 0.86) w.fleets['fl-a'].owners = pick([['u-owner-a', 'u-owner-a2'], ['u-owner-a'], ['u-owner-a2']]);
      else if (x < 0.88) { const by = pick(w.fleets['fl-a'].owners); const live = w.activeTails().map((t) => t.device); const p = w.previewOperation(by, live.length ? pick(live) : pick(devs), { operation: pick(['device.revoke', 'device.remove', 'device.report_lost']) }); if (p.status === 200) w.applyPreview(by, p.body.preview_id, { idempotency_key: `lc${walk}-${step}`, confirm_token: p.body.confirm_token }); }
      else if (x < 0.92) { w.auditDown = !w.auditDown; }
      else if (jobs.length) w.cancelJob(actor, pick(jobs));
      if (ans?.body) assert.deepEqual(w.answerProblems('answer', ans.body), [], JSON.stringify(ans.body).slice(0, 200));
      for (const j of w.jobs) if (j.console) { reached.add(`con:${j.console.outcome}`); assert.deepEqual(w.answerProblems('job', w.jobView(j)), []); }
      assert.deepEqual(w.invariants([]), [], `walk ${walk} step ${step}`);
      w.sweepTails();
      for (const t of w.tails.values()) if (t.ended_reason) reached.add(t.ended_reason);
      for (const t of w.activeTails()) assert.ok(w.now < t.expires_at && t.expires_at - t.renewed_at <= LOGTAIL_LEASE_S, `${t.id} outlives its lease`);
    }
  }
  for (const want of ['subscribed', 'client', 'expired', 'authority', 'revoked', 'con:ran', 'con:refused', 'con:pending']) assert.ok(reached.has(want), `${want}: ${[...reached]}`);
});

test('the Console and the live log are rows of the allowlist that are the Fleet Owner\'s alone; the profile, the document and the README carry their numbers and names', () => {
  assert.deepEqual(OPERATIONS['console.run'], { allow: ['fleet_owner'], kind: 'run' });
  assert.deepEqual(OPERATIONS['logtail.subscribe'], { allow: ['fleet_owner'], kind: 'stream', capability: 'stream.logs' });
  assert.deepEqual([CEILING['console.run'], CEILING['logtail.subscribe']], [['fleet_owner'], ['fleet_owner']]);
  assert.ok(JOB_OPERATIONS.includes('console.run') && !JOB_OPERATIONS.includes('logtail.subscribe'));
  for (const a of ['console_requested', 'logtail_started', 'logtail_renewed', 'logtail_ended', 'logtail_expired']) assert.ok(AUDIT_ACTIONS.includes(a), a);
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.equal(profile.parameters.console_line_max_bytes, 159);
  assert.equal(profile.parameters.logtail_lease_s, 900);
  const readme = readFileSync('device-management/v1/README.md', 'utf8');
  assert.match(readme, /## Console\n/);
  assert.match(readme, /## Live log tail\n/);
  assert.match(readme, /has not shipped in a public firmware release/);
  assert.match(readme, /Nothing of the Console or of the live log has run against a device/);
  const doc = readFileSync('device-management/v1/openapi.yaml', 'utf8');
  for (const op of ['subscribeLogTail', 'renewLogTail', 'endLogTail', 'readLogTail']) assert.ok(doc.includes(`operationId: ${op}`), op);
  assert.ok(doc.includes('text/event-stream:\n              schema: { $ref: \'#/components/schemas/LogTailEvent\' }'));
  // a widened document is refused by the validator
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replace('line: { type: string, minLength: 1, maxLength: 159,', 'line: { type: string, minLength: 1, maxLength: 512,')), /bound on a console line differs/, 'a longer line');
  refuses(yaml((t) => t.replace('outcome: { type: string, enum: [pending, ran, unknown_command, refused, unknown]', 'outcome: { type: string, enum: [pending, ran, refused, unknown]')), /console job differs/, 'a console outcome');
  refuses(yaml((t) => t.replace('event: { type: string, enum: [posture, refused,', 'event: { type: string, enum: [message, posture, refused,')), /log line differs/, 'a log event');
  refuses(yaml((t) => t.replace('        lease_s: { const: 900 }\n        ended_reason: { oneOf: [{ $ref: \'#/components/schemas/LogTailEndReason\' }, { type: \'null\' }] }\n        audit_id', '        lease_s: { const: 3600 }\n        ended_reason: { oneOf: [{ $ref: \'#/components/schemas/LogTailEndReason\' }, { type: \'null\' }] }\n        audit_id')), /live log subscription differs/, 'a longer lease');
  refuses(yaml((t) => t.replace('enum: [client, expired, authority, revoked, moved]', 'enum: [client, expired]')), /live log subscription differs/, 'an end reason dropped');
  refuses(yaml((t) => t.replace('class: { type: string, enum: [read, write, secret,', 'class: { type: string, enum: [read, write, admin, secret,')), /console job differs/, 'a console class');
  refuses(yaml((t) => t.replace('caller: { type: string, enum: [cable, ble,', 'caller: { type: string, enum: [radio, cable, ble,')), /log line differs/, 'a log caller');
  const prof = (edit) => (read, write) => { const p = read('profile.json'); edit(p); write('profile.json', p); };
  refuses(prof((p) => { p.parameters.logtail_lease_s = 3600; }), /parameters differ/, 'a lease in the profile');
  refuses(prof((p) => { p.console.outcomes.pop(); }), /profile\.json console differs/, 'a console outcome in the profile');
  refuses(prof((p) => { p.logtail.events.push('message'); }), /profile\.json logtail differs/, 'a log event in the profile');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.audit_entry_console.line = 'get name'; write('fixtures/examples.json', f); }, /audit_entry_console does not match both audit schemas/, 'a console entry with its line');
  refuses((read, write) => { const f = read('fixtures/examples.json'); delete f.invalid.audit_console_with_the_line.line; write('fixtures/examples.json', f); }, /must refuse audit_console_with_the_line/, 'a console entry the schema must refuse');
});

test('the replay checks every console answer and live log, and the coverage requires each console outcome, end reason and withheld line', () => {
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const c of f.cases) replayCase(c, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  const gap = (edit, re) => { const g = fresh(); edit(g); const m = coverageGaps(g); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  for (const o of CONSOLE_OUTCOMES) gap((g) => g.seen.console.delete(o), new RegExp(`shows a console line ${o}$`));
  for (const e of LOGTAIL_END_REASONS) gap((g) => g.seen.tailEnds.delete(e), new RegExp(`ended for the reason ${e}$`));
  for (const w of ['revoked', 'not_logs', 'not_a_log_line']) gap((g) => g.seen.logWithheld.delete(w), new RegExp(`withheld as ${w}$`));
  gap((g) => { g.seen.logRedacted = false; }, /no case shows a log line with something removed/);
  for (const r of ['dm-console', 'dm-console-bounds', 'dm-console-unsupported', 'dm-console-line-kept', 'dm-console-result', 'dm-console-secrets', 'dm-logtail', 'dm-logtail-lease', 'dm-logtail-content', 'dm-logtail-bound', 'dm-logtail-audit']) gap((g) => g.cited.delete(r), new RegExp(`exercises the rule ${r}$`));
  // a leak in an answer is named by the replay: a case whose device answers with a secret the Backend does not remove fails
  const leak = (c, edit) => { const x = clone(c); edit(x); return replayCase(x, ctx); };
  const con07 = ctx.files['console.json'].cases.find((c) => c.id === 'con-07');
  const w = new Backend(mergeWorld(ctx.baseWorld, con07.setup));
  w.privateLiterals = () => [];
  assert.ok(w.consoleOutput('PLANTED-WIFI-PASSWORD-W4K').lines[0].includes('PLANTED'));
  const lt06 = ctx.files['logtail.json'].cases.find((c) => c.id === 'lt-06');
  const msgs = leak(lt06, (x) => { x.steps.push({ do: 'tail', actor: 'u-owner-a', subscription: 'tail-1', expect: { status: 200 } }); });
  assert.deepEqual(msgs, []);
  // the replay calls answerProblems on a live log, a job and an apply
  const orig = Backend.prototype.answerProblems;
  const calls = new Set();
  Backend.prototype.answerProblems = function (name, body) { calls.add(name); return orig.call(this, name, body); };
  try { for (const id of ['con-01', 'lt-01']) replayCase([...ctx.files['console.json'].cases, ...ctx.files['logtail.json'].cases].find((c) => c.id === id), ctx); } finally { Backend.prototype.answerProblems = orig; }
  for (const op of ['getJob', 'sendConsoleLine', 'subscribeLogTail', 'renewLogTail', 'endLogTail', 'readLogTail']) assert.ok(calls.has(op), op);
  // a stream event of another shape, and a live log that carries a secret, are each named by the replay
  const lt01 = ctx.files['logtail.json'].cases.find((c) => c.id === 'lt-01');
  const read = Backend.prototype.readLogTail;
  try {
    Backend.prototype.readLogTail = function (...a) { const r = read.apply(this, a); if (r.body) r.body.events = r.body.events.map((e) => ({ ...e, extra: 1 })); return r; };
    assert.ok(replayCase(lt01, ctx).some((m) => /a stream event does not match LogTailEvent/.test(m)));
    Backend.prototype.readLogTail = function (...a) { const r = read.apply(this, a); if (r.body) r.body.note = 'PLANTED-SECRET-DEV5-R2T'; return r; };
    assert.ok(replayCase(lt01, ctx).some((m) => /readLogTail carries a key, a secret/.test(m)));
  } finally { Backend.prototype.readLogTail = read; }
});

test('review of draft.8: a short secret such as a PIN is removed as a whole token, the longest secret first, and an owed audit entry keeps the time of the end', () => {
  const w = withCaps(['cli.run', 'stream.logs']);
  assert.deepEqual(w.shortSecrets(), ['123456']);
  assert.ok(!w.privateLiterals().includes('123456'));
  for (const [text, out, red] of [
    ['ble.pin = 123456', 'ble.pin = ***', true], ['pin:123456;', 'pin:***;', true], ['123456', '***', true], ['a-123456-b', 'a-***-b', true],
    ['uptime 1234567', 'uptime 1234567', false], ['x123456', 'x123456', false], ['1234560', '1234560', false], ['12345', '12345', false],
  ]) assert.deepEqual(w.redactText(text), { text: out, redacted: red }, text);
  assert.equal(w.leaksIn('pin-123456'), true);
  assert.equal(w.leaksIn('x1234567'), false);
  // a secret of any length counts: a one-character device secret too, never a longer number that holds it
  const z = world({ devices: { 'dev-2': { secret: '7' } } });
  assert.deepEqual(z.redactText('code 7, count 17'), { text: 'code ***, count 17', redacted: true });
  // the longest first: a shorter secret inside a longer one leaves nothing of the longer one showing
  const l = world({ devices: { 'dev-2': { secret: 'zzshort-secret-zz' }, 'dev-3': { secret: 'short-secret' } } });
  assert.deepEqual(l.redactText('a zzshort-secret-zz b short-secret'), { text: 'a *** b ***', redacted: true });
  // a log line and a console reply lose the PIN; the answers and the invariants name a leak of it
  w.subscribeLogTail('u-owner-a', 'dev-1');
  assert.deepEqual(w.deviceLog('dev-1', { event: 'refused', caller: 'mqtt', what: '123456' }), { passed: 1, redacted: true });
  assert.equal(w.tails.get('tail-1').events[0].line.what, null);
  const id = conApply(w, 'dev-1', 'get ble.pin').body.job.id;
  w.deliver(id);
  w.deviceEvent(id, { kind: 'result', signed: conSigned('dev-1', id, ran('ble.pin = 123456')) });
  assert.deepEqual(w.getJob('u-owner-a', id).body.console.lines, ['ble.pin = ***']);
  assert.deepEqual(w.invariants([]), []);
  assert.deepEqual(w.answerProblems('x', { console: { lines: ['pin 123456'] } }), ['x carries a short secret in device text']);
  assert.deepEqual(w.answerProblems('x', { events: [{ line: { what: '123456' } }] }), ['x carries a short secret in device text']);
  assert.deepEqual(w.answerProblems('x', { ts: 123456, console: { lines: ['uptime 1234567'] } }), []);
  w.tails.get('tail-1').events[0].line.what = '123456';
  assert.ok(w.invariants([]).some((m) => /was passed a secret the Backend holds/.test(m)));
  w.tails.get('tail-1').events[0].line.what = null;
  w.jobs.find((j) => j.id === id).console.lines = ['pin 123456'];
  assert.ok(w.invariants([]).some((m) => /shows a secret the Backend holds in its console output/.test(m)));
  // an owed entry keeps the time the subscription ended, not the time it was written
  const a = withCaps(['stream.logs']);
  a.subscribeLogTail('u-owner-a', 'dev-6');
  a.auditDown = true;
  a.endLogTail('u-owner-a', 'tail-1');
  const endedAt = a.now;
  a.now += 45;
  a.auditDown = false;
  a.sweepJobs();
  assert.deepEqual([a.audit.at(-1).action, a.audit.at(-1).at], ['logtail_ended', endedAt]);
});

// ---- draft.9: the opening of an enrolment under an Idempotency-Key, the read of an enrolment, the accounts of a fleet, and the typed steps before the provisioning
const openKey = (w, key, body = { role: 'companion' }, actor = 'u-owner-a', fleet = 'fl-a') => w.createEnrolment(actor, fleet, body, { idempotency_key: key });

test('the opening of an enrolment needs a key; the same key and request replay the first enrolment, another request under the key conflicts, and a key is its caller\'s own', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  assert.equal(w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }, {}).error.code, 'bad_request');
  assert.equal(w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }, { idempotency_key: '' }).error.code, 'bad_request');
  assert.equal(w.createEnrolment(null, 'fl-a', { role: 'companion' }, {}).error.code, 'unauthenticated', 'the session is looked at before the key');
  assert.equal(w.createEnrolment('u-user-1', 'fl-a', { role: 'companion' }, {}).error.code, 'bad_request', 'the key is looked at before the fleet');
  const first = openKey(w, 'k1');
  assert.equal(first.status, 201);
  const replay = openKey(w, 'k1');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  assert.equal(replay.body.binding_nonce, nonceFor('peer-a', 'enr-1'));
  assert.equal(w.jobs.length, 1);
  assert.equal(w.audit.length, 1);
  // another request, or the same one for another fleet, is a conflict, and the first is still answered
  for (const body of [{ role: 'repeater' }, { role: 'companion', ttl_s: 60 }, { role: 'companion', assign_to: 'u-user-4' }]) assert.equal(openKey(w, 'k1', body).error.code, 'idempotency_conflict', JSON.stringify(body));
  assert.equal(w.jobs.length, 1);
  assert.equal(openKey(w, 'k1').body.enrolment_id, 'enr-1');
  const z = world();
  assert.equal(openKey(z, 'kz', { role: 'repeater' }, 'u-owner-b', 'fl-b').status, 201);
  assert.equal(openKey(z, 'kz', { role: 'repeater' }, 'u-owner-b', 'fl-d').error.code, 'idempotency_conflict');
  // another request under a key used for something else is a conflict too, and the other way round
  w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k-read' });
  assert.equal(openKey(w, 'k-read').error.code, 'idempotency_conflict');
  assert.equal(w.startRead('u-owner-a', 'dev-1', { operation: 'health.read' }, { idempotency_key: 'k1' }).error.code, 'idempotency_conflict');
  // the key is its caller's own: a co-owner's identical request opens an enrolment of their own, with a nonce of its own
  const other = openKey(w, 'k1', { role: 'companion' }, 'u-owner-a2');
  assert.equal(other.status, 201);
  assert.equal(other.body.enrolment_id, 'enr-2');
  assert.notEqual(other.body.binding_nonce, first.body.binding_nonce);
  assert.equal(openKey(w, 'k1', { role: 'companion' }, 'u-owner-a2').body.binding_nonce, other.body.binding_nonce);
  // who is not an owner is refused or not found whatever the key, and is shown nothing of an owner's enrolment
  assert.equal(openKey(w, 'k1', { role: 'companion' }, 'u-user-1').error.code, 'forbidden');
  assert.equal(openKey(w, 'k1', { role: 'companion' }, 'u-outsider').error.code, 'not_found');
  assert.equal(openKey(w, 'k1', { role: 'companion' }, 'u-owner-b').error.code, 'not_found');
  assert.deepEqual(w.invariants([]), []);
});

test('a replay carries the nonce only while the enrolment is open, writes nothing, and needs neither the account nor the audit; the caller must still own the fleet', () => {
  const w = world({ devices: { 'dev-m1': { assigned: null }, ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`dev-q${i}`, { ...WORLD.devices['dev-3'], fingerprint: `fp-q-000${i}`, assigned: 'u-user-4', node_key: syntheticKey(`q${i}`).public_hex, uid: syntheticUid(`q${i}`) }])) } });
  const open = openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' });
  assert.equal(open.status, 201);
  assert.equal(openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' }).body.binding_nonce, open.body.binding_nonce);
  // a fifth device was assigned meanwhile, and the audit is down: the replay is still the first answer, and a new request is not
  w.devices['dev-3'].assigned = 'u-user-4';
  assert.equal(openKey(w, 'k2', { role: 'companion', assign_to: 'u-user-4' }).error.code, 'assignment_limit');
  assert.equal(openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' }).status, 200);
  w.auditDown = true;
  const audits = w.audit.length;
  assert.equal(openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' }).status, 200);
  assert.equal(openKey(w, 'k3', { role: 'repeater' }).error.code, 'unavailable');
  w.auditDown = false;
  assert.equal(w.audit.length, audits);
  w.devices['dev-3'].assigned = null;
  // bound, then completed: the nonce is spent and the replay says so
  assert.equal(w.bindEnrolment('u-user-4', 'enr-1', signedBind(w, 'enr-1')).status, 200);
  const bound = openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' });
  assert.deepEqual([bound.status, bound.body.state, bound.body.binding_nonce, bound.body.device_id], [200, 'bound', null, 'dev-101']);
  assert.equal(w.confirmEnrolment('u-user-4', 'enr-1', readBack(w)).status, 200);
  const done = openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' });
  assert.deepEqual([done.body.state, done.body.binding_nonce, done.body.job.state], ['completed', null, 'succeeded']);
  // expired and cancelled
  openKey(w, 'k4', { role: 'repeater', ttl_s: 60 });
  w.now += 60;
  assert.deepEqual([openKey(w, 'k4', { role: 'repeater', ttl_s: 60 }).body].map((b) => [b.state, b.binding_nonce, b.job.state])[0], ['expired', null, 'expired']);
  const c = openKey(w, 'k5', { role: 'repeater' });
  w.cancelJob('u-owner-a', c.body.job.id);
  assert.deepEqual([openKey(w, 'k5', { role: 'repeater' }).body].map((b) => [b.state, b.binding_nonce])[0], ['cancelled', null]);
  // an owner who was demoted, and an account that was disabled, are refused whatever they replay
  w.fleets['fl-a'].owners = ['u-owner-a2'];
  w.fleets['fl-a'].members.push('u-owner-a');
  assert.equal(openKey(w, 'k5', { role: 'repeater' }).error.code, 'forbidden');
  w.users['u-owner-a'].disabled = true;
  assert.equal(openKey(w, 'k5', { role: 'repeater' }).error.code, 'unauthenticated');
  assert.deepEqual(w.invariants([]), []);
});

test('an enrolment is read by the owner who opened it and every owner of its fleet, with no secret, and by the account it names, with its nonce while it is open; by nobody else', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  const open = openKey(w, 'k1', { role: 'companion', assign_to: 'u-user-4' });
  const read = w.getEnrolment('u-owner-a', 'enr-1');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, { enrolment_id: 'enr-1', fleet_id: 'fl-a', role: 'companion', enrolee_id: 'u-user-4', assignee_id: 'u-user-4', state: 'open', expires_at: open.body.expires_at, device_id: null, job_id: open.body.job_id, device_refusal: null });
  assert.deepEqual(w.getEnrolment('u-owner-a2', 'enr-1').body, read.body);
  // the account it names reads the same, and the nonce the create gave
  assert.deepEqual(w.getEnrolment('u-user-4', 'enr-1').body, { ...read.body, binding_nonce: open.body.binding_nonce });
  assert.equal(open.body.binding_nonce, nonceFor('peer-a', 'enr-1'));
  for (const actor of ['u-user-1', 'u-user-2', 'u-user-3', 'u-admin', 'u-both', 'u-owner-b', 'u-outsider']) assert.equal(w.getEnrolment(actor, 'enr-1').error.code, 'not_found', actor);
  assert.equal(w.getEnrolment('u-owner-a', 'enr-9').error.code, 'not_found');
  assert.equal(w.getEnrolment('u-user-4', 'enr-9').error.code, 'not_found');
  assert.equal(w.getEnrolment('u-owner-a', '').error.code, 'not_found');
  assert.equal(w.getEnrolment(null, 'enr-1').error.code, 'unauthenticated');
  assert.equal(w.getEnrolment('u-gone', 'enr-1').error.code, 'unauthenticated');
  assert.equal(w.getEnrolment('system', 'enr-1').error.code, 'unauthenticated');
  // a Repeater is assigned to nobody; its opener is its enrolee and reads its nonce as the create gave it
  const rep = openKey(w, 'k2', { role: 'repeater' });
  assert.deepEqual([w.getEnrolment('u-owner-a', 'enr-2').body.enrolee_id, w.getEnrolment('u-owner-a', 'enr-2').body.assignee_id], ['u-owner-a', null]);
  assert.equal(w.getEnrolment('u-owner-a', 'enr-2').body.binding_nonce, rep.body.binding_nonce);
  assert.ok(!('binding_nonce' in w.getEnrolment('u-owner-a2', 'enr-2').body));
  // no owner's read of another account's enrolment ever has the nonce, in any state; the enrolee's has it only while it is open
  const nonce = nonceFor('peer-a', 'enr-1');
  const seenStates = new Set();
  const look = () => {
    for (const actor of ['u-owner-a', 'u-owner-a2']) { const r = w.getEnrolment(actor, 'enr-1'); assert.equal(r.status, 200); seenStates.add(r.body.state); assert.ok(!JSON.stringify(r.body).includes(nonce)); assert.ok(!('binding_nonce' in r.body)); assert.deepEqual(w.enrolmentReadProblems(actor, r.body), []); }
    const r = w.getEnrolment('u-user-4', 'enr-1');
    assert.equal(r.status, 200);
    assert.equal(r.body.binding_nonce, r.body.state === 'open' ? nonce : null);
    assert.deepEqual(w.enrolmentReadProblems('u-user-4', r.body), []);
  };
  look();
  w.bindEnrolment('u-user-4', 'enr-1', signedBind(w, 'enr-1'));
  look();
  assert.equal(w.getEnrolment('u-owner-a', 'enr-1').body.device_id, 'dev-101');
  w.confirmEnrolment('u-user-4', 'enr-1', { outcome: 'refused', code: 'bad_broker_roles' });
  assert.equal(w.getEnrolment('u-owner-a', 'enr-1').body.device_refusal, 'bad_broker_roles');
  w.confirmEnrolment('u-user-4', 'enr-1', readBack(w));
  w.cancelJob('u-owner-a', 'job-2');
  look();
  assert.ok(['bound', 'completed', 'open'].every((x) => seenStates.has(x)));
  assert.equal(w.getEnrolment('u-owner-a', 'enr-2').body.state, 'cancelled');
  assert.equal(w.getEnrolment('u-owner-a', 'enr-2').body.binding_nonce, null);
  w.now += 2000;
  assert.equal(w.getEnrolment('u-owner-a', 'enr-1').body.state, 'completed');
  // the read sees an expiry that came; the creator reads after losing the fleet and a stranger does not
  openKey(w, 'k3', { role: 'repeater', ttl_s: 30 });
  w.now += 30;
  assert.equal(w.getEnrolment('u-owner-a', 'enr-3').body.state, 'expired');
  assert.equal(w.getEnrolment('u-owner-a', 'enr-3').body.binding_nonce, null);
  w.fleets['fl-a'].owners = ['u-owner-a2'];
  assert.equal(w.getEnrolment('u-owner-a', 'enr-3').status, 200);
  assert.equal(w.getEnrolment('u-owner-a2', 'enr-3').status, 200);
  assert.equal(w.getEnrolment('u-user-1', 'enr-3').error.code, 'not_found');
  // the read's own check names the nonce, the member and the enrolee's nonce
  const probe = world();
  openKey(probe, 'k1', { role: 'companion', assign_to: 'u-user-4' });
  const n1 = nonceFor('peer-a', 'enr-1');
  assert.deepEqual(probe.enrolmentReadProblems('u-owner-a', { enrolment_id: 'enr-1', x: n1 }), ['a read of an enrolment carries a binding nonce']);
  assert.deepEqual(probe.enrolmentReadProblems('u-owner-a', { enrolment_id: 'enr-1', binding_nonce: null }), ['a read of an enrolment has a binding_nonce member']);
  assert.deepEqual(probe.enrolmentReadProblems('u-user-1', { enrolment_id: 'enr-1', binding_nonce: n1 }), ['a read of an enrolment has a binding_nonce member']);
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', binding_nonce: n1 }), []);
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', x: n1, binding_nonce: n1 }), ['a read of an enrolment carries a binding nonce']);
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1' }), ['the enrolee\'s read of an enrolment has no binding_nonce member', 'the enrolee\'s read of an open enrolment does not carry its nonce']);
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', binding_nonce: null }), ['the enrolee\'s read of an open enrolment does not carry its nonce']);
  openKey(probe, 'k2', { role: 'companion', assign_to: 'u-user-4' });
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', binding_nonce: nonceFor('peer-a', 'enr-2') }), ['the enrolee\'s read of an open enrolment does not carry its nonce']);
  probe.users['u-owner-a'].disabled = true;
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', binding_nonce: n1 }), ['the enrolee\'s read carries a nonce after the enrolment stopped being open']);
  probe.users['u-owner-a'].disabled = false;
  probe.fleets['fl-a'].owners = ['u-owner-a2'];
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', binding_nonce: n1 }), ['the enrolee\'s read carries a nonce after the enrolment stopped being open']);
  probe.fleets['fl-a'].members = ['u-user-1'];
  assert.deepEqual(probe.enrolmentReadProblems('u-user-4', { enrolment_id: 'enr-1', binding_nonce: null }), ['a read of an enrolment has a binding_nonce member']);
});

test('the accounts of a fleet are a Fleet Owner\'s: an id and a display name each, the enabled owners and members once, by name then id, and no address', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'], members: ['u-user-4', 'u-user-1', 'u-owner-a', 'u-gone', 'u-user-2'] } } });
  const r = w.listFleetAccounts('u-owner-a', 'fl-a');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((x) => x.user_id), ['u-owner-a', 'u-owner-a2', 'u-user-1', 'u-user-2', 'u-user-4']);
  assert.ok(r.body.items.every((x) => Object.keys(x).sort().join() === 'display_name,user_id'));
  assert.ok(!JSON.stringify(r.body).includes('planted-address'));
  assert.deepEqual(w.accountsProblems('fl-a', r.body), []);
  assert.deepEqual(w.listFleetAccounts('u-owner-a2', 'fl-a').body, r.body);
  assert.equal(w.listFleetAccounts('u-user-1', 'fl-a').error.code, 'forbidden');
  assert.equal(w.listFleetAccounts('u-admin', 'fl-a').error.code, 'forbidden');
  assert.equal(w.listFleetAccounts('u-both', 'fl-a').error.code, 'forbidden');
  for (const actor of ['u-owner-b', 'u-outsider', 'u-user-3']) assert.equal(w.listFleetAccounts(actor, 'fl-a').error.code, 'not_found', actor);
  assert.equal(w.listFleetAccounts('u-owner-a', 'fl-nobody').error.code, 'not_found');
  assert.equal(w.listFleetAccounts(null, 'fl-a').error.code, 'unauthenticated');
  assert.equal(w.listFleetAccounts('u-gone', 'fl-a').error.code, 'unauthenticated');
  assert.equal(w.listFleetAccounts('u-both', 'fl-c').status, 200);
  // ordered by display name then id, and a nameless account is shown by its id
  const o = world({ users: { 'u-user-1': { name: 'Sam' }, 'u-user-2': { name: 'Sam' }, 'u-user-4': { name: 'Abe' }, 'u-zed': {} }, fleets: { 'fl-a': { members: ['u-zed', 'u-user-2', 'u-user-1', 'u-user-4'] } } });
  assert.deepEqual(o.listFleetAccounts('u-owner-a', 'fl-a').body.items.map((x) => [x.user_id, x.display_name]), [['u-user-4', 'Abe'], ['u-owner-a', 'Cleo Owner (synthetic)'], ['u-user-1', 'Sam'], ['u-user-2', 'Sam'], ['u-zed', 'u-zed']]);
  // the answer's own check names a leak, a stranger, a disabled account and a repeat
  const p = (items) => w.accountsProblems('fl-a', { items });
  assert.ok(p([{ user_id: 'u-owner-a', display_name: 'x', email: 'y' }]).some((m) => /more than an id and a display name/.test(m)));
  assert.ok(p([{ user_id: 'u-owner-b', display_name: 'x' }]).some((m) => /who is not of the fleet/.test(m)));
  assert.ok(p([{ user_id: 'u-gone', display_name: 'x' }]).some((m) => /disabled/.test(m)));
  assert.ok(p([{ user_id: 'u-owner-a', display_name: 'x' }, { user_id: 'u-owner-a', display_name: 'x' }]).some((m) => /twice/.test(m)));
  assert.ok(p([{ user_id: 'u-owner-a', display_name: 'planted-address-owner-a@example.invalid' }]).some((m) => /address/.test(m)));
  // an owner who was demoted is refused from the next request
  w.fleets['fl-a'].owners = ['u-owner-a2'];
  assert.equal(w.listFleetAccounts('u-owner-a', 'fl-a').error.code, 'forbidden');
  // the accounts are a Fleet Owner's alone, an enrolment is read by its fleet's owners and by its enrolee, and no device lists either
  assert.deepEqual(OPERATIONS['enrolment.read'], { allow: ['enrolee', 'fleet_owner'], kind: 'enrol' });
  assert.deepEqual(OPERATIONS['fleet.accounts'], { allow: ['fleet_owner'], kind: 'direct' });
  assert.deepEqual(CEILING['enrolment.read'], ['enrolee', 'fleet_owner']);
  assert.deepEqual(CEILING['fleet.accounts'], ['fleet_owner']);
  for (const d of world().capabilities('u-owner-a').body.devices) assert.ok(!d.operations.some((x) => ['enrolment.read', 'fleet.accounts'].includes(x.operation)));
});

const GOOD_STEPS = {
  broker: { step: 1, kind: 'broker_profile', profile: 1, keys: { type: 'mqtt', host: 'broker.example.invalid', port: 8883, tls: true, transport: 'tcp', path: '/mqtt', site: 'north', user: 'u', pwd: 'p', priority: 0 } },
  ca: { step: 2, kind: 'ca_anchor', profile: 1, ca: 'QUJD' },
  fp: { step: 2, kind: 'ca_anchor', profile: 1, fingerprint: 'AB:CD:EF:01' },
  wifi: { step: 1, kind: 'wifi_profile', profile: 0, ssid: 'home', pwd: 'secret', priority: 1 },
};
test('a step is the firmware\'s typed request and nothing else: its kind, its members, its keys and their values, one of ca and fingerprint, and the bounds', () => {
  const ctx = buildContext();
  const agree = (step, ok, re, why) => {
    const mine = stepProblems(step);
    assert.equal(mine.length === 0, ok, `${why}: ${JSON.stringify(mine)}`);
    if (re) assert.ok(mine.some((m) => re.test(m)), `${why}: ${JSON.stringify(mine)}`);
    assert.equal(ctx.check.ProvisioningStep(step), ok, `${why} by the schema: ${JSON.stringify(ctx.check.ProvisioningStep.errors?.slice(0, 2))}`);
  };
  for (const [name, step] of Object.entries(GOOD_STEPS)) agree(step, true, null, name);
  const bk = (keys) => ({ ...GOOD_STEPS.broker, keys });
  agree(bk({ host: 'h' }), true, null, 'a profile with one key');
  agree(bk({ host: 'h', colour: 'red' }), false, /colour is not one the firmware documents/, 'a key the firmware does not document');
  agree(bk({}), false, /no keys/, 'a profile with no keys');
  agree(bk({ 'mqtt.profile.1.host': 'h' }), false, /not one the firmware documents/, 'a key written as the device\'s setting');
  agree(bk({ tls: 'yes' }), false, /tls is not a boolean/, 'a flag that is text');
  agree(bk({ port: '8883' }), false, /port is not a integer/, 'a port that is text');
  agree(bk({ port: 0 }), false, /port is outside/, 'port 0');
  agree(bk({ port: 65536 }), false, /port is outside/, 'port 65536');
  agree(bk({ port: 65535 }), true, null, 'port 65535');
  agree(bk({ priority: -1 }), false, /priority is not a integer/, 'a negative priority');
  agree(bk({ host: 5 }), false, /host is not a string/, 'a host that is a number');
  agree({ ...GOOD_STEPS.broker, extra: 1 }, false, /carries extra, which the firmware does not document/, 'a member the firmware does not document');
  agree({ ...GOOD_STEPS.broker, ca: 'QUJD' }, false, /carries ca/, 'a broker profile with a CA');
  agree({ ...GOOD_STEPS.ca, text: 'x' }, false, /carries text/, 'the old opaque text');
  agree({ ...GOOD_STEPS.broker, profile: -1 }, false, /profile is not a number/, 'a negative profile');
  agree({ ...GOOD_STEPS.broker, profile: 1.5 }, false, /profile is not a number/, 'a fractional profile');
  agree({ ...GOOD_STEPS.broker, kind: 'dns' }, false, /kind dns/, 'a kind that is not one');
  // exactly one of ca and fingerprint
  agree({ ...GOOD_STEPS.ca, fingerprint: 'AB' }, false, /exactly one of ca and fingerprint/, 'both');
  agree({ step: 2, kind: 'ca_anchor', profile: 1 }, false, /exactly one of ca and fingerprint/, 'neither');
  agree({ ...GOOD_STEPS.ca, ca: 'A'.repeat(CA_MAX_CHARS) }, true, null, 'a CA of 1,920 characters');
  agree({ ...GOOD_STEPS.ca, ca: 'A'.repeat(CA_MAX_CHARS + 1) }, false, /at most 1920 characters/, 'a CA of 1,921 characters');
  agree({ ...GOOD_STEPS.ca, ca: 'not base64!' }, false, /not base64/, 'a CA that is not base64');
  agree({ ...GOOD_STEPS.ca, ca: '' }, false, /not base64/, 'an empty CA');
  agree({ ...GOOD_STEPS.fp, fingerprint: '' }, false, /fingerprint is not 1 to 128/, 'an empty fingerprint');
  agree({ ...GOOD_STEPS.fp, fingerprint: 'A'.repeat(129) }, false, /fingerprint is not 1 to 128/, 'a fingerprint of 129 characters');
  // the person's Wi-Fi
  agree({ ...GOOD_STEPS.wifi, ssid: '' }, false, /ssid is not 1 to 32 bytes/, 'an empty ssid');
  agree({ ...GOOD_STEPS.wifi, ssid: 'a'.repeat(33) }, false, /ssid is not 1 to 32 bytes/, 'a long ssid');
  agree({ ...GOOD_STEPS.wifi, ssid: 'a'.repeat(32) }, true, null, 'an ssid of 32 bytes');
  agree({ ...GOOD_STEPS.wifi, pwd: undefined }, false, /Wi-Fi secret/, 'no Wi-Fi secret');
  agree({ ...GOOD_STEPS.wifi, pwd: 'a'.repeat(129) }, false, /Wi-Fi secret/, 'a long Wi-Fi secret');
  agree({ ...GOOD_STEPS.wifi, pwd: '' }, true, null, 'an open network');
  agree({ ...GOOD_STEPS.wifi, priority: -1 }, false, /priority is not a number/, 'a negative Wi-Fi priority');
  assert.deepEqual(stepProblems(null), ['a step is not an object']);
  assert.deepEqual(stepProblems([]), ['a step is not an object']);
  // the vocabulary is the reference's and the document's
  assert.deepEqual(STEP_KINDS, ['broker_profile', 'ca_anchor', 'wifi_profile']);
  assert.deepEqual(ISSUED_STEP_KINDS, ['broker_profile', 'ca_anchor']);
  assert.deepEqual(Object.keys(BROKER_PROFILE_KEYS), ['type', 'host', 'port', 'tls', 'transport', 'path', 'site', 'user', 'pwd', 'priority']);
  assert.deepEqual(Object.fromEntries(Object.entries(STEP_MEMBERS).map(([k, v]) => [k, v.length])), { broker_profile: 4, ca_anchor: 5, wifi_profile: 6 });
  assert.deepEqual(SECRET_STEP_FIELDS, { broker_profile: ['user', 'pwd'], wifi_profile: ['pwd'] });
  assert.equal(CA_MAX_CHARS, 1920);
});

test('every secret of a step is marked secret in the schema, and nothing else is; the schema names the steps, the keys and the anchor\'s one-of exactly as the reference does', () => {
  const doc9 = parse(readFileSync('device-management/v1/openapi.yaml', 'utf8')).components.schemas;
  assert.equal(doc9.BrokerProfileKeys.properties.pwd['x-secret'], true);
  assert.equal(doc9.BrokerProfileKeys.properties.user['x-secret'], true);
  assert.equal(doc9.WifiProfileStep.properties.pwd['x-secret'], true);
  const marked = [];
  for (const [name, schema] of Object.entries({ BrokerProfileKeys: doc9.BrokerProfileKeys, BrokerProfileStep: doc9.BrokerProfileStep, CaAnchorStep: doc9.CaAnchorStep, WifiProfileStep: doc9.WifiProfileStep })) for (const [k, def] of Object.entries(schema.properties)) if (def['x-secret'] === true) marked.push(`${name}.${k}`);
  assert.deepEqual(marked.sort(), ['BrokerProfileKeys.pwd', 'BrokerProfileKeys.user', 'WifiProfileStep.pwd']);
  // the validator refuses a document that marks one less, or one more, or names other steps, keys or members
  const yaml = (edit) => (read, write, dir) => { const path = join(dir, 'openapi.yaml'); writeFileSync(path, edit(readFileSync(path, 'utf8'))); };
  refuses(yaml((t) => t.replace("pwd: { type: string, x-secret: true, description: 'A broker credential.", "pwd: { type: string, description: 'A broker credential.")), /secret pwd of a broker_profile step is not marked x-secret/, 'a broker password not marked');
  refuses(yaml((t) => t.replace("user: { type: string, x-secret: true,", "user: { type: string,")), /secret user of a broker_profile step is not marked x-secret/, 'a broker user not marked');
  refuses(yaml((t) => t.replace("pwd: { type: string, maxLength: 128, x-secret: true,", "pwd: { type: string, maxLength: 128,")), /secret pwd of a wifi_profile step is not marked x-secret/, 'a Wi-Fi secret not marked');
  refuses(yaml((t) => t.replace("host: { type: string }", "host: { type: string, x-secret: true }")), /BrokerProfileKeys\.host is marked secret, or not/, 'a host marked secret');
  refuses(yaml((t) => t.replace("        - { $ref: '#/components/schemas/WifiProfileStep' }\n", "")), /kinds of an enrolment step differ/, 'a step kind missing');
  refuses(yaml((t) => t.replace("        keys: { $ref: '#/components/schemas/BrokerProfileKeys' }\n", "        keys: { $ref: '#/components/schemas/BrokerProfileKeys' }\n        text: { type: string }\n")), /members of a broker_profile step differ/, 'a member the reference does not have');
  refuses(yaml((t) => t.replace("      minProperties: 1\n      additionalProperties: false\n", "      minProperties: 1\n      additionalProperties: true\n")), /keys of a broker profile step differ from the firmware's, or it takes others/, 'a broker profile that takes other keys');
  refuses(yaml((t) => t.replace("        host: { type: string }\n", "        host: { type: string }\n        colour: { type: string }\n")), /keys of a broker profile step differ/, 'a key the firmware does not document');
  refuses(yaml((t) => t.replace("      oneOf:\n        - { required: [ca] }\n        - { required: [fingerprint] }\n", "      anyOf:\n        - { required: [ca] }\n        - { required: [fingerprint] }\n")), /exactly one of ca and fingerprint/, 'an anchor with both allowed');
  refuses(yaml((t) => t.replace("maxLength: 1920,", "maxLength: 4096,")), /CA bound differs/, 'a CA bound');
  refuses((read, write) => { const p = read('profile.json'); p.steps.secret_fields.broker_profile = ['pwd']; write('profile.json', p); }, /profile\.json steps differ from the reference/, 'a secret field of the profile');
  refuses((read, write) => { const p = read('profile.json'); p.steps.broker_profile_keys.colour = 'string'; write('profile.json', p); }, /profile\.json steps differ from the reference/, 'a key of the profile');
});

test('the provisioning a bind hands out is typed steps in order that name the profile the broker roles name: no other step, no step out of place, no role for a profile no step wrote', () => {
  const w = world();
  openKey(w, 'k1');
  const p = w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1')).body.provisioning;
  assert.deepEqual(p.before, [{ step: 1, kind: 'broker_profile', profile: 1, keys: { host: 'broker.example.invalid', port: 8883, tls: true } }, { step: 2, kind: 'ca_anchor', profile: 1, ca: syntheticCa('dep-sample-1') }]);
  assert.deepEqual(p.deployment.broker_roles, [{ profile: 1, role: 'primary' }]);
  assert.deepEqual(provisioningProblems(p), []);
  assert.deepEqual(w.invariants([]), []);
  const ctx = buildContext();
  for (const st of p.before) assert.equal(ctx.check.ProvisioningStep(st), true);
  assert.equal(ctx.check.BindResult({ ...w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1')).body }), true);
  const bad = (edit, re) => { const q = clone(p); edit(q); const m = provisioningProblems(q); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  bad((q) => { q.deployment.broker_roles = [{ profile: 2, role: 'primary' }]; }, /broker_roles names profile 2, which no step writes: the device refuses it \(bad_broker_roles\)/);
  bad((q) => { q.deployment.broker_roles = [{ profile: 1, role: 'primary' }, { profile: 0, role: 'local' }]; }, /names profile 0, which no step writes/);
  bad((q) => { q.deployment.broker_roles = [{ profile: 1, role: 'primary' }, { profile: 1, role: 'secondary' }]; }, /names profile 1 twice/);
  bad((q) => { q.before = []; }, /names profile 1, which no step writes/);
  bad((q) => { q.before[1].profile = 2; }, /anchors profile 2, which no step before it writes/);
  bad((q) => { q.before.reverse(); q.before[0].step = 1; q.before[1].step = 2; }, /anchors profile 1, which no step before it writes/);
  bad((q) => { q.before.push({ step: 3, kind: 'broker_profile', profile: 1, keys: { host: 'h' } }); }, /writes profile 1 again/);
  bad((q) => { q.before[1].step = 5; }, /step 2 is numbered 5/);
  bad((q) => { q.before.unshift({ ...GOOD_STEPS.wifi, step: 1 }); q.before.forEach((s, i) => { s.step = i + 1; }); }, /a wifi_profile, which the Backend does not issue/);
  bad((q) => { q.before[0].keys.colour = 'x'; }, /colour is not one the firmware documents/);
  bad((q) => { delete q.before[1].ca; }, /exactly one of ca and fingerprint/);
  // a fingerprint is an anchor too, and a second profile with its own anchor is in order
  const fp = clone(p);
  fp.before[1] = { step: 2, kind: 'ca_anchor', profile: 1, fingerprint: 'AB:CD' };
  fp.before.push({ step: 3, kind: 'broker_profile', profile: 2, keys: { host: 'h2', port: 1883, tls: false } }, { step: 4, kind: 'ca_anchor', profile: 2, ca: 'QUJD' });
  fp.deployment.broker_roles.push({ profile: 2, role: 'secondary' });
  assert.deepEqual(provisioningProblems(fp), []);
  // the reference's own invariant names a provisioning that would be refused, and the replay of a bind refuses it
  const orig = Backend.prototype.provisioningFor;
  const rig = (patch) => { Backend.prototype.provisioningFor = function provisioningFor(en) { return patch(orig.call(this, en)); }; };
  try {
    rig((q) => { const deployment = { ...q.deployment, broker_roles: [{ profile: 2, role: 'primary' }] }; return { ...q, deployment, deployment_text: JSON.stringify(deployment) }; });
    const x = world();
    openKey(x, 'k1');
    x.bindEnrolment('u-owner-a', 'enr-1', signedBind(x, 'enr-1'));
    assert.ok(x.invariants([]).some((m) => /the provisioning of enr-1: broker_roles names profile 2, which no step writes/.test(m)));
    assert.ok(replayCase(findCase(doc('enrol'), 'enr-28'), buildContext()).some((m) => /broker_roles names profile 2, which no step writes/.test(m)));
    rig((q) => ({ ...q, before: [{ ...GOOD_STEPS.wifi, step: 1 }, { ...q.before[0], step: 2 }, { ...q.before[1], step: 3 }] }));
    assert.ok(replayCase(findCase(doc('enrol'), 'enr-28'), buildContext()).some((m) => /a wifi_profile, which the Backend does not issue/.test(m)));
    rig((q) => ({ ...q, before: [{ ...q.before[0], keys: { ...q.before[0].keys, colour: 'x' } }, q.before[1]] }));
    assert.ok(replayCase(findCase(doc('enrol'), 'enr-28'), buildContext()).some((m) => /colour is not one the firmware documents/.test(m)));
  } finally { Backend.prototype.provisioningFor = orig; }
});

test('a device that lists no mqtt.profile.anchor is given no broker step and no broker_roles, one that lists it is given both, and the rest of the bind is the same', () => {
  const lora = { capabilities: ['health.read', 'reboot'] };
  const w = world();
  openKey(w, 'k1');
  const r = w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1', 'new-0070', {}, lora));
  assert.equal(r.status, 200);
  const p = r.body.provisioning;
  assert.deepEqual(p.before, []);
  assert.equal(Object.hasOwn(p.deployment, 'broker_roles'), false);
  assert.equal(p.deployment_text, JSON.stringify(p.deployment));
  assert.equal(r.body.state, 'bound');
  assert.deepEqual(provisioningProblems(p, lora.capabilities), []);
  assert.deepEqual(w.invariants([]), []);
  // the same device again gets the same bytes, and its confirmation completes
  assert.deepEqual(w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1', 'new-0070', {}, lora)).body, r.body);
  const ctx = buildContext();
  assert.equal(ctx.check.BindResult(r.body), true);
  // a device that lists it is told what a LoRa-only device is not, and the validator refuses each mismatch
  const m = clone(p);
  m.before = [{ step: 1, kind: 'broker_profile', profile: 1, keys: { host: 'h' } }];
  assert.ok(provisioningProblems(m, lora.capabilities).some((x) => /lists no mqtt\.profile\.anchor, so it is given no step/.test(x)));
  const n = clone(p);
  n.deployment.broker_roles = [];
  assert.ok(provisioningProblems(n, lora.capabilities).some((x) => /so its deployment has no broker_roles/.test(x)));
  assert.ok(provisioningProblems(p, ['mqtt.profile.anchor']).some((x) => /so its deployment has broker_roles/.test(x)));
  const w2 = world();
  openKey(w2, 'k1');
  const q = w2.bindEnrolment('u-owner-a', 'enr-1', signedBind(w2, 'enr-1', 'new-0071')).body.provisioning;
  assert.equal(q.before.length, 2);
  assert.deepEqual(q.deployment.broker_roles, [{ profile: 1, role: 'primary' }]);
});

test('the replay checks a read of an enrolment and a list of accounts: a nonce, an address and a stranger are refused, and the coverage needs each issued step', () => {
  const run = (method, impl, caseFile, id, re, stubs = []) => {
    const orig = Backend.prototype[method];
    Backend.prototype[method] = impl(orig);
    try {
      const ctx = buildContext();
      for (const name of stubs) ctx.check[name] = () => true;
      const m = replayCase(findCase(clone(doc(caseFile)), id), ctx);
      assert.ok(m.some((x) => re.test(x)), `${method} ${re}: ${JSON.stringify(m).slice(0, 600)}`);
    } finally { Backend.prototype[method] = orig; }
  };
  assert.deepEqual(replayCase(findCase(clone(doc('enrol')), 'enr-26'), buildContext()), []);
  assert.deepEqual(replayCase(findCase(clone(doc('fleets')), 'fac-01'), buildContext()), []);
  // a read that carries the nonce, in a member the schema would take, is refused by the read's own check
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body) r.body = { ...r.body, device_refusal: `${this.enrolments.get(id).nonce}` }; return r; }, 'enrol', 'enr-26', /a read of an enrolment carries a binding nonce/, ['EnrolmentState']);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body) r.body = { ...r.body, binding_nonce: null }; return r; }, 'enrol', 'enr-26', /has a binding_nonce member/, ['EnrolmentState']);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body) r.body = { ...r.body, binding_nonce: this.enrolments.get(id).nonce }; return r; }, 'enrol', 'enr-26', /has a binding_nonce member/);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body && 'binding_nonce' in r.body) r.body = { ...r.body, binding_nonce: 'not-a-nonce' }; return r; }, 'enrol', 'enr-35', /does not match EnrolmentState/);
  // the enrolee's read: the nonce missing, withheld while open, given after the bind, or another enrolment's
  assert.deepEqual(replayCase(findCase(clone(doc('enrol')), 'enr-35'), buildContext()), []);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body) { const { binding_nonce: _n, ...rest } = r.body; r.body = rest; } return r; }, 'enrol', 'enr-35', /has no binding_nonce member/, ['EnrolmentState']);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body && 'binding_nonce' in r.body) r.body = { ...r.body, binding_nonce: null }; return r; }, 'enrol', 'enr-35', /does not carry its nonce/, ['EnrolmentState']);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body && 'binding_nonce' in r.body) r.body = { ...r.body, binding_nonce: this.enrolments.get(id).nonce }; return r; }, 'enrol', 'enr-35', /carries a nonce after the enrolment stopped being open/, ['EnrolmentState']);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body?.binding_nonce) r.body = { ...r.body, binding_nonce: this.enrolments.get('enr-1').nonce === r.body.binding_nonce ? this.enrolments.get('enr-2')?.nonce ?? r.body.binding_nonce : this.enrolments.get('enr-1').nonce }; return r; }, 'enrol', 'enr-35', /does not carry its nonce/, ['EnrolmentState']);
  run('listFleetAccounts', (orig) => function listFleetAccounts(actor, fleetId) { const r = orig.call(this, actor, fleetId); if (r.body) r.body = { items: r.body.items.map((x) => ({ ...x, display_name: this.users[x.user_id].email ?? x.display_name })) }; return r; }, 'fleets', 'fac-01', /carries a key, a secret, a location, a message text or an address/);
  run('listFleetAccounts', (orig) => function listFleetAccounts(actor, fleetId) { const r = orig.call(this, actor, fleetId); if (r.body) r.body = { items: [...r.body.items, { user_id: 'u-user-3', display_name: 'x' }] }; return r; }, 'fleets', 'fac-01', /who is not of the fleet/);
  // the coverage needs a case that shows each step the Backend issues
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const c of f.cases) replayCase(c, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  for (const k of ISSUED_STEP_KINDS) { const g = fresh(); g.seen.stepKinds.delete(k); assert.ok(coverageGaps(g).some((x) => new RegExp(`issues a ${k} step$`).test(x)), k); }
  for (const r of ['dm-enrol-replay', 'dm-enrol-read', 'dm-enrol-steps', 'dm-fleet-accounts']) { const g = fresh(); g.cited.delete(r); assert.ok(coverageGaps(g).some((x) => new RegExp(`exercises the rule ${r}$`).test(x)), r); }
  for (const op of ['getEnrolment', 'listFleetAccounts']) { const g = fresh(); g.seen.ops.delete(op); assert.ok(coverageGaps(g).some((x) => x === `no case calls ${op}`), op); }
  const g = fresh();
  g.seen.statuses.delete('createEnrolment:200');
  assert.ok(coverageGaps(g).some((x) => /createEnrolment declares 200 and no case produces it/.test(x)));
});

// ---- draft.10: device assignment offers, the offering half (the receiving half is the Reader API's)
/** An offer of `dev` to `account` by `actor`, made by its preview and its apply at `w`; returns the apply's answer. */
const offerOf = (w, dev, account, actor = 'u-owner-a', ttl) => {
  const p = w.previewOperation(actor, dev, { operation: 'device.offer', account_id: account, ...(ttl === undefined ? {} : { expires_in_s: ttl }) });
  assert.equal(p.status, 200, JSON.stringify(p));
  return w.applyPreview(actor, p.body.preview_id, { idempotency_key: `k-${p.body.preview_id}`, confirm_token: p.body.confirm_token });
};

test('the numbers and names of an offer are the Reader API\'s and the profile\'s', () => {
  assert.deepEqual(OFFER_STATES, ['pending', 'accepted', 'declined', 'withdrawn', 'expired']);
  assert.deepEqual([OFFER_TTL_DEFAULT_S, OFFER_TTL_MIN_S, OFFER_TTL_MAX_S], [604800, 300, 604800]);
  assert.equal(OFFER_TTL_MAX_S, JOB_TTL_S, 'an offer waits no longer than a job may');
  for (const a of OFFER_ACTIONS) assert.ok(AUDIT_ACTIONS.includes(a), a);
  for (const o of OFFER_OPERATIONS) assert.equal(OPERATIONS[o].kind, 'change', o);
  assert.equal(OPERATIONS['offers.list'].kind, 'direct');
  for (const code of ['offer_expired', 'offer_answered', 'offer_withdrawn']) assert.equal(ERRORS[code], 409, code);
  assert.ok(!('offer_authority_lost' in ERRORS), 'an accept is not answered by this API');
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.deepEqual([profile.parameters.offer_ttl_default_s, profile.parameters.offer_ttl_min_s, profile.parameters.offer_ttl_max_s], [604800, 300, 604800]);
  assert.deepEqual(profile.offers.accept_refusals, ACCEPT_REFUSALS);
  // the receiving half (the Reader API) names the same states
  const states = parse(readFileSync('reader-api/v1/openapi.yaml', 'utf8')).components.schemas.AssignmentOfferState?.enum;
  assert.deepEqual(states, OFFER_STATES);
});

test('an offer: one pending per device, a newer one withdraws the older, an accept is the assignment\'s effect and each refusal of an answer changes nothing', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] } } });
  assert.equal(offerOf(w, 'dev-3', 'u-user-1').body.offer.id, 'aoff-1');
  assert.equal(offerOf(w, 'dev-3', 'u-user-2', 'u-owner-a2').body.offer.id, 'aoff-2');
  assert.deepEqual(w.listDeviceAssignmentOffers('u-owner-a', 'dev-3').body.items.map((o) => [o.id, o.state]), [['aoff-2', 'pending'], ['aoff-1', 'withdrawn']]);
  assert.deepEqual(w.answerOffer('aoff-1', 'u-user-1', 'accept'), { answered: false, refused: 'offer_withdrawn' });
  const before = JSON.stringify([w.devices, w.jobs, w.events, w.audit.length]);
  assert.deepEqual(w.answerOffer('aoff-2', 'u-user-1', 'accept'), { answered: false, refused: 'not_found' });
  assert.equal(JSON.stringify([w.devices, w.jobs, w.events, w.audit.length]), before, 'a refusal changes nothing');
  assert.deepEqual(w.answerOffer('aoff-2', 'u-user-2', 'accept'), { answered: true, state: 'accepted', job_id: 'job-1' });
  assert.equal(w.devices['dev-3'].assigned, 'u-user-2');
  assert.deepEqual([w.jobs[0].operation, w.jobs[0].caller, w.jobs[0].args, w.jobs[0].assignment_stamp], ['device.assign', 'u-owner-a2', { user_id: 'u-user-2' }, w.applied.get('dev-3')]);
  assert.equal(w.devices['dev-3'].identity_sync, 'pending');
  assert.deepEqual(w.devices['dev-3'].grant, { stamp: w.applied.get('dev-3'), user: 'u-user-2' });
  assert.deepEqual(w.invariants([]), []);
  assert.deepEqual(w.audit.map((x) => [x.action, x.offer_id, x.replaced_by_offer_id]), [['offer_made', 'aoff-1', undefined], ['offer_made', 'aoff-2', undefined], ['offer_withdrawn', 'aoff-1', 'aoff-2'], ['offer_accepted', 'aoff-2', undefined]]);
  for (const x of w.audit) assert.ok(!JSON.stringify(x).includes('@'), 'no address in the audit');
});

test('the invariants of the offers: two pending offers, a final state left, a lifetime out of bounds, times that disagree, an address, an offer id off its entries, an accept without the right', () => {
  const fresh = () => { const w = world(); offerOf(w, 'dev-3', 'u-user-1'); return w; };
  const broken = (edit, re) => { const w = fresh(); edit(w); const m = w.invariants([]); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  assert.deepEqual(fresh().invariants([]), []);
  broken((w) => { w.offers.set('aoff-9', { ...w.offers.get('aoff-1'), id: 'aoff-9', history: ['pending'] }); }, /two pending offers/);
  broken((w) => { const o = w.offers.get('aoff-1'); w.closeOffer(o, 'declined'); o.state = 'pending'; o.history.push('pending'); o.answered_at = null; }, /left a final state/);
  broken((w) => { const o = w.offers.get('aoff-1'); w.closeOffer(o, 'declined'); w.closeOffer(o, 'accepted'); }, /left a final state/);
  broken((w) => { w.offers.get('aoff-1').history.push('lost'); }, /state that is not one/);
  broken((w) => { const o = w.offers.get('aoff-1'); o.expires_at = o.created_at + OFFER_TTL_MAX_S + 1; }, /lives 604801 seconds/);
  broken((w) => { const o = w.offers.get('aoff-1'); o.expires_at = o.created_at + OFFER_TTL_MIN_S - 1; }, /lives 299 seconds/);
  broken((w) => { w.offers.get('aoff-1').answered_at = w.now; }, /times disagree/);
  broken((w) => { const o = w.offers.get('aoff-1'); w.closeOffer(o, 'declined'); o.answered_at = null; }, /times disagree/);
  broken((w) => { const o = w.offers.get('aoff-1'); w.closeOffer(o, 'withdrawn'); o.withdrawn_at = null; }, /times disagree/);
  broken((w) => { w.offers.get('aoff-1').note = w.users['u-user-1'].email; }, /carries an account's address/);
  broken((w) => { w.audit[0].note = w.users['u-owner-a'].email; }, /carries an account's address/);
  broken((w) => { delete w.audit[0].offer_id; }, /names an offer without being an offer's, or is one's that names none/);
  broken((w) => { w.writeAudit('u-owner-a', 'device_assigned', { device_id: 'dev-3', offer_id: 'aoff-1' }); }, /names an offer without being an offer's/);
  broken((w) => { w.writeAudit('u-owner-a', 'offer_made', { device_id: 'dev-3', offer_id: 'aoff-1', replaced_by_offer_id: 'aoff-2' }); }, /names an offer without being an offer's/);
  broken((w) => { w.closeOffer(w.offers.get('aoff-1'), 'accepted'); w.accepts.push({ offer: 'aoff-1', account: 'u-user-1', right: false }); }, /accepted after its offerer lost device\.assign/);
  broken((w) => { w.accepts.push({ offer: 'aoff-1', account: 'u-user-1', right: true }); }, /was accepted and is pending/);
});

test('the validator refuses an offer whose states, lifetime, profile, schema or golden entry differ from the reference, and a case that leaves an answer unchecked', () => {
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replace('enum: [pending, accepted, declined, withdrawn, expired]', 'enum: [pending, accepted, declined, withdrawn]')), /states of an offer differ/, 'a state dropped');
  refuses(yaml((t) => t.replace("expires_in_s: { type: integer, minimum: 300, maximum: 604800, default: 604800,", "expires_in_s: { type: integer, minimum: 300, maximum: 2592000, default: 604800,")), /lifetime of an offer differs/, 'a longer lifetime');
  refuses(yaml((t) => t.replace("expires_in_s: { type: integer, minimum: 300, maximum: 604800, default: 604800,", "expires_in_s: { type: integer, minimum: 60, maximum: 604800, default: 604800,")), /lifetime of an offer differs/, 'a shorter least lifetime');
  refuses(yaml((t) => t.replace("expires_in_s: { type: integer, minimum: 300, maximum: 604800, default: 604800,", "expires_in_s: { type: number, minimum: 300, maximum: 604800, default: 604800,")), /lifetime of an offer differs/, 'a lifetime that is not a whole number');
  refuses(yaml((t) => t.replace("expires_in_s: { type: integer, minimum: 300, maximum: 604800, default: 604800,", "expires_in_s: { type: integer, minimum: 300, maximum: 604800, default: 86400,")), /lifetime of an offer differs/, 'another default');
  refuses(yaml((t) => t.replace("      description: 'An offer as the offering side reads it: ids and times, and for an offer by address that address as `offered_to`; never a name, and never whether an address has an account.'", "      description: 'An offer.'\n      additionalProperties: true").replace("      required: [id, device_id, offered_by, state, created_at, expires_at]\n      additionalProperties: false\n", "      required: [id, device_id, offered_by, state, created_at, expires_at]\n")), /an offer may carry more than its ids/, 'an open offer schema');
  const prof = (edit) => (read, write) => { const p = read('profile.json'); edit(p); write('profile.json', p); };
  refuses(prof((p) => { p.offers.states.pop(); }), /profile\.json offers differ/, 'a state of the profile');
  refuses(prof((p) => { p.offers.accept_refusals.reverse(); }), /profile\.json offers differ/, 'the order of the refusals');
  refuses(prof((p) => { p.parameters.offer_ttl_max_s = 2592000; }), /parameters differ/, 'the lifetime in the profile');
  refuses(prof((p) => { delete p.offers; }), /does not match profile\.schema\.json/, 'no offers');
  refuses((read, write) => { const f = read('fixtures/examples.json'); f.audit_entry_offer.offer_id = 'the offer'; write('fixtures/examples.json', f); }, /audit_entry_offer does not match both audit schemas/, 'a golden offer entry the schemas refuse');
  refuses((read, write) => { const f = read('fixtures/examples.json'); delete f.invalid.audit_offer_with_the_account_address.account_address; write('fixtures/examples.json', f); }, /must refuse audit_offer_with_the_account_address/, 'an offer entry the schema must refuse');
  // a case whose answer step expects what did not happen, or nothing, is refused
  const ctx = buildContext();
  const c = clone(findCase(doc('offers'), 'off-09'));
  assert.deepEqual(replayCase(c, ctx), []);
  const step = c.steps.find((x) => x.op === 'offer-answered');
  step.expect = { answered: true, state: 'accepted' };
  assert.ok(replayCase(c, buildContext()).some((m) => /expected \{"answered":true,"state":"accepted"\}/.test(m)));
  delete step.expect;
  assert.ok(replayCase(c, buildContext()).some((m) => /an answer to an offer that asserts nothing/.test(m)));
  // the coverage: every state of an offer, every refusal of an answer, and both answers are required
  for (const f of Object.values(ctx.files)) for (const k of f.cases) replayCase(k, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  const gap = (edit, re) => { const g = fresh(); edit(g); const m = coverageGaps(g); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  for (const s of OFFER_STATES) gap((g) => g.seen.offerStates.delete(s), new RegExp(`no case shows an offer ${s}`));
  for (const r of ACCEPT_REFUSALS) gap((g) => g.seen.acceptRefusals.delete(r), new RegExp(`no case shows an answer to an offer refused with ${r}$`));
  gap((g) => g.seen.answers.delete('accept:ok'), /no case shows an offer answered accept/);
  gap((g) => g.seen.answers.delete('decline:ok'), /no case shows an offer answered decline/);
});

// ---- the system withdrawal of a removed account's offers: an offer it can no longer accept does not wait in its list
test('removing an account from a fleet withdraws its pending offers of that fleet by the system, once and audited, and nothing else', () => {
  const w = world({ fleets: { 'fl-a': { owners: ['u-owner-a', 'u-owner-a2'] }, 'fl-b': { members: ['u-user-3', 'u-user-1'] } }, devices: { 'dev-5': { assigned: null } } });
  assert.equal(offerOf(w, 'dev-3', 'u-user-1').body.offer.id, 'aoff-1');
  assert.equal(offerOf(w, 'dev-7', 'u-user-2').body.offer.id, 'aoff-2');
  assert.equal(offerOf(w, 'dev-5', 'u-user-1', 'u-owner-b').body.offer.id, 'aoff-3');
  assert.equal(offerOf(w, 'dev-8', 'u-user-1', 'u-owner-a', 300).body.offer.id, 'aoff-4');
  w.now += 300;
  const before = { devices: JSON.stringify(w.devices), jobs: w.jobs.length, events: w.events.length };
  assert.deepEqual(w.memberRemoved('u-user-1', 'fl-a'), { withdrawn: ['aoff-1'], deferred: [] });
  assert.deepEqual([...w.offers.values()].map((o) => [o.id, w.offerState(o)]), [['aoff-1', 'withdrawn'], ['aoff-2', 'pending'], ['aoff-3', 'pending'], ['aoff-4', 'expired']]);
  assert.equal(w.offers.get('aoff-1').withdrawn_at, w.now);
  assert.equal(w.isMember('u-user-1', 'fl-a'), false);
  assert.equal(w.isMember('u-user-1', 'fl-b'), true);
  assert.deepEqual({ devices: JSON.stringify(w.devices), jobs: w.jobs.length, events: w.events.length }, before, 'no job, no put, no change of a device');
  assert.deepEqual(w.audit.at(-1), { id: w.audit.at(-1).id, at: w.now, actor_id: 'system', action: 'offer_withdrawn', device_id: 'dev-3', fleet_id: 'fl-a', offer_id: 'aoff-1', target_user_id: 'u-user-1', request_id: w.audit.at(-1).request_id });
  assert.equal(w.audit.filter((e) => e.actor_id === 'system').length, 1);
  assert.deepEqual(w.memberRemoved('u-user-1', 'fl-a'), { withdrawn: [], deferred: [] }, 'the trigger again does nothing');
  assert.deepEqual(w.memberRemoved('u-owner-a2', 'fl-a'), { withdrawn: [], deferred: [] });
  assert.equal(w.owns('u-owner-a2', 'fl-a'), false, 'a co-owner leaves the owners');
  assert.deepEqual(w.memberRemoved('u-nobody', 'fl-a'), { withdrawn: [], deferred: [] });
  assert.deepEqual(w.memberRemoved('u-user-2', 'fl-zz'), { withdrawn: [], deferred: [] });
  assert.equal(w.offerState(w.offers.get('aoff-2')), 'pending');
  assert.deepEqual(w.invariants([]), []);
  // with the audit down nothing is withdrawn and the offers are named
  const d = world();
  offerOf(d, 'dev-3', 'u-user-1');
  offerOf(d, 'dev-7', 'u-user-1');
  d.auditDown = true;
  const audit = d.audit.length;
  assert.deepEqual(d.memberRemoved('u-user-1', 'fl-a'), { withdrawn: [], deferred: ['aoff-1', 'aoff-2'] });
  assert.equal(d.audit.length, audit);
  assert.deepEqual([...d.offers.values()].map((o) => d.offerState(o)), ['pending', 'pending']);
  d.auditDown = false;
  assert.deepEqual(d.memberRemoved('u-user-1', 'fl-a'), { withdrawn: ['aoff-1', 'aoff-2'], deferred: [] });
  assert.deepEqual(d.invariants([]), []);
});

test('the invariants refuse a system withdrawal of an offer that names a preview, a newer offer or a job, and a system entry of another action', () => {
  const fresh = () => { const w = world(); offerOf(w, 'dev-3', 'u-user-1'); w.memberRemoved('u-user-1', 'fl-a'); return w; };
  assert.deepEqual(fresh().invariants([]), []);
  const broken = (edit, re) => { const w = fresh(); edit(w.audit.at(-1)); const m = w.invariants([]); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  broken((e) => { e.preview_id = 'prv-1'; }, /system's withdrawal of an offer and names a preview/);
  broken((e) => { e.replaced_by_offer_id = 'aoff-2'; }, /system's withdrawal of an offer and names a preview/);
  broken((e) => { e.job_id = 'job-1'; }, /system's withdrawal of an offer and names a preview/);
  broken((e) => { e.action = 'offer_declined'; }, /is the system's without being its unassignment, the request of its job or the withdrawal of an offer/);
});

test('the replay checks what a removal from a fleet did, and the coverage asks for every trigger of a system operation', () => {
  const ctx = buildContext();
  const good = clone(findCase(doc('offers'), 'off-19'));
  assert.deepEqual(replayCase(clone(good), ctx), []);
  const wrong = clone(good);
  wrong.steps.find((s) => s.op === 'member-removed').expect = { withdrawn: ['aoff-1', 'aoff-3'], deferred: [] };
  assert.ok(replayCase(wrong, buildContext()).some((m) => /a removal from a fleet expected/.test(m)));
  const none = clone(good);
  delete none.steps.find((s) => s.op === 'member-removed').expect;
  assert.ok(replayCase(none, buildContext()).some((m) => /a removal from a fleet that asserts nothing/.test(m)));
  for (const f of Object.values(ctx.files)) for (const k of f.cases) replayCase(k, ctx);
  assert.deepEqual([...ctx.seen.triggers].sort(), ['account_disabled', 'invitation_activated', 'invitation_refused:account_exists', 'invitation_refused:invitation_expired', 'invitation_refused:not_found', 'member_removed']);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  for (const t of ['account_disabled', 'member_removed']) {
    const g = fresh();
    g.seen.triggers.delete(t);
    assert.ok(coverageGaps(g).some((x) => x === `no case shows the system operation triggered by ${t}`), t);
  }
  // a case set without the step fails the validator
  refuses((read, write) => { const f = read('cases/offers.json'); for (const c of f.cases) c.steps = c.steps.filter((s) => s.op !== 'member-removed'); write('cases/offers.json', f); }, /no case shows the system operation triggered by member_removed/, 'no removal from a fleet');
});

// ---- draft.11: a release catalogue that cannot be read
test('an unreadable release catalogue refuses only the releases, an update preview and its apply, retryably, and changes nothing', () => {
  const w = world();
  const pending = w.previewOperation('u-owner-a', 'dev-1', { operation: 'firmware.update', release_id: 'rel-3' });
  assert.equal(pending.status, 200);
  w.catalogueDown = true;
  for (const r of [
    w.listReleases('u-owner-a', { device_id: 'dev-1' }),
    w.previewOperation('u-owner-a', 'dev-1', { operation: 'firmware.update', release_id: 'rel-3' }),
    w.previewOperation('u-owner-a', 'dev-1', { operation: 'firmware.update', release_id: 'rel-99' }),
    w.applyPreview('u-owner-a', pending.body.preview_id, { idempotency_key: 'k-1', confirm_token: pending.body.confirm_token }),
  ]) assert.deepEqual([r.status, r.error?.code, r.error?.retryable], [503, 'unavailable', true]);
  assert.equal(w.jobs.length, 0);
  assert.equal(w.audit.length, 0);
  assert.equal(w.previews.size, 1);
  // the checks before it come first, and nothing else reads the catalogue
  assert.equal(w.listReleases('u-user-1', { device_id: 'dev-1' }).status, 403);
  assert.equal(w.previewOperation('u-owner-a', 'dev-4', { operation: 'firmware.update', release_id: 'rel-6' }).status, 501);
  assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'firmware.update' }).error.code, 'invalid_value');
  assert.equal(w.getDevice('u-owner-a', 'dev-1').status, 200);
  assert.equal(w.previewOperation('u-owner-a', 'dev-6', { operation: 'device.reboot' }).status, 200);
  assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.unassign' }).status, 200);
  w.catalogueDown = false;
  assert.equal(w.listReleases('u-owner-a', { device_id: 'dev-1' }).status, 200);
  assert.equal(w.applyPreview('u-owner-a', pending.body.preview_id, { idempotency_key: 'k-1', confirm_token: pending.body.confirm_token }).status, 202);
});

// ---- draft.12: one device id, one enrolled key; the read-back is the firmware's result envelope; the unlock secret
import { DEVICE_ID_BINDING_FOREIGN, DEVICE_ID_BINDING_NONCE, UPLINK_RESULT } from './scripts/device-management/firmware-vectors.mjs';
/** A bind of the device `label` over the USB cable that presents the device id `uid`, signed by `label`'s node key: another key's claim on an id. */
const claimBind = (w, enr, label, uid) => {
  const nonce = nonceFor(w.instance, enr);
  const key = syntheticKey(label);
  return { fleet_id: 'fl-a', binding_nonce: nonce, connection: { transport: 'usb' }, device: { device_uid: uid, node_key: key.public_hex, device_id_sig_nonce: signDeviceId(key, uid, nonce), hardware: 'hw-a', role: 'companion', deployment_state: 'none', firmware_version: '0.3.18', capabilities: ['health.read', 'mqtt.profile.anchor'] } };
};
const NODE = syntheticKey('fw-device-node');
const INSTANCE_A = syntheticKey('fw-instance-a');

test('the reference builds the firmware\'s public vectors byte for byte: the foreign binding, the nonce binding and the signed result', () => {
  // the keys of the vectors are the firmware's published test keys
  assert.equal(NODE.public_hex, 'c78ad1f42ff649e780aaa83b3c9eb160e670f133c93109594335b9069f5b46fe');
  assert.equal(INSTANCE_A.public_hex, '0a4fd2193efbe65b1de067cfe0f653f1c7172d897dd9741de055779963397ea6');
  assert.equal(syntheticUid('fw-device-node'), DEVICE_ID_BINDING_FOREIGN.device_id);
  assert.notEqual(syntheticUid('fw-instance-a'), DEVICE_ID_BINDING_FOREIGN.device_id);
  // device_id_binding_foreign: another key's valid signature over the device's id, with no nonce; it verifies for that key and not for the device's
  assert.equal(deviceIdMessage(DEVICE_ID_BINDING_FOREIGN.device_id, INSTANCE_A.public_hex, '').toString('hex'), DEVICE_ID_BINDING_FOREIGN.signed_bytes_hex);
  assert.equal(verifyDeviceId(DEVICE_ID_BINDING_FOREIGN.device_id, INSTANCE_A.public_hex, '', DEVICE_ID_BINDING_FOREIGN.sig), true);
  assert.equal(verifyDeviceId(DEVICE_ID_BINDING_FOREIGN.device_id, NODE.public_hex, '', DEVICE_ID_BINDING_FOREIGN.sig), false);
  // device_id_binding_nonce: the device's own binding for the nonce r-7.nonce_A
  assert.equal(verifyDeviceId(DEVICE_ID_BINDING_NONCE.device_id, NODE.public_hex, DEVICE_ID_BINDING_NONCE.nonce, DEVICE_ID_BINDING_NONCE.sig), true);
  assert.equal(verifyDeviceId(DEVICE_ID_BINDING_NONCE.device_id, NODE.public_hex, 'r-7.nonce_B', DEVICE_ID_BINDING_NONCE.sig), false);
  assert.equal(signDeviceId(NODE, DEVICE_ID_BINDING_NONCE.device_id, DEVICE_ID_BINDING_NONCE.nonce), DEVICE_ID_BINDING_NONCE.sig);
  // uplink_result: the whole object but its usig member is what is signed, in the stream `result`
  const text = UPLINK_RESULT.wire.replace(/,"usig":"[^"]+"\}$/, '}');
  assert.equal(resultMessage(text).toString('hex'), UPLINK_RESULT.signed_bytes_hex);
  assert.deepEqual(openSignedResult(UPLINK_RESULT.wire, NODE.public_hex), { v: 1, id: 'r-1', status: 'ok', result: { complete: true }, op: 'config.apply', job_id: 1, usig_boot: 7, usig_seq: 13 });
  assert.equal(openSignedResult(UPLINK_RESULT.wire, INSTANCE_A.public_hex), null);
  // the reference signs an envelope the same way: the same object text gives the same signature
  const mine = signEnvelope(NODE, 'config.apply', { complete: true }, { boot: 7, seq: 13, after: { job_id: 1 } });
  assert.equal(mine, UPLINK_RESULT.wire);
});

test('an envelope is read as the firmware sends it: status ok and a result object, signed as a whole, and nothing outside the result counts', () => {
  const enroled = () => { const w = world(); w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' }); w.bindEnrolment('u-owner-a', 'enr-1', signedBind(w, 'enr-1')); return w; };
  const result = (w, o = {}) => ({ state: 'provisioned', device_id: syntheticUid('new-0001'), node_key: syntheticKey('new-0001').public_hex, deployment_id: w.id, provision_revision: 1, ...o });
  const k = syntheticKey('new-0001');
  const w = enroled();
  const env = (r, o) => ({ outcome: 'provisioned', read_back: signEnvelope(k, 'deployment.provision', r, o) });
  for (const [name, b] of [
    ['status failed', env(result(w), { status: 'failed', extra: { error: 'storage' } })], ['status busy', env(result(w), { status: 'busy' })], ['status refused', env(result(w), { status: 'refused' })],
    ['status invalid', env(result(w), { status: 'invalid' })], ['no status text', env(result(w), { status: '' })], ['no result', env(null, { withResult: false })],
    ['result null', env(null)], ['result an array', env([result(w)])], ['result a string', env('provisioned')],
    ['flat, as draft 11', { outcome: 'provisioned', read_back: signResult(k, 'deployment.provision', result(w)) }],
    ['members outside the result', { outcome: 'provisioned', read_back: signEnvelope(k, 'deployment.provision', {}, { extra: result(w) }) }],
    ['another version', { outcome: 'provisioned', read_back: signEnvelope(k, 'deployment.provision', result(w), { v: 2 }) }],
    ['an op that is not a provisioning', { outcome: 'provisioned', read_back: signEnvelope(k, 'config.apply', result(w)) }],
    ['a result whose own op names a provisioning', { outcome: 'provisioned', read_back: signEnvelope(k, 'config.apply', result(w, { op: 'deployment.provision' })) }],
  ]) assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', b).error?.code, 'proof_invalid', name);
  assert.equal(w.enrolments.get('enr-1').state, 'bound');
  assert.equal(w.confirmEnrolment('u-owner-a', 'enr-1', env(result(w))).status, 200);
  // the order of the signed members is not a rule of the Backend: an envelope the device signed with other members before `usig_boot` is read
  const w2 = enroled();
  assert.equal(w2.confirmEnrolment('u-owner-a', 'enr-1', env(result(w2), { id: 'r-9', after: { job_id: 3 } })).status, 200);
});

test('a device id is bound to one node key: a second key that presents it is already_enrolled, the first is marked contested in its own fleet\'s audit, and the claimant learns nothing', () => {
  const w = world();
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const claim = claimBind(w, 'enr-1', 'new-0001', syntheticUid('dev-5'));
  const before = w.audit.length;
  const r = w.bindEnrolment('u-owner-a', 'enr-1', claim);
  assert.deepEqual([r.status, r.error.code], [409, 'already_enrolled']);
  // the answer is the one of any known device: the same text and nothing of the other fleet
  const known = world();
  known.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const other = known.bindEnrolment('u-owner-a', 'enr-1', signedBind(known, 'enr-1', 'dev-5'));
  const unnumbered = (x) => ({ ...x, error: { ...x.error, request_id: undefined } });
  assert.deepEqual(unnumbered(r), unnumbered(other));
  assert.equal(w.enrolments.get('enr-1').state, 'open');
  const entry = w.audit.slice(before);
  assert.equal(entry.length, 1);
  assert.deepEqual(Object.keys(entry[0]).sort(), ['action', 'actor_id', 'at', 'contest_id', 'device_id', 'fleet_id', 'id', 'request_id']);
  assert.deepEqual([entry[0].action, entry[0].actor_id, entry[0].fleet_id, entry[0].device_id], ['device_id_contested', SYSTEM, 'fl-b', 'dev-5']);
  assert.equal(JSON.stringify(entry).includes(syntheticKey('new-0001').public_hex), false);
  assert.equal(w.readAudit('u-owner-a', { fleet_id: 'fl-a' }).body.entries.some((x) => x.action === 'device_id_contested'), false);
  assert.equal(w.readAudit('u-owner-b', { fleet_id: 'fl-b' }).body.entries.at(-1).action, 'device_id_contested');
  // the holder keeps everything: it is still enrolled, assigned and live
  assert.deepEqual([w.devices['dev-5'].fleet, w.devices['dev-5'].assigned, w.devices['dev-5'].lifecycle ?? 'active'], ['fl-b', 'u-owner-b', 'active']);
  // an id held by a removed device is held all the same
  const gone = world();
  Object.assign(gone.devices['dev-3'], { removed: true, fleet: null });
  gone.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const m = gone.audit.length;
  assert.equal(gone.bindEnrolment('u-owner-a', 'enr-1', claimBind(gone, 'enr-1', 'new-0001', syntheticUid('dev-3'))).error.code, 'already_enrolled');
  assert.equal(gone.audit.length, m);
  // the same key presenting its own id is not a contest
  const own = world();
  own.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const n = own.audit.length;
  own.bindEnrolment('u-owner-a', 'enr-1', signedBind(own, 'enr-1', 'dev-5'));
  assert.equal(own.audit.slice(n).some((x) => x.action === 'device_id_contested'), false);
  // two claims for an id on bound enrolments: the second is refused, and the contest names the first's enrolment and fleet
  const two = world();
  two.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  two.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal(two.bindEnrolment('u-owner-a', 'enr-1', signedBind(two, 'enr-1', 'new-0001')).status, 200);
  assert.equal(two.bindEnrolment('u-owner-a', 'enr-2', claimBind(two, 'enr-2', 'new-0002', syntheticUid('new-0001'))).error.code, 'already_enrolled');
  const c = two.audit.at(-1);
  assert.deepEqual([c.action, c.fleet_id, c.enrolment_id, c.device_id], ['device_id_contested', 'fl-a', 'enr-1', undefined]);
  // a cancelled or expired enrolment holds no id
  two.enrolments.get('enr-1').state = 'cancelled';
  assert.equal(two.bindEnrolment('u-owner-a', 'enr-2', claimBind(two, 'enr-2', 'new-0002', syntheticUid('new-0001'))).status, 200);
  // the audit being down changes neither the answer nor the state: the refusal changes nothing, and no entry is written
  const down = world();
  down.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  down.auditDown = true;
  const k = down.audit.length;
  assert.equal(down.bindEnrolment('u-owner-a', 'enr-1', claimBind(down, 'enr-1', 'new-0001', syntheticUid('dev-5'))).error.code, 'already_enrolled');
  assert.equal(down.audit.length, k);
});

test('the unlock secret is in the bind answer and its repeat and nowhere else, and only a Deployment that issues one carries it', () => {
  const issuing = world({ unlock_secret: true });
  issuing.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const secret = unlockSecretFor(issuing.id, 'enr-1');
  assert.match(secret, /^[0-9a-f]{64}$/);
  const bound = issuing.bindEnrolment('u-owner-a', 'enr-1', signedBind(issuing, 'enr-1'));
  assert.equal(bound.body.provisioning.deployment.unlock_secret, secret);
  assert.equal(JSON.parse(bound.body.provisioning.deployment_text).unlock_secret, secret);
  assert.deepEqual(provisioningProblems(bound.body.provisioning), []);
  assert.ok(Buffer.byteLength(bound.body.provisioning.deployment_text) <= PROVISION_MAX_BYTES);
  // the same bind again is the same bytes, secret included
  assert.deepEqual(issuing.bindEnrolment('u-owner-a', 'enr-1', signedBind(issuing, 'enr-1')).body, bound.body);
  const rest = [issuing.getEnrolment('u-owner-a', 'enr-1'), issuing.confirmEnrolment('u-owner-a', 'enr-1', readBack(issuing)), issuing.getEnrolment('u-owner-a', 'enr-1'), issuing.getDevice('u-owner-a', 'dev-101'),
    issuing.listFleetDevices('u-owner-a', 'fl-a', {}), issuing.listJobs('u-owner-a', {}), issuing.readAudit('u-owner-a', { fleet_id: 'fl-a' }), issuing.readAudit('u-owner-a', { device_id: 'dev-101' })];
  for (const r of rest) assert.equal(JSON.stringify(r).includes(secret), false);
  assert.equal(JSON.stringify([issuing.audit, issuing.events, issuing.jobs]).includes(secret), false);
  assert.deepEqual(issuing.invariants([]), []);
  assert.ok(issuing.privateLiterals().includes(secret));
  // the secret is one per enrolment, and a Deployment that issues none leaves the member out
  assert.notEqual(unlockSecretFor(issuing.id, 'enr-2'), secret);
  const plain = world();
  plain.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal('unlock_secret' in plain.bindEnrolment('u-owner-a', 'enr-1', signedBind(plain, 'enr-1')).body.provisioning.deployment, false);
  // a secret found in the audit is a failure of the invariants
  issuing.audit.push({ id: 'aud-999', at: 1, actor_id: 'u-owner-a', action: 'enrolment_bound', request_id: 'req-999', fleet_id: secret });
  assert.ok(issuing.invariants([]).length > 0);
});

test('the replay refuses an unlock secret that leaves the bind answer: a read of the enrolment, its confirmation and an audit entry that carry it are each a failure', () => {
  const run = (method, impl, re) => {
    const orig = Backend.prototype[method];
    Backend.prototype[method] = impl(orig);
    try {
      const m = replayCase(findCase(clone(doc('enrol')), 'enr-33'), buildContext());
      assert.ok(m.some((x) => re.test(x)), `${method} ${re}: ${JSON.stringify(m).slice(0, 600)}`);
    } finally { Backend.prototype[method] = orig; }
  };
  assert.deepEqual(replayCase(findCase(clone(doc('enrol')), 'enr-33'), buildContext()), []);
  // a secret that is not 32 bytes of lowercase hex is not the Deployment the contract describes
  run('provisioningFor', (orig) => function provisioningFor(en) { const p = orig.call(this, en); p.deployment.unlock_secret = 'ABC'; p.deployment_text = JSON.stringify(p.deployment); return p; }, /does not match BindResult/);
  // lowercase hex of the wrong length (31 bytes) is refused as well: the secret is exactly 32 bytes
  run('provisioningFor', (orig) => function provisioningFor(en) { const p = orig.call(this, en); p.deployment.unlock_secret = p.deployment.unlock_secret.slice(2); p.deployment_text = JSON.stringify(p.deployment); return p; }, /does not match BindResult/);
  run('getEnrolment', (orig) => function getEnrolment(actor, id) { const r = orig.call(this, actor, id); if (r.body) r.body = { ...r.body, device_refusal: unlockSecretFor(this.id, id) }; return r; }, /getEnrolment carries a key, a secret/);
  run('confirmEnrolment', (orig) => function confirmEnrolment(actor, id, b) { const r = orig.call(this, actor, id, b); if (r.body) r.body = { ...r.body, device_refusal: unlockSecretFor(this.id, id) }; return r; }, /confirmEnrolment carries a key, a secret/);
  run('writeAudit', (orig) => function writeAudit(actor, action, ids, at) { return orig.call(this, actor, action, action === 'enrolment_bound' ? { ...ids, preview_id: undefined, release_id: unlockSecretFor(this.id, ids.enrolment_id) } : ids, at); }, /is in the audit, an event or a preview/);
});

// ---- draft.12: a contested device id, and the Instance Admin who decides it
import { CONTEST_OPERATIONS, CONTEST_OUTCOMES, OWNER_ESCAPES, REASONS } from './device-management-reference.mjs';
const contestedWorld = (patch) => {
  const w = world(patch);
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  const r = w.bindEnrolment('u-owner-a', 'enr-1', claimBind(w, 'enr-1', 'new-0001', syntheticUid('dev-5')));
  assert.equal(r.error.code, 'already_enrolled');
  return w;
};

test('a contested device is refused what would send to it, listed unsupported with the reason, and read as before; revoked is told first', () => {
  const w = contestedWorld();
  const dev = w.devices['dev-5'];
  assert.equal(dev.contested, true);
  assert.equal(w.getDevice('u-owner-b', 'dev-5').body.contested, true);
  assert.equal('contested' in w.getDevice('u-owner-a', 'dev-4').body, false);
  assert.equal(w.listFleetDevices('u-owner-b', 'fl-b').body.items[0].contested, true);
  // every operation that is not a read of the Backend's own records is refused, for each kind
  for (const [op, o] of Object.entries(OPERATIONS)) {
    const av = w.availability(op, dev);
    if (o.kind === 'enrol') continue;
    if (o.kind === 'direct' || OWNER_ESCAPES.includes(op)) assert.notEqual(av.reason, REASONS.contested, op);
    else assert.deepEqual([av.availability, av.reason], ['unsupported', REASONS.contested], op);
  }
  for (const op of OWNER_ESCAPES) assert.equal(w.previewOperation('u-owner-b', 'dev-5', { operation: op }).status, 200, op);
  assert.deepEqual(OWNER_ESCAPES, ['device.remove', 'device.revoke', 'device.report_lost']);
  for (const [op, body] of [['firmware.update', { release_id: 'rel-3' }], ['device.unassign', {}], ['device.offer', { account_id: 'u-user-3' }], ['device.move', { fleet_id: 'fl-d' }], ['device.reboot', {}], ['config.apply', { changes: [{ key: 'name', value: 'x' }] }]]) {
    assert.equal(w.previewOperation('u-owner-b', 'dev-5', { operation: op, ...body }).error?.code, 'device_contested', op);
  }
  assert.equal(w.startRead('u-owner-b', 'dev-5', { operation: 'health.read' }, { idempotency_key: 'k' }).error.code, 'device_contested');
  assert.equal(w.runConsole('u-owner-b', 'dev-5', { line: 'ver' }, { idempotency_key: 'k2' }).error.code, 'device_contested');
  assert.equal(w.subscribeLogTail('u-owner-b', 'dev-5').error.code, 'device_contested');
  assert.equal(w.getConfiguration('u-owner-b', 'dev-5').status, 200);
  assert.equal(w.listDeviceAssignmentOffers('u-owner-b', 'dev-5').status, 200);
  assert.equal(w.readAudit('u-owner-b', { device_id: 'dev-5' }).status, 200);
  // the assignee of a contested device cannot accept an offer made before: the offerer holds no authority over it
  assert.equal(w.holdsAssign('u-owner-b', 'dev-5'), false);
  // a revoked device is told it is revoked first
  dev.lifecycle = 'revoked';
  assert.equal(w.previewOperation('u-owner-b', 'dev-5', { operation: 'firmware.update', release_id: 'rel-3' }).error.code, 'device_revoked');
  assert.equal(w.availability('firmware.update', dev).reason, REASONS.revoked);
  assert.equal(w.denyCode(dev), 'device_revoked');
  assert.equal(w.denyCode({ contested: true, lifecycle: 'active' }), 'device_contested');
});

test('a contest opens once per holder, for a device or a bound enrolment of a fleet, and never when nobody can be told or the audit is down', () => {
  const w = contestedWorld();
  assert.equal(w.contests.size, 1);
  assert.deepEqual(w.listContests('u-admin').body.items, [{ contest_id: 'ctst-1', fleet_id: 'fl-b', device_id: 'dev-5', enrolment_id: null, opened_at: w.now }]);
  const n = w.audit.length;
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', claimBind(w, 'enr-1', 'new-0002', syntheticUid('dev-5'))).error.code, 'already_enrolled');
  assert.deepEqual([w.contests.size, w.audit.length], [1, n]);
  // a removed device is in no fleet: refused, nothing opened
  const gone = world();
  Object.assign(gone.devices['dev-3'], { removed: true, fleet: null });
  gone.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  assert.equal(gone.bindEnrolment('u-owner-a', 'enr-1', claimBind(gone, 'enr-1', 'new-0001', syntheticUid('dev-3'))).error.code, 'already_enrolled');
  assert.equal(gone.contests.size, 0);
  // the audit being down: the same refusal, nothing opened, nothing marked
  const down = world();
  down.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  down.auditDown = true;
  assert.equal(down.bindEnrolment('u-owner-a', 'enr-1', claimBind(down, 'enr-1', 'new-0001', syntheticUid('dev-5'))).error.code, 'already_enrolled');
  assert.deepEqual([down.contests.size, down.devices['dev-5'].contested], [0, undefined]);
  // a bound enrolment holds its id too, and its contest names the enrolment
  const two = world();
  two.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  two.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  two.bindEnrolment('u-owner-a', 'enr-1', signedBind(two, 'enr-1'));
  two.bindEnrolment('u-owner-a', 'enr-2', claimBind(two, 'enr-2', 'new-0002', syntheticUid('new-0001')));
  assert.deepEqual(two.listContests('u-admin').body.items, [{ contest_id: 'ctst-1', fleet_id: 'fl-a', device_id: null, enrolment_id: 'enr-1', opened_at: two.now }]);
  assert.equal(two.confirmEnrolment('u-owner-a', 'enr-1', readBack(two)).error.code, 'device_contested');
  assert.equal(two.enrolments.get('enr-1').state, 'bound');
  // an enrolment's confirmation is checked after its state and before what the device sent
  assert.equal(two.confirmEnrolment('u-owner-a', 'enr-1', { outcome: 'weird' }).error.code, 'device_contested');
});

test('an Instance Admin keeps or retires a contest, once, under a key, and nobody else may', () => {
  assert.deepEqual(CONTEST_OUTCOMES, ['keep', 'retire']);
  assert.deepEqual(Object.values(CONTEST_OPERATIONS).map((o) => o.allow), [['instance_admin'], ['instance_admin']]);
  const w = contestedWorld();
  for (const u of ['u-owner-b', 'u-owner-a', 'u-user-1', 'u-outsider']) {
    assert.equal(w.listContests(u).error.code, 'forbidden', u);
    assert.equal(w.resolveContest(u, 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k' }).error.code, 'forbidden', u);
    assert.equal(w.resolveContest(u, 'ctst-9', { outcome: 'bad' }, { idempotency_key: 'k' }).error.code, 'forbidden', u);
  }
  assert.equal(w.listContests('u-gone').error.code, 'unauthenticated');
  assert.equal(w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }).error.code, 'bad_request');
  assert.equal(w.resolveContest('u-admin', 'ctst-1', { outcome: 'drop' }, { idempotency_key: 'k' }).error.code, 'invalid_value');
  assert.equal(w.resolveContest('u-admin', 'ctst-1', undefined, { idempotency_key: 'k' }).error.code, 'invalid_value');
  assert.equal(w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: '' }).error.code, 'bad_request');
  assert.equal(w.devices['dev-5'].contested, true);
  // retire: the removal's effects
  const r = contestedWorld();
  r.devices['dev-5'].assigned = 'u-owner-b';
  const k = r.audit.length;
  const done = r.resolveContest('u-admin', 'ctst-1', { outcome: 'retire' }, { idempotency_key: 'k1' });
  assert.deepEqual([done.status, done.body.outcome, done.body.device_id], [200, 'retire', 'dev-5']);
  const dev = r.devices['dev-5'];
  assert.deepEqual([dev.removed, dev.fleet, dev.assigned, dev.lifecycle, dev.contested], [true, null, null, 'revoked', false]);
  assert.deepEqual(r.audit.slice(k).map((x) => [x.action, x.actor_id, x.fleet_id, x.device_id, x.contest_id, x.target_user_id]), [['device_removed', 'u-admin', 'fl-b', 'dev-5', undefined, 'u-owner-b'], ['device_contest_retired', 'u-admin', 'fl-b', 'dev-5', 'ctst-1', undefined]]);
  assert.equal(r.getDevice('u-owner-b', 'dev-5').error.code, 'not_found');
  assert.equal(r.listContests('u-admin').body.items.length, 0);
  // a pending offer is withdrawn and a live log ends, as a removal does
  const o = contestedWorld();
  const offer = o.makeOffer('u-owner-b', 'dev-5', { account_id: 'u-user-3', expires_in_s: 3600 });
  o.resolveContest('u-admin', 'ctst-1', { outcome: 'retire' }, { idempotency_key: 'k1' });
  assert.equal(o.offerState(o.offers.get(offer.id)), 'withdrawn');
  // keep: the holder works again; replay; conflict; resolved is gone
  const first = w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k1' });
  assert.equal(first.status, 200);
  assert.deepEqual([w.devices['dev-5'].contested, w.devices['dev-5'].removed], [false, undefined]);
  const n = w.audit.length;
  assert.deepEqual(w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k1' }), first);
  assert.equal(w.audit.length, n);
  assert.equal(w.resolveContest('u-admin', 'ctst-1', { outcome: 'retire' }, { idempotency_key: 'k1' }).error.code, 'idempotency_conflict');
  assert.equal(w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k2' }).error.code, 'not_found');
  assert.equal(w.previewOperation('u-owner-b', 'dev-5', { operation: 'firmware.update', release_id: 'rel-3' }).status, 200);
  // the audit is checked after the contest, and a failed resolution changes nothing
  const a = contestedWorld();
  a.auditDown = true;
  assert.equal(a.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k' }).error.code, 'unavailable');
  assert.equal(a.resolveContest('u-admin', 'ctst-9', { outcome: 'keep' }, { idempotency_key: 'k' }).error.code, 'not_found');
  assert.deepEqual([a.devices['dev-5'].contested, a.contests.get('ctst-1').state], [true, 'open']);
  // a bound enrolment: retired it fails, its job refused for authority; kept it is confirmed
  const b = world();
  b.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  b.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  b.bindEnrolment('u-owner-a', 'enr-1', signedBind(b, 'enr-1'));
  b.bindEnrolment('u-owner-a', 'enr-2', claimBind(b, 'enr-2', 'new-0002', syntheticUid('new-0001')));
  b.resolveContest('u-admin', 'ctst-1', { outcome: 'retire' }, { idempotency_key: 'k' });
  assert.deepEqual([b.enrolments.get('enr-1').state, b.jobs[0].state, b.jobs[0].outcome.reason, b.enrolments.get('enr-1').contested], ['failed', 'refused', 'authority', false]);
  assert.equal(b.bindEnrolment('u-owner-a', 'enr-2', claimBind(b, 'enr-2', 'new-0002', syntheticUid('new-0001'))).status, 200);
});

test('the Fleet Owner of a contested device may remove or revoke it, which ends the contest, audited with its id; the claimant stays refused', () => {
  for (const op of ['device.remove', 'device.revoke']) {
    const w = contestedWorld();
    const k = w.audit.length;
    const pv = w.previewOperation('u-owner-b', 'dev-5', { operation: op });
    assert.equal(pv.status, 200);
    const done = w.applyPreview('u-owner-b', pv.body.preview_id, { idempotency_key: 'k1', confirm_token: pv.body.confirm_token });
    assert.equal(done.status, 202, op);
    const dev = w.devices['dev-5'];
    assert.equal(dev.contested, false);
    assert.equal(w.contests.get('ctst-1').state, 'resolved_by_owner');
    assert.deepEqual(w.listContests('u-admin').body.items, []);
    assert.equal(w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k2' }).error.code, 'not_found');
    const entry = w.audit.slice(k).find((x) => x.action === (op === 'device.remove' ? 'device_removed' : 'credentials_revoked'));
    assert.equal(entry.contest_id, 'ctst-1');
    assert.equal(w.audit.slice(k).filter((x) => x.contest_id !== undefined).length, 1);
    // the claimant opens nothing again, and another key is not refused by the memory
    const n = w.audit.length;
    assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', claimBind(w, 'enr-1', 'new-0001', syntheticUid('dev-5'))).error.code, 'already_enrolled');
    assert.deepEqual([w.contests.size, w.audit.length], [1, n], op);
  }
  // a report of loss is allowed and leaves the contest open, and a contested device that is not removed or revoked has none of this
  const l = contestedWorld();
  const pv = l.previewOperation('u-owner-b', 'dev-5', { operation: 'device.report_lost' });
  assert.equal(l.applyPreview('u-owner-b', pv.body.preview_id, { idempotency_key: 'k1', confirm_token: pv.body.confirm_token }).status, 202);
  assert.equal(l.contests.get('ctst-1').state, 'open');
  assert.equal(l.devices['dev-5'].contested, true);
  assert.equal(l.listContests('u-admin').body.items.length, 1);
  // a device that is not contested writes no contest id when it is removed
  const q = world();
  const pq = q.previewOperation('u-owner-b', 'dev-5', { operation: 'device.remove' });
  q.applyPreview('u-owner-b', pq.body.preview_id, { idempotency_key: 'k1', confirm_token: pq.body.confirm_token });
  assert.equal(q.audit.some((x) => x.contest_id !== undefined), false);
});

test('a kept contest remembers the refused key for that device id, privately: the same key opens nothing again and another key opens a new contest', () => {
  const w = contestedWorld();
  w.createEnrolment('u-owner-a', 'fl-a', { role: 'companion' });
  // a second key refused while the contest is open is remembered too
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', claimBind(w, 'enr-1', 'new-0002', syntheticUid('dev-5'))).error.code, 'already_enrolled');
  w.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k' });
  const n = w.audit.length;
  for (const label of ['new-0001', 'new-0002']) {
    assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', claimBind(w, 'enr-1', label, syntheticUid('dev-5'))).error.code, 'already_enrolled');
  }
  assert.deepEqual([w.contests.size, w.audit.length, w.devices['dev-5'].contested], [1, n, false]);
  assert.equal(w.bindEnrolment('u-owner-a', 'enr-1', claimBind(w, 'enr-1', 'new-0003', syntheticUid('dev-5'))).error.code, 'already_enrolled');
  assert.deepEqual([w.contests.size, w.devices['dev-5'].contested, w.listContests('u-admin').body.items.map((c) => c.contest_id)], [2, true, ['ctst-2']]);
  // the memory is for that device id: the same key against another id opens its own contest
  const m = contestedWorld();
  m.resolveContest('u-admin', 'ctst-1', { outcome: 'keep' }, { idempotency_key: 'k' });
  assert.equal(m.bindEnrolment('u-owner-a', 'enr-1', claimBind(m, 'enr-1', 'new-0001', syntheticUid('dev-1'))).error.code, 'already_enrolled');
  assert.equal(m.devices['dev-1'].contested, true);
  // nothing of the claimant is visible: no view, list item, answer or audit entry carries a key
  const key = [...m.refusedClaims][0].split('|')[1];
  for (const doc of [m.listContests('u-admin').body, m.getDevice('u-owner-b', 'dev-5').body, m.audit, m.resolveContest('u-admin', 'ctst-2', { outcome: 'keep' }, { idempotency_key: 'k5' }).body]) assert.equal(JSON.stringify(doc).includes(key), false);
});

// ---- draft.13: an offer to an address, the invitation it carries, and no account oracle
import { INVITATION_TTL_S, normalizeAddress } from './device-management-reference.mjs';
const ADDR_KNOWN = 'planted-address-outsider@example.invalid';
const ADDR_NEW = 'someone.new@example.invalid';
const offerByAddress = (w, dev, address, extra = {}, actor = 'u-owner-a') => {
  const pv = w.previewOperation(actor, dev, { operation: 'device.offer', address, ...extra });
  if (pv.error) return { pv };
  const ap = w.applyPreview(actor, pv.body.preview_id, { idempotency_key: `k-${dev}-${address}`, confirm_token: pv.body.confirm_token });
  return { pv, ap };
};
const mask = (v) => (Array.isArray(v) ? v.map(mask) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /(^|_)id$|^confirm_token$|^offered_to$|^offer_address$/.test(k) ? '#' : mask(x)])) : v);

test('an address is normalised as the identity module does, and an offer names exactly one of an account and an address', () => {
  assert.equal(INVITATION_TTL_S, 604800);
  assert.deepEqual([' A@B.c ', 'a@b', 'x@y z', '', 'a@@b', 'plain', 5, null, `${'a'.repeat(251)}@b.c`].map(normalizeAddress), ['a@b.c', 'a@b', null, null, null, null, null, null, null]);
  assert.equal(normalizeAddress(`${'a'.repeat(250)}@b.c`)?.length, 254);
  const w = world();
  for (const [body, code] of [[{ address: ADDR_NEW, account_id: 'u-user-1' }, 'invalid_value'], [{}, 'invalid_value'], [{ address: 'nope' }, 'invalid_value'], [{ address: ADDR_NEW, expires_in_s: 299 }, 'invalid_value'], [{ address: ADDR_NEW, expires_in_s: 604801 }, 'invalid_value'], [{ address: ADDR_NEW, expires_in_s: 1.5 }, 'invalid_value']]) {
    assert.equal(w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.offer', ...body }).error.code, code, JSON.stringify(body));
  }
  const ok = w.previewOperation('u-owner-a', 'dev-3', { operation: 'device.offer', address: `  ${ADDR_NEW.toUpperCase()} ` });
  assert.equal(ok.body.change.offer_address, ADDR_NEW);
  assert.equal('offer_account_id' in ok.body.change, false);
  // a device with an assignee and a Repeater are refused as for any offer, whatever the address
  assert.equal(w.previewOperation('u-owner-a', 'dev-1', { operation: 'device.offer', address: ADDR_NEW }).error.code, 'device_assigned');
  assert.equal(w.previewOperation('u-owner-a', 'dev-6', { operation: 'device.offer', address: ADDR_NEW }).error.code, 'unsupported');
});

test('no answer, read or entry says whether an address has an account: both are the same but for ids and the address', () => {
  const w = world();
  const known = offerByAddress(w, 'dev-3', ADDR_KNOWN);
  const fresh = offerByAddress(w, 'dev-7', ADDR_NEW);
  assert.deepEqual(mask(known.pv.body), mask(fresh.pv.body));
  assert.deepEqual(mask(known.ap.body), mask(fresh.ap.body));
  assert.deepEqual(mask(w.listDeviceAssignmentOffers('u-owner-a', 'dev-3').body), mask(w.listDeviceAssignmentOffers('u-owner-a', 'dev-7').body));
  for (const o of [w.offers.get('aoff-1'), w.offers.get('aoff-2')]) {
    const view = w.offerView(o);
    assert.equal('account_id' in view, false);
    assert.equal(view.offered_to, o.address);
  }
  // the audit names the offer and never the address or an account, for both
  const entries = w.audit.filter((e) => e.action === 'offer_made');
  assert.equal(entries.length, 2);
  for (const e of entries) assert.deepEqual(Object.keys(e).sort(), ['action', 'actor_id', 'at', 'device_id', 'fleet_id', 'id', 'offer_id', 'preview_id', 'request_id']);
  assert.ok(!JSON.stringify(w.audit).includes('@'));
  // only the invitation of the address with no account is recorded, and nothing the owner reads says so
  assert.deepEqual(w.invitationLog.map((i) => [i.address, i.state]), [[ADDR_NEW, 'pending']]);
  assert.equal(JSON.stringify([known, fresh, w.audit]).includes('inv-1'), false);
  assert.deepEqual(w.offerProblems(), []);
  // a withdrawal or a replacement of an address offer writes no account either
  const again = offerByAddress(w, 'dev-3', ADDR_NEW);
  assert.equal(again.ap.status, 202);
  const w2 = w.audit.filter((e) => e.action === 'offer_withdrawn');
  assert.deepEqual(w2.map((e) => [e.offer_id, e.replaced_by_offer_id, e.target_user_id]), [['aoff-1', 'aoff-3', undefined]]);
  // the owners read it; nobody else does
  for (const u of ['u-user-1', 'u-user-2', 'u-admin', 'u-outsider']) assert.ok(w.listDeviceAssignmentOffers(u, 'dev-3').error, u);
  assert.equal(w.listDeviceAssignmentOffers('u-owner-b', 'dev-3').error.code, 'not_found');
});

test('an offer by address checks nothing about the account when it is made, and the account when it is accepted; membership starts at the accept', () => {
  const w = world();
  // the account that holds five devices and the disabled one are offered like any address
  const five = world(devsFive());
  assert.equal(offerByAddress(five, 'dev-3', 'planted-address-user-4@example.invalid').ap.status, 202);
  assert.equal(five.answerOffer('aoff-1', 'u-user-4', 'accept').refused, 'assignment_limit');
  assert.equal(offerByAddress(w, 'dev-3', 'planted-address-gone@example.invalid').ap.status, 202);
  assert.deepEqual([w.answerOffer('aoff-1', 'u-gone', 'accept'), w.offers.get('aoff-1').state], [{ answered: false, refused: 'not_found' }, 'pending']);
  const n = world();
  offerByAddress(n, 'dev-3', ADDR_KNOWN);
  assert.equal(n.isMember('u-outsider', 'fl-a'), false);
  assert.equal(n.answerOffer('aoff-1', 'u-user-1', 'accept').refused, 'not_found');
  assert.equal(n.answerOffer('aoff-1', 'u-outsider', 'accept').state, 'accepted');
  assert.deepEqual([n.isMember('u-outsider', 'fl-a'), n.devices['dev-3'].assigned, n.fleets['fl-a'].members.filter((u) => u === 'u-outsider').length], [true, 'u-outsider', 1]);
  // a member who accepts is not added twice, and the owner of the fleet is not made a member
  const m = world();
  offerByAddress(m, 'dev-3', 'planted-address-user-1@example.invalid');
  m.answerOffer('aoff-1', 'u-user-1', 'accept');
  assert.equal(m.fleets['fl-a'].members.filter((u) => u === 'u-user-1').length, 1);
  const o = world();
  o.devices['dev-3'].assigned = null;
  offerByAddress(o, 'dev-3', 'planted-address-owner-a2@example.invalid', {}, 'u-owner-a');
  o.fleets['fl-a'].owners.push('u-owner-a2');
  o.answerOffer('aoff-1', 'u-owner-a2', 'accept');
  assert.equal(o.fleets['fl-a'].members.includes('u-owner-a2'), false);
  // an offer by account still needs the account in the fleet, at the offer and at the accept; an assignment keeps user_not_in_fleet
  assert.equal(w.previewOperation('u-owner-a', 'dev-7', { operation: 'device.offer', account_id: 'u-outsider' }).error.code, 'user_not_in_fleet');
  assert.equal(w.previewOperation('u-owner-a', 'dev-7', { operation: 'device.assign', user_id: 'u-outsider' }).error.code, 'user_not_in_fleet');
});

function devsFive() {
  return { devices: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`dev-l${i + 1}`, { fleet: 'fl-a', role: 'companion', hardware: 'hw-a', assigned: 'u-user-4', fingerprint: `fp-l-000${i + 1}`, firmware: '0.3.20', capabilities: [], online: true, connection_peer: 'peer-a', hold: null, needs_recovery: false, identity_sync: 'none', update: null }])) };
}

test('an offer to an address with no account is made with an invitation, and ends with it; the person opens it once, before it has run out', () => {
  const w = world({ invitation_ttl_s: 3600 });
  const a = offerByAddress(w, 'dev-3', ADDR_NEW);
  const k = offerByAddress(w, 'dev-7', ADDR_KNOWN);
  assert.deepEqual([w.invitationLog.length, w.invitationLog[0].expires_at - w.invitationLog[0].issued_at], [1, 3600]);
  assert.deepEqual([a.pv.body.change.offer_expires_at, a.ap.body.offer.expires_at, k.ap.body.offer.expires_at], [w.now + 3600, w.now + 3600, w.now + 3600]);
  assert.equal(w.offers.get('aoff-1').invitation, 'inv-1');
  assert.equal(w.offers.get('aoff-2').invitation, null);
  // an offer by account keeps its own lifetime, and a shorter one asked for is kept
  assert.equal(w.previewOperation('u-owner-a', 'dev-8', { operation: 'device.offer', account_id: 'u-user-1' }).body.change.offer_expires_at, w.now + 604800);
  assert.equal(w.previewOperation('u-owner-a', 'dev-8', { operation: 'device.offer', address: ADDR_NEW, expires_in_s: 300 }).body.change.offer_expires_at, w.now + 300);
  // again for the same address replaces the pending invitation with a new one; the older offer keeps the older bound
  w.now += 100;
  offerByAddress(w, 'dev-8', ADDR_NEW);
  assert.deepEqual(w.invitationLog.map((i) => i.state), ['superseded', 'pending']);
  assert.deepEqual([w.offers.get('aoff-1').expires_at, w.offers.get('aoff-3').expires_at], [1003600, 1003700]);
  assert.deepEqual(w.offerProblems(), []);
  // opened in time: the account is made with the address and the offer is its own
  assert.deepEqual(w.activateInvitation(` ${ADDR_NEW.toUpperCase()}`, 'u-new'), { activated: true, account_id: 'u-new' });
  assert.deepEqual([w.users['u-new'].email, w.invitationLog[1].state, w.invitationLog[1].account_id], [ADDR_NEW, 'accepted', 'u-new']);
  assert.deepEqual(w.activateInvitation(ADDR_NEW, 'u-new-2'), { activated: false, refused: 'not_found' });
  assert.equal(w.answerOffer('aoff-1', 'u-new', 'accept').state, 'accepted');
  assert.equal(w.isMember('u-new', 'fl-a'), true);
  // refused: an account that exists, an address nobody was invited at, an invitation that ran out
  const x = world({ invitation_ttl_s: 3600 });
  offerByAddress(x, 'dev-3', ADDR_NEW);
  assert.deepEqual(x.activateInvitation(ADDR_NEW, 'u-user-1'), { activated: false, refused: 'account_exists' });
  assert.deepEqual(x.activateInvitation('nobody@example.invalid', 'u-x'), { activated: false, refused: 'not_found' });
  assert.deepEqual(x.activateInvitation('not an address', 'u-x'), { activated: false, refused: 'not_found' });
  x.now += 3600;
  assert.deepEqual(x.activateInvitation(ADDR_NEW, 'u-new'), { activated: false, refused: 'invitation_expired' });
  assert.equal(x.users['u-new'], undefined);
  assert.equal(x.invitationLog[0].state, 'expired');
  assert.equal(x.offerState(x.offers.get('aoff-1')), 'expired');
  // a known address, even a disabled account's, is never invited
  const y = world();
  offerByAddress(y, 'dev-3', 'planted-address-gone@example.invalid');
  assert.equal(y.invitationLog.length, 0);
});

test('an address is only where the owner typed it: the invariants refuse an audit entry or an offer view that says more', () => {
  const w = world();
  offerByAddress(w, 'dev-3', ADDR_KNOWN);
  assert.deepEqual(w.offerProblems(), []);
  assert.deepEqual(w.invariants([]), []);
  const a = world();
  offerByAddress(a, 'dev-3', ADDR_NEW);
  a.audit[0].address = ADDR_NEW;
  assert.ok(a.offerProblems().some((m) => /address/.test(m)));
  assert.ok(a.invariants([]).length > 0);
  const b = world();
  offerByAddress(b, 'dev-3', ADDR_KNOWN);
  b.offers.get('aoff-1').account_id = 'u-outsider';
  assert.ok(b.offerProblems().some((m) => /names an account and an address/.test(m)));
  const c = world();
  offerByAddress(c, 'dev-3', ADDR_NEW);
  c.offers.get('aoff-1').expires_at += 1;
  assert.ok(c.offerProblems().some((m) => /outlives the invitation/.test(m)));
  const v = world();
  offerByAddress(v, 'dev-3', ADDR_KNOWN);
  const view = v.offerView.bind(v);
  v.offerView = (o) => ({ ...view(o), account_id: 'u-outsider' });
  assert.ok(v.offerProblems().some((m) => /its view shows an account/.test(m)));
  // an answer that carried the account of an address is a leak
  const d = world();
  offerByAddress(d, 'dev-3', ADDR_KNOWN);
  assert.ok(!JSON.stringify(d.listDeviceAssignmentOffers('u-owner-a', 'dev-3').body).includes('u-outsider'));
  assert.deepEqual(d.answerProblems('previewOperation', d.listDeviceAssignmentOffers('u-owner-a', 'dev-3').body), []);
  assert.ok(d.answerProblems('x', { note: ADDR_KNOWN }).length > 0);
});

test('the replay compares two answers but for their ids and address, takes an invitation only as it happened, and asks every case set to show one', () => {
  const ctx = buildContext();
  const good = clone(findCase(doc('offers'), 'off-22'));
  assert.deepEqual(replayCase(good, buildContext()), []);
  const apart = clone(good);
  apart.steps[1].expect.same_shape_as = 5;
  assert.ok(replayCase(apart, buildContext()).some((m) => /is not the answer of step 5 but for its ids and its address/.test(m)));
  // an answer that differs in more than an id or an address is refused: one that shows an account
  const shows = clone(good);
  shows.steps[3].expect.same_shape_as = 1;
  assert.ok(replayCase(shows, buildContext()).some((m) => /but for its ids and its address/.test(m)));
  const inv = clone(findCase(doc('offers'), 'off-23'));
  assert.deepEqual(replayCase(inv, buildContext()), []);
  const step = inv.steps.find((x) => x.op === 'invitation-activated' && x.expect.activated === true);
  step.expect = { activated: false, refused: 'not_found' };
  assert.ok(replayCase(inv, buildContext()).some((m) => /expected \{"activated":false,"refused":"not_found"\}/.test(m)));
  delete step.expect;
  assert.ok(replayCase(inv, buildContext()).some((m) => /an invitation activated that asserts nothing/.test(m)));
  for (const f of Object.values(ctx.files)) for (const k of f.cases) replayCase(k, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  for (const t of ['invitation_activated', 'invitation_refused:invitation_expired']) {
    const g = { seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] };
    g.seen.triggers.delete(t);
    assert.ok(coverageGaps(g).some((x) => x === `no case shows ${t.replace(/_/g, ' ')}`), t);
  }
});

// ---- health checks, presence and the fleet health policy
const POLICY_PREVIEW = (w, actor, fleet, every_s) => w.previewFleetOperation(actor, fleet, { operation: 'fleet.health_policy', every_s });
const POLICY_APPLY = (w, actor, p, key) => w.applyPreview(actor, p.body.preview_id, { idempotency_key: key, confirm_token: p.body.confirm_token });

test('the numbers of the health policy: the floor and the default are 24 hours and the grace is an hour', () => {
  assert.equal(HEALTH_EVERY_MIN_S, 86400);
  assert.equal(HEALTH_EVERY_DEFAULT_S, 86400);
  assert.equal(HEALTH_GRACE_S, 3600);
  assert.deepEqual(PRESENCE_STATES, ['online', 'offline', 'on_bluetooth']);
  assert.deepEqual(FLEET_CHANGES, ['fleet.health_policy']);
  assert.deepEqual(OPERATIONS['fleet.health_policy'], { allow: ['fleet_owner'], kind: 'change' });
});

test('a health check: null until one is received, the interval of the fleet in force, overdue only past the interval and the grace, and the latest kept', () => {
  const w = world();
  const view = (id = 'dev-1') => w.getDevice('u-owner-a', id).body;
  assert.equal(view().health, null);
  assert.deepEqual(w.healthReceived('dev-1', { at: 999000 }), { recorded: true });
  assert.deepEqual(view().health, { at: 999000, every_s: 86400, overdue: false });
  // a check with no time is received now
  w.healthReceived('dev-2');
  assert.deepEqual(view('dev-2').health, { at: 1000000, every_s: 86400, overdue: false });
  // the edge: exactly the interval and the grace is not overdue, a second more is
  for (const [at, overdue] of [[910000, false], [909999, true], [1000000 - 86400, false], [1000000 - 86400 - 3600 - 1, true]]) { w.devices['dev-3'].health = undefined; w.healthReceived('dev-3', { at }); assert.equal(view('dev-3').health.overdue, overdue, String(at)); }
  // the interval is the fleet's now, so a longer one clears an overdue check and a shorter does not exist
  w.healthReceived('dev-4', { at: 900000 });
  assert.equal(view('dev-4').health.overdue, true);
  w.fleets['fl-a'].health_policy = { every_s: 172800 };
  assert.deepEqual(view('dev-4').health, { at: 900000, every_s: 172800, overdue: false });
  // an older check that arrives late does not replace a newer one
  w.healthReceived('dev-1', { at: 500000 });
  assert.equal(view().health.at, 999000);
  // nothing is recorded for a device that is not live, or does not exist
  assert.deepEqual(w.healthReceived('dev-nobody', { at: 1 }), { recorded: false });
  w.devices['dev-5'].lifecycle = 'revoked';
  assert.deepEqual(w.healthReceived('dev-5', { at: 1 }), { recorded: false });
  assert.equal(w.devices['dev-5'].health, undefined);
  // no location is ever in a health block
  assert.deepEqual(Object.keys(view().health).sort(), ['at', 'every_s', 'overdue']);
  // the inventory shows the same
  assert.deepEqual(w.listFleetDevices('u-owner-a', 'fl-a', { limit: 1 }).body.items[0].health, view().health);
});

test('presence: on_bluetooth only for the reason connectivity-mode with the mode ble, an unknown reason is passed through offline, an unclean drop has none, and online clears both', () => {
  const w = world();
  const say = (dev, o) => w.devicePresence(dev, o).presence;
  assert.deepEqual(say('dev-1', { state: 'offline', reason: 'connectivity-mode', mode: 'ble' }), { state: 'on_bluetooth', reason: 'connectivity-mode', mode: 'ble', since: 1000000 });
  assert.equal(w.getDevice('u-owner-a', 'dev-1').body.online, false);
  for (const [i, o] of [{ reason: 'connectivity-mode', mode: 'wifi' }, { reason: 'connectivity-mode' }, { reason: 'other', mode: 'ble' }, { mode: 'ble' }, { reason: 'Connectivity-Mode', mode: 'BLE' }].entries()) assert.equal(say(['dev-2', 'dev-3', 'dev-4', 'dev-6', 'dev-7'][i], { state: 'offline', ...o }).state, 'offline', JSON.stringify(o));
  assert.deepEqual(say('dev-2', { state: 'offline', reason: 'connectivity-mode', mode: 'wifi' }), { state: 'offline', reason: 'connectivity-mode', mode: 'wifi', since: 1000000 });
  // an unclean drop: no word at all
  assert.deepEqual(say('dev-8', { state: 'offline' }), { state: 'offline', reason: null, mode: null, since: 995000 });
  // an unknown reason, and a reason that is not kept
  assert.deepEqual(say('dev-3', { state: 'offline', reason: 'brand-new-reason', mode: 'x y' }), { state: 'offline', reason: 'brand-new-reason', mode: 'x y', since: 1000000 });
  for (const bad of ['', 'x'.repeat(65), 'a\tb', 'café', 7, null, {}]) assert.deepEqual([say('dev-4', { state: 'offline', reason: bad, mode: bad }).reason, w.devices['dev-4'].presence.mode], [null, null], String(bad));
  assert.equal(say('dev-4', { state: 'offline', reason: 'x'.repeat(64) }).reason, 'x'.repeat(64));
  // since moves with the state and not with the reason
  w.now += 60;
  assert.equal(say('dev-1', { state: 'offline', reason: 'power-loss' }).since, 1000060);
  assert.equal(say('dev-1', { state: 'offline', reason: 'again' }).since, 1000060);
  // online clears the reason and the mode, whatever it stated
  assert.deepEqual(say('dev-1', { state: 'online', reason: 'connectivity-mode', mode: 'ble' }), { state: 'online', reason: null, mode: null, since: 1000060 });
  assert.equal(w.getDevice('u-owner-a', 'dev-1').body.online, true);
  assert.equal(say('dev-1', { state: 'online' }).since, 1000060);
  // a hello also brings a device back, and clears what it said
  say('dev-2', { state: 'offline', reason: 'power-loss' });
  w.now += 30;
  w.deviceHello('dev-2', { firmware_version: '0.3.20' });
  assert.deepEqual(w.getDevice('u-owner-a', 'dev-2').body.presence, { state: 'online', reason: null, mode: null, since: 1000090 });
  // a device that the world made reachable or not, with no word of it, is shown as its flag says
  w.devices['dev-9'].online = false;
  assert.deepEqual(w.getDevice('u-both', 'dev-9').body.presence, { state: 'offline', reason: null, mode: null, since: 1000090 });
  // nothing is recorded for a device that is not live, or does not exist
  assert.deepEqual(w.devicePresence('dev-nobody', { state: 'offline' }), { recorded: false });
  w.devices['dev-5'].lifecycle = 'revoked';
  assert.deepEqual(w.devicePresence('dev-5', { state: 'offline' }), { recorded: false });
  assert.equal(w.getDevice('u-owner-b', 'dev-5').body.presence.state, 'online');
});

test('the fleet health policy: the floor, the owner alone, a preview that writes nothing, an apply that is checked in order and read back in every fleet', () => {
  const w = world(COOWNERS_A);
  const policyOf = (actor, fleet) => w.listFleets(actor).body.items.find((f) => f.fleet_id === fleet)?.health_policy;
  assert.deepEqual(policyOf('u-owner-a', 'fl-a'), { every_s: 86400 });
  // the floor: 86400 is the least, anything below it, a fraction, a string, a missing value or another operation is invalid_value
  for (const v of [86399, 0, -1, 3600, 86400.5, '86400', null, undefined, NaN, Infinity]) assert.equal(POLICY_PREVIEW(w, 'u-owner-a', 'fl-a', v).error?.code, 'invalid_value', String(v));
  assert.equal(w.previewFleetOperation('u-owner-a', 'fl-a', { operation: 'device.reboot', every_s: 172800 }).error.code, 'invalid_value');
  assert.equal(w.previewFleetOperation('u-owner-a', 'fl-a', undefined).error.code, 'invalid_value');
  assert.equal(w.previews.size, 0);
  assert.equal(POLICY_PREVIEW(w, 'u-owner-a', 'fl-a', 86400).status, 200);
  // who: a member and an Instance Admin are forbidden, a stranger and a fleet that does not exist are not_found, no session is unauthenticated
  assert.deepEqual([['u-user-1', 'fl-a'], ['u-admin', 'fl-a'], ['u-outsider', 'fl-a'], ['u-owner-b', 'fl-a'], ['u-owner-a', 'fl-nobody'], ['u-gone', 'fl-a'], [null, 'fl-a']].map(([a, f]) => POLICY_PREVIEW(w, a, f, 172800).error.code), ['forbidden', 'forbidden', 'not_found', 'not_found', 'not_found', 'unauthenticated', 'unauthenticated']);
  // the preview writes nothing and shows the two intervals; the apply is the change
  const p = POLICY_PREVIEW(w, 'u-owner-a', 'fl-a', 172800);
  assert.deepEqual(p.body.change, { every_s_before: 86400, every_s_after: 172800 });
  assert.equal(policyOf('u-owner-a', 'fl-a').every_s, 86400);
  assert.equal(w.applyPreview('u-owner-a', p.body.preview_id, { idempotency_key: 'k-1' }).error.code, 'confirmation_required');
  assert.equal(w.applyPreview('u-owner-a', p.body.preview_id, { idempotency_key: 'k-1', confirm_token: 'ct_00000000000000000000000000000000' }).error.code, 'confirmation_invalid');
  assert.equal(w.applyPreview('u-owner-a', p.body.preview_id, { confirm_token: p.body.confirm_token }).error.code, 'bad_request');
  assert.equal(w.applyPreview('u-owner-a2', p.body.preview_id, { idempotency_key: 'k-1', confirm_token: p.body.confirm_token }).error.code, 'preview_not_found');
  assert.equal(policyOf('u-owner-a', 'fl-a').every_s, 86400);
  assert.equal(w.audit.length, 0);
  const done = POLICY_APPLY(w, 'u-owner-a', p, 'k-1');
  assert.equal(done.status, 202);
  assert.deepEqual([done.body.fleet_id, done.body.job, done.body.health_policy], ['fl-a', null, { every_s: 172800 }]);
  assert.equal(w.jobs.length, 0);
  assert.deepEqual(w.audit.map((a) => [a.action, a.fleet_id, a.preview_id, a.actor_id]), [['health_policy_changed', 'fl-a', p.body.preview_id, 'u-owner-a']]);
  // read back in the fleet, for every owner of it, in the device views, and in no other fleet
  assert.deepEqual([policyOf('u-owner-a', 'fl-a'), policyOf('u-owner-a2', 'fl-a'), policyOf('u-owner-b', 'fl-b')], [{ every_s: 172800 }, { every_s: 172800 }, { every_s: 86400 }]);
  w.healthReceived('dev-1', { at: 900000 });
  assert.deepEqual(w.getDevice('u-owner-a', 'dev-1').body.health, { at: 900000, every_s: 172800, overdue: false });
  w.healthReceived('dev-5', { at: 900000 });
  assert.deepEqual(w.getDevice('u-owner-b', 'dev-5').body.health, { at: 900000, every_s: 86400, overdue: true });
  // a replay is the first answer, a new key on a used preview is consumed, another preview under the key is a conflict
  assert.deepEqual(POLICY_APPLY(w, 'u-owner-a', p, 'k-1'), { status: 200, body: done.body });
  assert.equal(POLICY_APPLY(w, 'u-owner-a', p, 'k-2').error.code, 'preview_consumed');
  const q = POLICY_PREVIEW(w, 'u-owner-a', 'fl-a', 259200);
  assert.equal(POLICY_APPLY(w, 'u-owner-a', q, 'k-1').error.code, 'idempotency_conflict');
  // stale once the interval moved under it, expired after 300 seconds, refused while the audit is down, and checked against the right as it is now
  const r1 = POLICY_PREVIEW(w, 'u-owner-a2', 'fl-a', 345600);
  assert.equal(POLICY_APPLY(w, 'u-owner-a', q, 'k-3').status, 202);
  assert.equal(POLICY_APPLY(w, 'u-owner-a2', r1, 'k-4').error.code, 'stale_preview');
  const r2 = POLICY_PREVIEW(w, 'u-owner-a', 'fl-a', 345600);
  w.auditDown = true;
  assert.equal(POLICY_APPLY(w, 'u-owner-a', r2, 'k-5').error.code, 'unavailable');
  w.auditDown = false;
  assert.equal(policyOf('u-owner-a', 'fl-a').every_s, 259200);
  w.now += 300;
  assert.equal(POLICY_APPLY(w, 'u-owner-a', r2, 'k-6').error.code, 'preview_expired');
  const r3 = POLICY_PREVIEW(w, 'u-owner-a', 'fl-a', 345600);
  w.fleets['fl-a'].owners = ['u-owner-a2']; w.fleets['fl-a'].members = ['u-owner-a'];
  assert.equal(POLICY_APPLY(w, 'u-owner-a', r3, 'k-7').error.code, 'forbidden');
  w.fleets['fl-a'].members = [];
  assert.equal(POLICY_APPLY(w, 'u-owner-a', r3, 'k-8').error.code, 'not_found');
  assert.equal(policyOf('u-owner-a2', 'fl-a').every_s, 259200);
  assert.equal(w.invariants([]).length, 0);
  // no device lists the change among what it can be asked
  for (const d of w.capabilities('u-owner-a').body.devices) assert.ok(!d.operations.some((x) => x.operation === 'fleet.health_policy'));
});

test('the validator refuses a document that differs from the reference on health checks, presence and the fleet policy', () => {
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replace("every_s: { type: integer, minimum: 86400, description: 'The interval in seconds, at least 86400", "every_s: { type: integer, minimum: 3600, description: 'The interval in seconds, at least 86400")), /floor of the health policy differs/, 'the floor');
  refuses(yaml((t) => t.replace('a grace of 3600 seconds', 'a grace of 600 seconds')), /grace of an overdue health check differs/, 'the grace');
  refuses(yaml((t) => t.replace('state: { type: string, enum: [online, offline, on_bluetooth] }', 'state: { type: string, enum: [online, offline] }')), /presence states or the Bluetooth rule differ/, 'the states');
  refuses(yaml((t) => t.replace('mode: { const: ble }', 'mode: { const: bt }')), /presence states or the Bluetooth rule differ/, 'the Bluetooth mode');
  refuses(yaml((t) => t.replace('required: [state, reason, mode, since]', 'required: [state, since]')), /presence or a health check may carry more/, 'a presence that need not carry a reason');
  refuses(yaml((t) => t.replace('identity_sync, update, health, presence, device_rev]', 'identity_sync, update, device_rev]')), /DeviceView does not require health and presence/, 'a device view without health');
  refuses(yaml((t) => t.replace('required: [fleet_id, name, device_count, owner_count, health_policy]', 'required: [fleet_id, name, device_count, owner_count]')), /the fleet's policy differs/, 'a fleet without its policy');
  refuses((read, write) => { const p = read('profile.json'); p.health.grace_s = 60; write('profile.json', p); }, /profile\.json health differs from the reference/, 'a profile with another grace');
});

test('the validator refuses what the cases of health, presence and the policy must show and assert', () => {
  // a word of a device, or a health check, that asserts nothing is refused
  const noExpect = clone(findCase(doc('health'), 'hlt-13'));
  assert.deepEqual(replayCase(noExpect, buildContext()), []);
  delete noExpect.steps[0].expect;
  assert.ok(replayCase(noExpect, buildContext()).some((m) => /a word of a device \(presence\) that asserts nothing/.test(m)));
  const noCheck = clone(findCase(doc('health'), 'hlt-02'));
  delete noCheck.steps[0].expect;
  assert.ok(replayCase(noCheck, buildContext()).some((m) => /a word of a device \(health\) that asserts nothing/.test(m)));
  // a world step that is neither is refused, and a request body of a fleet preview is checked against its schema
  const wrong = clone(findCase(doc('health'), 'hlt-07'));
  wrong.steps.find((x) => x.schema_invalid).schema_invalid = false;
  assert.ok(replayCase(wrong, buildContext()).some((m) => /request body does not match FleetPreviewRequest/.test(m)));
  const accepted = clone(findCase(doc('health'), 'hlt-07'));
  accepted.steps[0].schema_invalid = true;
  assert.ok(replayCase(accepted, buildContext()).some((m) => /marked schema_invalid, and the schema accepts it/.test(m)));
  // the cases must show every state of presence, an overdue check, a check never received, and a fleet with another policy than the default
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const k of f.cases) replayCase(k, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const gaps = (drop) => {
    const g = { seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] };
    drop(g.seen);
    return coverageGaps(g);
  };
  assert.deepEqual(gaps(() => {}), []);
  for (const s of PRESENCE_STATES) assert.ok(gaps((seen) => seen.presence.delete(s)).includes(`no case shows a device ${s}`), s);
  for (const s of ['null', 'fresh', 'overdue']) assert.ok(gaps((seen) => seen.health.delete(s)).includes(`no case shows a device with a ${s} health check`), s);
  assert.ok(gaps((seen) => { for (const n of [...seen.policies]) if (n !== 86400) seen.policies.delete(n); }).some((x) => /default health policy and one with another/.test(x)));
  assert.ok(gaps((seen) => seen.policies.delete(86400)).some((x) => /default health policy and one with another/.test(x)));
});

// ---- the debug tail, the debug ring and the Wi-Fi scan: the live log's rules for the firmware's `debug` stream, and two reads of the device's own records
const DBG_CAPS = ['stream.debug', 'diag.wifi.scan'];
/** An entry of a device's ring as the device keeps it, flat: the named members, its own fields beside them, and any other members the device sent. */
const dbgEntry = (seq, fields = {}, o = {}) => ({ seq, up_ms: seq * 10, ts: 1, sub: 'wifi', ev: 'drop', code: 201, ...fields, ...o });
/** `n` networks of a scan, the strongest first: -30 dBm less one per network. */
const scanNets = (n) => Array.from({ length: n }, (_, i) => ({ ssid: `synthetic-net-${i}`, bssid: `02:00:00:00:00:${i.toString(16).padStart(2, '0')}`, channel: 1 + (i % 13), rssi: -30 - i, auth: 'wpa2', profile: null }));

test('a debug tail, a read of the ring and a read of the scan are a Fleet Owner\'s, a tail is its creator\'s alone and a live log subscription is not one, and they are bounded per device and per caller apart from the live log', () => {
  const bare = world();
  assert.deepEqual([bare.subscribeDebugTail('u-owner-a', 'dev-6').status, bare.subscribeDebugTail('u-owner-a', 'dev-6').error.code], [501, 'unsupported']);
  assert.equal(bare.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).error.code, 'unsupported');
  assert.equal(bare.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 }).error.code, 'unsupported');
  const only = withCaps(['stream.debug'], ['dev-6']);
  assert.equal(only.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).status, 200);
  assert.equal(only.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 }).error.code, 'unsupported');
  const scanOnly = withCaps(['diag.wifi.scan'], ['dev-6']);
  assert.deepEqual([scanOnly.subscribeDebugTail('u-owner-a', 'dev-6').error.code, scanOnly.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).error.code, scanOnly.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 }).status], ['unsupported', 'unsupported', 200]);
  const w = withCaps(DBG_CAPS, ['dev-1', 'dev-2', 'dev-3', 'dev-6', 'dev-8'], COOWNERS_A);
  for (const [actor, code] of [['u-user-1', 'forbidden'], ['u-user-2', 'forbidden'], ['u-admin', 'forbidden'], ['u-owner-b', 'not_found'], ['u-outsider', 'not_found'], ['u-gone', 'unauthenticated'], [null, 'unauthenticated']]) {
    assert.equal(w.subscribeDebugTail(actor, 'dev-1').error.code, code, actor);
    assert.equal(w.readDebugRing(actor, 'dev-1', { boot: 'this', from: 0 }).error.code, code, actor);
    assert.equal(w.readWifiScan(actor, 'dev-1', { fresh: false, from: 0 }).error.code, code, actor);
  }
  assert.equal(w.subscribeDebugTail('u-owner-a', 'dev-8').error.code, 'not_reachable');
  w.devices['dev-3'].connection_peer = 'peer-b';
  assert.deepEqual([w.subscribeDebugTail('u-owner-a', 'dev-3').error.code, w.readDebugRing('u-owner-a', 'dev-3', { boot: 'this', from: 0 }).error.code, w.readWifiScan('u-owner-a', 'dev-3', { fresh: false, from: 0 }).error.code], ['not_reachable', 'not_reachable', 'not_reachable']);
  assert.equal(w.audit.length, 0);
  const a = w.subscribeDebugTail('u-owner-a', 'dev-1');
  assert.deepEqual(a.body, { subscription_id: 'tail-1', device_id: 'dev-1', fleet_id: 'fl-a', state: 'active', started_at: w.now, renewed_at: w.now, expires_at: w.now + DEBUG_LEASE_S, lease_s: DEBUG_LEASE_S, ended_reason: null, audit_id: 'aud-1' });
  for (const other of ['u-owner-a2', 'u-user-1', 'u-admin']) {
    assert.equal(w.renewDebugTail(other, 'tail-1').error.code, 'not_found', other);
    assert.equal(w.endDebugTail(other, 'tail-1').error.code, 'not_found', other);
    assert.equal(w.readDebugTail(other, 'tail-1').error.code, 'not_found', other);
  }
  assert.equal(w.subscribeDebugTail('u-owner-a', 'dev-1').status, 201);
  assert.equal(w.subscribeDebugTail('u-owner-a2', 'dev-1').error.code, 'subscription_limit');
  assert.equal(w.subscribeDebugTail('u-owner-a', 'dev-2').status, 201);
  assert.equal(w.subscribeDebugTail('u-owner-a', 'dev-6').status, 201);
  assert.equal([...w.dtails.values()].filter((t) => t.actor === 'u-owner-a' && t.state === 'active').length, DEBUG_MAX_PER_CALLER);
  assert.equal(w.subscribeDebugTail('u-owner-a', 'dev-6').error.code, 'subscription_limit');
  assert.equal(w.subscribeDebugTail('u-owner-a2', 'dev-6').status, 201);
  assert.equal(DEBUG_MAX_PER_DEVICE, 2);
  // a refused subscribe makes no tail and writes no entry
  assert.equal(w.dtails.size, 5);
  assert.equal(w.audit.filter((e) => e.action === 'debug_started').length, 5);
  // the live log and the debug tail are counted apart and are not each other's
  const lw = withCaps([...DBG_CAPS, 'stream.logs'], ['dev-1', 'dev-6'], COOWNERS_A);
  lw.subscribeDebugTail('u-owner-a', 'dev-1');
  lw.subscribeDebugTail('u-owner-a', 'dev-1');
  const lg = lw.subscribeLogTail('u-owner-a', 'dev-1');
  assert.equal(lg.status, 201);
  assert.equal(lw.subscribeLogTail('u-owner-a2', 'dev-1').status, 201);
  assert.equal(lw.subscribeLogTail('u-owner-a2', 'dev-1').error.code, 'subscription_limit');
  const id = lg.body.subscription_id;
  assert.deepEqual([lw.readDebugTail('u-owner-a', id).error.code, lw.renewDebugTail('u-owner-a', id).error.code, lw.endDebugTail('u-owner-a', id).error.code], ['not_found', 'not_found', 'not_found']);
  assert.equal(lw.readLogTail('u-owner-a', 'tail-1').error.code, 'not_found');
  assert.deepEqual(lw.invariants([]), []);
});

test('a debug tail\'s lease is 900 seconds from the last renewal and never more, it ends expired at the second it runs out, and the peer writes the entry', () => {
  const w = withCaps(DBG_CAPS);
  w.subscribeDebugTail('u-owner-a', 'dev-6');
  w.now += 100;
  assert.equal(w.renewDebugTail('u-owner-a', 'tail-1').body.expires_at, w.now + DEBUG_LEASE_S);
  assert.equal(w.renewDebugTail('u-owner-a', 'tail-1').body.expires_at, w.now + DEBUG_LEASE_S);
  w.now += DEBUG_LEASE_S - 1;
  assert.equal(w.deviceDebug('dev-6', dbgEntry(0)).passed, 1);
  w.now += 1;
  assert.equal(w.deviceDebug('dev-6', dbgEntry(1)).passed, 0);
  assert.equal(w.dtails.get('tail-1').ended_reason, 'expired');
  assert.equal(w.renewDebugTail('u-owner-a', 'tail-1').error.code, 'subscription_ended');
  assert.deepEqual(w.audit.map((e) => [e.action, e.actor_id]), [['debug_started', 'u-owner-a'], ['debug_renewed', 'u-owner-a'], ['debug_renewed', 'u-owner-a'], ['debug_expired', 'peer-a']]);
  assert.ok(w.audit.every((e) => e.subscription_id === 'tail-1'));
  assert.deepEqual(w.invariants([]), []);
});

test('with the audit down a debug subscribe, a renewal and both reads are refused and an end is not: the tail ends at once and its entry keeps the time of the end', () => {
  const x = withCaps(DBG_CAPS);
  x.subscribeDebugTail('u-owner-a', 'dev-6');
  x.auditDown = true;
  assert.equal(x.subscribeDebugTail('u-owner-a', 'dev-6').error.code, 'unavailable');
  assert.equal(x.renewDebugTail('u-owner-a', 'tail-1').error.code, 'unavailable');
  assert.equal(x.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).error.code, 'unavailable');
  assert.equal(x.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 }).error.code, 'unavailable');
  assert.equal(x.endDebugTail('u-owner-a', 'tail-1').body.state, 'ended');
  const endedAt = x.now;
  assert.equal(x.deviceDebug('dev-6', dbgEntry(0)).passed, 0);
  x.now += 30;
  assert.deepEqual(x.audit.map((e) => e.action), ['debug_started']);
  x.auditDown = false;
  x.sweepJobs();
  assert.deepEqual(x.audit.map((e) => e.action), ['debug_started', 'debug_ended']);
  assert.deepEqual([x.audit.at(-1).at, x.audit.at(-1).actor_id], [endedAt, 'u-owner-a']);
});

test('a debug tail keeps 200 entries and says how many it dropped, under the id of the last: a gap on a resume from before them and none after them', () => {
  const y = withCaps(DBG_CAPS);
  y.subscribeDebugTail('u-owner-a', 'dev-6');
  for (let i = 0; i < DEBUG_BUFFER + 3; i++) y.deviceDebug('dev-6', dbgEntry(i));
  const t = y.dtails.get('tail-1');
  const kept = t.events.filter((e) => e.kind === 'line');
  assert.deepEqual([kept.length, t.dropped, kept[0].id], [DEBUG_BUFFER, [1, 2, 3], 'ev-4']);
  assert.deepEqual(y.readDebugTail('u-owner-a', 'tail-1').body.events[0], { id: 'ev-3', kind: 'gap', at: y.now, dropped: 3 });
  assert.deepEqual(y.readDebugTail('u-owner-a', 'tail-1', { after: 'ev-1' }).body.events[0], { id: 'ev-3', kind: 'gap', at: y.now, dropped: 2 });
  assert.equal(y.readDebugTail('u-owner-a', 'tail-1', { after: 'ev-3' }).body.events[0].id, 'ev-4');
  assert.equal(y.readDebugTail('u-owner-a', 'tail-1', { after: 'ev-3' }).body.events.length, DEBUG_BUFFER);
  assert.deepEqual(y.invariants([]), []);
});

test('the device\'s own refusal of a debug subscribe, a ring read or a scan is device_refused with its reason (any other as refused), after the Backend\'s own checks and with no entry and no tail', () => {
  const w = withCaps(DBG_CAPS);
  for (const [given, shown] of [['enrolled-unsigned', 'enrolled-unsigned'], ['untrusted-transport', 'untrusted-transport'], ['bad_channel_nonce', 'bad_channel_nonce'], ['refused', 'refused'], ['Some Other Reason!', 'refused'], ['', 'refused']]) {
    w.devices['dev-6'].debug_refuses = given;
    for (const r of [w.subscribeDebugTail('u-owner-a', 'dev-6'), w.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }), w.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 })]) assert.deepEqual([r.status, r.error.code, r.error.message], [409, 'device_refused', shown], given);
  }
  assert.deepEqual([ERRORS.device_refused, w.audit.length, w.dtails.size], [409, 0, 0]);
  assert.deepEqual(DEBUG_REFUSALS, ['enrolled-unsigned', 'untrusted-transport', 'bad_channel_nonce', 'refused']);
  w.devices['dev-6'].debug_refuses = 'refused';
  w.devices['dev-1'].debug_refuses = 'refused';
  assert.equal(w.subscribeDebugTail('u-user-1', 'dev-1').error.code, 'forbidden');
  assert.equal(w.readDebugRing('u-owner-a', 'dev-6', { boot: 'x', from: 0 }).error.code, 'invalid_value');
  assert.equal(w.readWifiScan('u-owner-a', 'dev-6', { fresh: 1, from: 0 }).error.code, 'invalid_value');
  w.auditDown = true;
  assert.deepEqual([w.subscribeDebugTail('u-owner-a', 'dev-6').error.code, w.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).error.code, w.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 }).error.code], ['unavailable', 'unavailable', 'unavailable']);
  w.auditDown = false;
  w.devices['dev-6'].debug_refuses = null;
  assert.equal(w.subscribeDebugTail('u-owner-a', 'dev-6').body.subscription_id, 'tail-1');
});

test('only the firmware\'s named members and the entry\'s own plain fields of a ring entry pass, with no secret, key, message text, packet or position, and an entry that is none is withheld', () => {
  const w = withCaps(DBG_CAPS, ['dev-1', 'dev-6']);
  w.subscribeDebugTail('u-owner-a', 'dev-1');
  const sent = { ...dbgEntry(0, { profile: 0, name: 'beacon-timeout', 'Bad-Key': 1, nested: { a: 1 }, list: [1], frac: 1.5, ok: true, nothing: null, secret: 'PLANTED-SECRET-DEV1-K9Q', pin: 123456, kept: 1234567, spaced: 'a b', ssid: 'Synthetic Net 1', bssid: '02:00:00:00:00:01', ctl: 'a\u0001b', long: 'x'.repeat(65) }), fields: { nested_name: 'not-read' }, history: true, cut: 'yes', text: 'PLANTED-MESSAGE-TEXT-M7X', raw: 'PLANTED-PACKET-RAW-P6N', location: '1.2345678' };
  assert.deepEqual(w.deviceDebug('dev-1', sent), { passed: 1 });
  assert.deepEqual(w.readDebugTail('u-owner-a', 'tail-1').body.events[0], { id: 'ev-1', kind: 'line', at: w.now, seq: 0, up_ms: 0, ts: 1, sub: 'wifi', ev: 'drop', code: 201, fields: { profile: 0, name: 'beacon-timeout', ok: true, nothing: null, kept: 1234567, spaced: 'a b', ssid: 'Synthetic Net 1', bssid: '02:00:00:00:00:01' }, history: false, dropped: 0, cut: false });
  assert.deepEqual(w.deviceDebug('dev-1', { ...dbgEntry(1), ts: -5, code: 1.5, dropped: -1, cut: true }), { passed: 1 });
  assert.deepEqual(w.readDebugTail('u-owner-a', 'tail-1', { after: 'ev-1' }).body.events[0], { id: 'ev-2', kind: 'line', at: w.now, seq: 1, up_ms: 10, ts: null, sub: 'wifi', ev: 'drop', code: null, fields: {}, history: false, dropped: 0, cut: true });
  for (const bad of [null, 'PLANTED-MESSAGE-TEXT-M7X', [], { ...dbgEntry(2), seq: -1 }, { ...dbgEntry(2), up_ms: 1.5 }, { ...dbgEntry(2), sub: 'Wifi' }, { ...dbgEntry(2), ev: 'a b' }, { ...dbgEntry(2), sub: 7 }]) assert.deepEqual(w.deviceDebug('dev-1', bad), { passed: 0, withheld: 'not_a_debug_entry' }, JSON.stringify(bad));
  const text = JSON.stringify(w.readDebugTail('u-owner-a', 'tail-1').body);
  for (const s of PLANTED_ALL) assert.ok(!text.includes(s), s);
  assert.ok(!text.includes('1.2345678'));
  assert.deepEqual(w.invariants([]), []);
  // the ring read passes the same: a withheld entry is not a page's, a field with a secret is removed
  w.devices['dev-6'].debug_ring = { this: [dbgEntry(0, { name: 'beacon-timeout' }, { text: 'PLANTED-MESSAGE-TEXT-M7X', raw: 'PLANTED-PACKET-RAW-P6N' }), dbgEntry(1, { name: 'PLANTED-CHANNEL-KEY-C5V', ms: 5 }), dbgEntry(-1)], previous: [] };
  const page = w.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).body;
  assert.deepEqual(page.entries.map((e) => [e.seq, e.fields]), [[0, { name: 'beacon-timeout' }], [1, { ms: 5 }]]);
  assert.deepEqual(w.answerProblems('x', page), []);
  assert.deepEqual(Object.keys(page.entries[0]).sort(), ['code', 'cut', 'dropped', 'ev', 'fields', 'seq', 'sub', 'ts', 'up_ms']);
  assert.deepEqual(w.answerProblems('x', { entries: [{ fields: { name: 'PLANTED-PACKET-RAW-P6N' } }] }), ['x carries a key, a secret, a location, a packet or a message text']);
});

test('a page of the ring is 16 entries oldest first with the offset of the next, and a page of the scan is 16 networks strongest first and 48 in all, a fresh scan is the newer one, and a request of another shape is invalid_value', () => {
  const w = withCaps(DBG_CAPS, ['dev-6']);
  w.devices['dev-6'].debug_ring = { this: Array.from({ length: DEBUG_RING_PAGE * 2 + 3 }, (_, i) => dbgEntry(i)), previous: Array.from({ length: DEBUG_RING_PAGE }, (_, i) => dbgEntry(i)) };
  const page = (boot, from) => w.readDebugRing('u-owner-a', 'dev-6', { boot, from }).body;
  assert.deepEqual([page('this', 0).entries.length, page('this', 0).next, page('this', 0).entries[0].seq, page('this', 0).entries.at(-1).seq], [DEBUG_RING_PAGE, DEBUG_RING_PAGE, 0, DEBUG_RING_PAGE - 1]);
  assert.deepEqual([page('this', DEBUG_RING_PAGE * 2).entries.length, page('this', DEBUG_RING_PAGE * 2).next, page('this', DEBUG_RING_PAGE).next], [3, null, DEBUG_RING_PAGE * 2]);
  assert.deepEqual([page('previous', 0).entries.length, page('previous', 0).next, page('previous', 0).boot, page('previous', 100).entries.length], [DEBUG_RING_PAGE, null, 'previous', 0]);
  assert.deepEqual(DEBUG_BOOTS, ['this', 'previous']);
  for (const body of [null, {}, { boot: 'next', from: 0 }, { boot: 'this' }, { from: 0 }, { boot: 'this', from: -1 }, { boot: 'this', from: 1.5 }, { boot: 'this', from: '0' }]) assert.equal(w.readDebugRing('u-owner-a', 'dev-6', body).error.code, 'invalid_value', JSON.stringify(body));
  for (const body of [null, {}, { fresh: 'yes', from: 0 }, { fresh: false }, { from: 0 }, { fresh: false, from: -1 }, { fresh: false, from: 0.5 }]) assert.equal(w.readWifiScan('u-owner-a', 'dev-6', body).error.code, 'invalid_value', JSON.stringify(body));
  w.devices['dev-6'].wifi_scan = [...scanNets(WIFI_SCAN_MAX + 12), { ...scanNets(1)[0], ssid: 'synthetic-bad-auth', auth: 'wpa9', rssi: -1 }, { ...scanNets(1)[0], ssid: 'synthetic-bad-channel', channel: 0, rssi: -2 }, { ...scanNets(1)[0], ssid: 'synthetic-bad-profile', profile: -1, rssi: -3 }].reverse();
  const scan = (from, fresh = false) => w.readWifiScan('u-owner-a', 'dev-6', { fresh, from }).body;
  const all = [0, WIFI_SCAN_PAGE, WIFI_SCAN_PAGE * 2, WIFI_SCAN_PAGE * 3].flatMap((f) => scan(f).networks);
  assert.deepEqual(all, scanNets(WIFI_SCAN_MAX));
  assert.deepEqual([scan(0).networks.length, scan(0).next, scan(WIFI_SCAN_PAGE * 2).next, scan(WIFI_SCAN_PAGE * 3).networks.length, scan(WIFI_SCAN_PAGE * 3).next], [WIFI_SCAN_PAGE, WIFI_SCAN_PAGE, null, 0, null]);
  assert.deepEqual([scan(0).device_id, scan(0).fresh, scan(0, true).fresh], ['dev-6', false, true]);
  assert.deepEqual(scan(0, true).networks, scan(0).networks);
  w.devices['dev-6'].wifi_scan_fresh = scanNets(2);
  assert.deepEqual([scan(0, true).networks.length, scan(0, true).next, scan(0).networks.length], [2, null, WIFI_SCAN_PAGE]);
  // each read is one audit entry that holds neither a network nor an entry
  const reads = w.audit.filter((e) => ['debug_ring_read', 'wifi_scan_read'].includes(e.action));
  const before = w.audit.length;
  scan(0);
  page('previous', 0);
  w.readDebugRing('u-owner-a', 'dev-6', { boot: 'next', from: 0 });
  w.readWifiScan('u-owner-a', 'dev-6', { fresh: 'yes', from: 0 });
  assert.deepEqual(w.audit.slice(before).map((e) => e.action), ['wifi_scan_read', 'debug_ring_read']);
  assert.ok(reads.length >= 2 && reads.some((e) => e.action === 'debug_ring_read') && reads.some((e) => e.action === 'wifi_scan_read'));
  assert.ok(reads.every((e) => e.subscription_id === undefined && e.device_id === 'dev-6' && e.fleet_id === 'fl-a' && e.actor_id === 'u-owner-a'));
  assert.ok(!JSON.stringify(w.audit).includes('synthetic-net'));
  assert.deepEqual(w.invariants([]), []);
});

test('a revocation, a move and a lost right end a debug tail with their reason, and a caller who lost the right is answered what the device rule says now', () => {
  const w = withCaps(DBG_CAPS, ['dev-1', 'dev-5', 'dev-6'], COOWNERS_A);
  w.subscribeDebugTail('u-owner-a', 'dev-6');
  w.subscribeDebugTail('u-owner-b', 'dev-5');
  w.subscribeDebugTail('u-owner-a2', 'dev-1');
  w.devices['dev-6'].lifecycle = 'revoked';
  assert.deepEqual(w.deviceDebug('dev-6', dbgEntry(0)), { passed: 0, withheld: 'revoked' });
  assert.equal(w.readDebugTail('u-owner-a', 'tail-1').body.ended_reason, 'revoked');
  assert.deepEqual([w.subscribeDebugTail('u-owner-a', 'dev-6').error.code, w.readDebugRing('u-owner-a', 'dev-6', { boot: 'this', from: 0 }).error.code, w.readWifiScan('u-owner-a', 'dev-6', { fresh: false, from: 0 }).error.code], ['device_revoked', 'device_revoked', 'device_revoked']);
  w.devices['dev-5'].fleet = 'fl-d';
  assert.equal(w.readDebugTail('u-owner-b', 'tail-2').body.ended_reason, 'moved');
  w.fleets['fl-a'].owners = ['u-owner-a'];
  w.fleets['fl-a'].members = [...w.fleets['fl-a'].members, 'u-owner-a2'];
  assert.equal(w.deviceDebug('dev-1', dbgEntry(0)).passed, 0);
  assert.equal(w.dtails.get('tail-3').ended_reason, 'authority');
  assert.equal(w.readDebugTail('u-owner-a2', 'tail-3').error.code, 'forbidden');
  assert.equal(w.renewDebugTail('u-owner-a2', 'tail-3').error.code, 'forbidden');
  w.fleets['fl-a'].members = w.fleets['fl-a'].members.filter((m) => m !== 'u-owner-a2');
  assert.equal(w.readDebugTail('u-owner-a2', 'tail-3').error.code, 'not_found');
  assert.deepEqual(DEBUG_END_REASONS, ['client', 'expired', 'authority', 'revoked', 'moved']);
  assert.deepEqual(w.audit.filter((e) => e.action === 'debug_ended').map((e) => [e.subscription_id, e.actor_id]), [['tail-1', 'peer-a'], ['tail-2', 'peer-a'], ['tail-3', 'peer-a']]);
});

test('the invariants name a debug tail that outlives its lease, was made by one who is no Fleet Owner, passes an entry outside its lease, goes on after its end, keeps more than its buffer, passes more than the bounds or carries a secret', () => {
  const name = (edit, re) => { const w = withCaps(DBG_CAPS, ['dev-6']); w.subscribeDebugTail('u-owner-a', 'dev-6'); w.deviceDebug('dev-6', dbgEntry(0, { name: 'beacon-timeout' })); edit(w); const m = w.invariants([]); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  assert.deepEqual((() => { const w = withCaps(DBG_CAPS, ['dev-6']); w.subscribeDebugTail('u-owner-a', 'dev-6'); w.deviceDebug('dev-6', dbgEntry(0)); return w.invariants([]); })(), []);
  name((w) => { w.dtails.get('tail-1').expires_at += 1; }, /has a lease longer than 900 seconds/);
  name((w) => { w.dtails.get('tail-1').owner_at_start = false; }, /made by a caller who is not a Fleet Owner/);
  name((w) => { w.dtails.get('tail-1').trail[0].owner = false; }, /passed an entry outside its lease, to a caller without the right/);
  name((w) => { w.dtails.get('tail-1').trail[0].at = w.dtails.get('tail-1').trail[0].lease_until; }, /passed an entry outside its lease/);
  name((w) => { w.dtails.get('tail-1').trail[0].live = false; }, /of a device not live in its fleet/);
  name((w) => { w.dtails.get('tail-1').trail[0].fleet = false; }, /of a device not live in its fleet/);
  name((w) => { const t = w.dtails.get('tail-1'); t.events.unshift({ id: 'ev-0', kind: 'ended', at: 0, reason: 'client' }); }, /goes on after its end/);
  name((w) => { w.dtails.get('tail-1').state = 'ended'; }, /stream disagrees/);
  name((w) => { const t = w.dtails.get('tail-1'); for (let i = 0; i < DEBUG_BUFFER; i++) t.events.push({ ...t.events[0] }); }, /keeps more entries than its buffer/);
  name((w) => { for (let i = 0; i < 2; i++) w.dtails.set(`tail-x${i}`, { ...w.dtails.get('tail-1'), id: `tail-x${i}`, actor: `u-owner-a${i}`, trail: [], events: [] }); }, /has more debug tails than the bound/);
  name((w) => { for (let i = 0; i < 4; i++) w.dtails.set(`tail-x${i}`, { ...w.dtails.get('tail-1'), id: `tail-x${i}`, device: `dev-x${i}`, trail: [], events: [] }); }, /u-owner-a has more debug tails than the bound/);
  name((w) => { w.dtails.get('tail-1').events[0].fields.name = 'PLANTED-CHANNEL-KEY-C5V'; }, /a key, a secret, a location, a packet or a message text of a device is in a debug tail/);
  name((w) => { w.dtails.get('tail-1').events[0].fields.pin = 123456; }, /was passed a secret the Backend holds/);
  name((w) => { w.audit.find((e) => e.action === 'debug_started').subscription_id = undefined; }, /is one's that names none/);
  name((w) => { w.audit[0].action = 'debug_ring_read'; }, /names a subscription without being one's/);
});

test('the debug rows are the Fleet Owner\'s alone and no job; the profile, the document and the README carry their numbers and names, and a changed document or profile is refused', () => {
  assert.deepEqual(DEBUG_OPERATIONS, { 'debug.read': { allow: ['fleet_owner'], kind: 'stream', capability: 'stream.debug', class: 'read', reason: DEBUG_OPERATIONS['debug.read'].reason }, 'wifi.scan': { allow: ['fleet_owner'], kind: 'stream', capability: 'diag.wifi.scan', class: 'write', reason: DEBUG_OPERATIONS['wifi.scan'].reason } });
  assert.ok(!('debug.read' in OPERATIONS) && !('wifi.scan' in OPERATIONS) && !JOB_OPERATIONS.includes('debug.read') && !JOB_OPERATIONS.includes('wifi.scan'));
  for (const a of [...DEBUG_TAIL_ACTIONS, ...DEBUG_READ_ACTIONS]) assert.ok(AUDIT_ACTIONS.includes(a), a);
  assert.deepEqual([DEBUG_TAIL_ACTIONS, DEBUG_READ_ACTIONS], [['debug_started', 'debug_renewed', 'debug_ended', 'debug_expired'], ['debug_ring_read', 'wifi_scan_read']]);
  assert.deepEqual([DEBUG_LEASE_S, DEBUG_MAX_PER_DEVICE, DEBUG_MAX_PER_CALLER, DEBUG_BUFFER, DEBUG_RING_PAGE, WIFI_SCAN_PAGE, WIFI_SCAN_MAX], [900, 2, 4, 200, 16, 16, 48]);
  assert.deepEqual([DEBUG_CAPABILITY, WIFI_SCAN_CAPABILITY], ['stream.debug', 'diag.wifi.scan']);
  assert.ok(Object.keys(ERRORS).indexOf('device_refused') === Object.keys(ERRORS).indexOf('subscription_ended') + 1);
  const profile = JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8'));
  assert.equal(profile.debug.lease_s, 900);
  assert.deepEqual(profile.debug.audit_actions, [...DEBUG_TAIL_ACTIONS, ...DEBUG_READ_ACTIONS]);
  assert.equal(profile.errors.device_refused, 409);
  const readme = readFileSync('device-management/v1/README.md', 'utf8');
  assert.match(readme, /## Debug tail, debug ring and Wi-Fi scan\n/);
  assert.match(readme, /`device_refused` 409/);
  assert.match(readme, /`debug\.list`/);
  assert.match(readme, /`diag\.wifi\.scan`/);
  const doc = readFileSync('device-management/v1/openapi.yaml', 'utf8');
  for (const op of ['subscribeDebugTail', 'renewDebugTail', 'endDebugTail', 'readDebugTail', 'readDebugRing', 'readWifiScan']) assert.ok(doc.includes(`operationId: ${op}`), op);
  assert.ok(doc.includes('text/event-stream:\n              schema: { $ref: \'#/components/schemas/DebugEvent\' }'));
  const yaml = (edit) => (read, write, dir) => { const p = join(dir, 'openapi.yaml'); writeFileSync(p, edit(readFileSync(p, 'utf8'))); };
  refuses(yaml((t) => t.replace(/(DebugTailSubscription:[\s\S]*?lease_s: \{ const: )900/, (m, head) => `${head}3600`)), /a debug tail differs from the reference/, 'a longer lease');
  refuses(yaml((t) => t.replace('boot: { type: string, enum: [this, previous], description: \'The ring of the running boot', 'boot: { type: string, enum: [this], description: \'The ring of the running boot')), /boots of the debug ring differ/, 'a boot dropped');
  refuses(yaml((t) => t.replace('auth: { type: string, enum: [open, wep, wpa, wpa2, wpa3, wpa2-wpa3, enterprise] }', 'auth: { type: string, enum: [open, wpa, wpa2, wpa3, wpa2-wpa3, enterprise] }')), /Wi-Fi scan differs/, 'an auth dropped');
  refuses(yaml((t) => t.replace('networks: { type: array, maxItems: 16,', 'networks: { type: array, maxItems: 17,')), /Wi-Fi scan differs/, 'a longer page');
  refuses(yaml((t) => t.replace('enum: [client, expired, authority, revoked, moved]', 'enum: [client, expired]')), /live log subscription differs/, 'an end reason dropped');
  const prof = (edit) => (read, write) => { const p = read('profile.json'); edit(p); write('profile.json', p); };
  refuses(prof((p) => { p.debug.lease_s = 3600; }), /profile\.json debug differs/, 'a lease in the profile');
  refuses(prof((p) => { p.debug.refusals.pop(); }), /profile\.json debug differs/, 'a refusal in the profile');
  refuses(prof((p) => { p.debug.scan_max = 96; }), /profile\.json debug differs/, 'a scan bound in the profile');
  refuses(prof((p) => { delete p.errors.device_refused; }), /errors differ/, 'an error code dropped');
  // a debug row widened in the reference is refused by the validator, whatever the profile says
  DEBUG_OPERATIONS['debug.read'].allow.push('assigned_user');
  try { const r = withCopy(() => {}); assert.ok(r.failures > 0 && /a live debug stream and a scan are the Fleet Owner's alone/.test(r.messages), r.messages.slice(0, 600)); } finally { DEBUG_OPERATIONS['debug.read'].allow.pop(); }
});

test('the replay checks every debug answer, and the coverage requires each end reason, each refusal and each withheld entry', () => {
  const ctx = buildContext();
  for (const f of Object.values(ctx.files)) for (const c of f.cases) replayCase(c, ctx);
  const ruleIds = new Set(JSON.parse(readFileSync('device-management/v1/profile.json', 'utf8')).rules.map((r) => r.id));
  const fresh = () => ({ seen: Object.fromEntries(Object.entries(ctx.seen).map(([k, v]) => [k, v instanceof Set ? new Set(v) : v])), ruleIds, cited: new Set(ruleIds), ops: ctx.ops, planted: [...ctx.planted] });
  assert.deepEqual(coverageGaps(fresh()), []);
  const gap = (edit, re) => { const g = fresh(); edit(g); const m = coverageGaps(g); assert.ok(m.some((x) => re.test(x)), `${re}: ${JSON.stringify(m)}`); };
  for (const e of DEBUG_END_REASONS) gap((g) => g.seen.debugEnds.delete(e), new RegExp(`debug tail ended for the reason ${e}$`));
  for (const r of DEBUG_REFUSALS) gap((g) => g.seen.debugRefused.delete(r), new RegExp(`refusing a debug request with ${r}$`));
  for (const w of ['revoked', 'not_a_debug_entry']) gap((g) => g.seen.debugWithheld.delete(w), new RegExp(`debug entry withheld as ${w}$`));
  for (const a of [...DEBUG_TAIL_ACTIONS, ...DEBUG_READ_ACTIONS]) gap((g) => g.seen.actions.delete(a), new RegExp(`writes the audit action ${a}$`));
  gap((g) => g.seen.codes.delete('device_refused'), /asserts the error code device_refused$/);
  for (const op of ['subscribeDebugTail', 'renewDebugTail', 'endDebugTail', 'readDebugTail', 'readDebugRing', 'readWifiScan']) gap((g) => g.seen.ops.delete(op), new RegExp(`no case calls ${op}$`));
  for (const r of ['dm-debug', 'dm-debug-lease', 'dm-debug-content', 'dm-debug-bound', 'dm-debug-audit', 'dm-debug-ring', 'dm-debug-refused']) gap((g) => g.cited.delete(r), new RegExp(`exercises the rule ${r}$`));
  // the replay calls answerProblems on every debug answer
  const orig = Backend.prototype.answerProblems;
  const calls = new Set();
  Backend.prototype.answerProblems = function (name, body) { calls.add(name); return orig.call(this, name, body); };
  try { for (const id of ['dbg-01', 'dbg-10', 'dbg-11']) replayCase(ctx.files['debug.json'].cases.find((c) => c.id === id), ctx); } finally { Backend.prototype.answerProblems = orig; }
  for (const op of ['subscribeDebugTail', 'renewDebugTail', 'endDebugTail', 'readDebugTail', 'readDebugRing', 'readWifiScan']) assert.ok(calls.has(op), op);
  // a stream event of another shape, a page that carries a secret and a page of another shape are each named by the replay
  const d01 = ctx.files['debug.json'].cases.find((c) => c.id === 'dbg-01');
  const read = Backend.prototype.readDebugTail;
  try {
    Backend.prototype.readDebugTail = function (...a) { const r = read.apply(this, a); if (r.body) r.body.events = r.body.events.map((e) => ({ ...e, extra: 1 })); return r; };
    assert.ok(replayCase(d01, ctx).some((m) => /a stream event does not match DebugEvent/.test(m)));
    Backend.prototype.readDebugTail = function (...a) { const r = read.apply(this, a); if (r.body) r.body.note = 'PLANTED-SECRET-DEV5-R2T'; return r; };
    assert.ok(replayCase(d01, ctx).some((m) => /readDebugTail carries a key, a secret/.test(m)));
  } finally { Backend.prototype.readDebugTail = read; }
  // the message of a device's refusal is the one the case names
  const d09 = ctx.files['debug.json'].cases.find((c) => c.id === 'dbg-09');
  const refusal = Backend.prototype.debugRefusal;
  try {
    Backend.prototype.debugRefusal = function (dev) { const r = refusal.call(this, dev); if (r) r.error.message = 'another reason'; return r; };
    assert.ok(replayCase(d09, ctx).some((m) => /message "another reason", expected/.test(m)));
  } finally { Backend.prototype.debugRefusal = refusal; }
  const d11 = ctx.files['debug.json'].cases.find((c) => c.id === 'dbg-11');
  const scanRead = Backend.prototype.readWifiScan;
  try {
    Backend.prototype.readWifiScan = function (...a) { const r = scanRead.apply(this, a); if (r.body) r.body.networks = r.body.networks.map((n) => ({ ...n, psk: 'x' })); return r; };
    assert.ok(replayCase(d11, ctx).some((m) => /does not match WifiScanPage/.test(m)));
  } finally { Backend.prototype.readWifiScan = scanRead; }
});

test('the debug fixtures carry nothing the firmware\'s debug contract excludes: no passphrase, credential, token, key, message text, contact name or position of the world', () => {
  const w = world();
  for (const f of ['debugtail-subscribed', 'debugring-this', 'wifiscan-page']) {
    const text = readFileSync(`device-management/v1/fixtures/${f}.json`, 'utf8');
    for (const s of [...PLANTED_ALL, ...w.privateLiterals()]) assert.ok(!text.includes(s), `${f}: ${s}`);
    assert.doesNotMatch(text, /pass|psk|token|secret|key|text|contact|latitude|longitude|position/i, f);
  }
});
