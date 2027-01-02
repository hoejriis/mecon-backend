// Tests of the device dispatch contract checks: that the shipped contract passes (every fixture replayed through the
// reference model, so a reference that breaks a rule fails here), that every run of fixture M passes the route
// properties, and that the route properties refuse an expected output that breaks a rule of section 7 even when it
// came from a model. A broken output is made by replaying a run in a world that lies (another fleet, a shorter
// deadline, a larger budget) and checking it against the true one, or by editing one step. The mutation script
// (scripts/mutation-device-dispatch.mjs) breaks the reference and the checks one rule at a time and requires a test
// here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateDeviceDispatch, checkRouteRun } from './validate-device-dispatch.mjs';
import { replayRoutes, replayDispatch, correlates, classify, CATALOGUE, CONTRACT_VERSION, validateCommand } from './device-dispatch-reference.mjs';

const M = JSON.parse(readFileSync('device-dispatch/v1/fixtures/M-routes.json', 'utf8'));
const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  const messages = [];
  console.error = (...a) => messages.push(a.join(' '));
  console.log = () => {};
  try { return { r: fn(), messages: messages.join('\n') }; } finally { console.error = e; console.log = l; }
};
const run = (n) => structuredClone(M.runs[n - 1]);
const stripped = (steps) => steps.map(({ expect, ...rest }) => rest);
/** Replays the first `upto` steps of run n with its setup or steps changed, attaches that output to the run as it is, and returns the problems found. */
const lie = (n, { setup = (x) => x, steps = (x) => x, upto = Infinity } = {}) => {
  const r = run(n);
  r.steps = r.steps.slice(0, upto);
  const got = replayRoutes(setup(structuredClone(r.setup)), steps(stripped(r.steps)));
  r.steps.forEach((s, i) => { s.expect = got[i]; });
  return checkRouteRun(r).join('\n');
};
/** Run n with its expected outputs edited by `edit(steps)`; returns the problems found. */
const edited = (n, edit) => {
  const r = run(n);
  edit(r.steps);
  return checkRouteRun(r).join('\n');
};

test('the device dispatch contract validates, with 15 route runs', () => {
  const { r, messages } = quiet(() => validateDeviceDispatch());
  assert.equal(r.failures, 0, messages);
  assert.equal(M.runs.length, 15);
});

test('every run of fixture M passes the route properties', () => {
  M.runs.forEach((r, i) => assert.deepEqual(checkRouteRun(r), [], `run ${i + 1}`));
});

test('a gateway of another fleet is not a relay', () => {
  assert.match(lie(3, { setup: (s) => { s.devices.gw_other.fleet = 'flt_1'; return s; } }), /not an active, online gateway of the target's fleet/);
});

test('a Repeater is not a relay while the relay roles are Companions only', () => {
  assert.match(lie(3, { setup: (s) => { s.devices.rep_1.role = 'companion'; return s; } }), /not an active, online gateway of the target's fleet and of a relay role/);
});

test('a revoked gateway is not a relay', () => {
  assert.match(lie(3, { setup: (s) => { s.devices.gw_revoked.state = 'active'; return s; } }), /not an active, online gateway/);
});

test('the first eligible gateway of the order is used', () => {
  assert.match(lie(3, { setup: (s) => { s.order = ['tgt_1', 'gw_other', 'rep_1', 'gw_revoked', 'gw_offline', 'gw_2', 'gw_1']; return s; } }).replace(/order is not.*\n?/, ''), /not the first eligible gateway of the order/);
});

test('direct comes first, then a Reader bridge', () => {
  assert.match(lie(3, { upto: 2, setup: (s) => { s.readers[0].account = 'acc_user'; return s; } }), /reader_bridge while direct was eligible or no Reader session qualifies/);
  assert.match(lie(2, { upto: 2, setup: (s) => { s.readers = []; return s; } }), /lora_relay while direct or a Reader bridge was eligible/);
});

test('the named gateway is used, and the created job keeps it', () => {
  assert.match(edited(4, (steps) => { for (const s of steps) if (s.expect.jobs.job_1) s.expect.jobs.job_1.via = 'gw_1'; }), /the created job does not keep the named gateway/);
  assert.match(edited(4, (steps) => { for (const s of steps) { const j = s.expect.jobs.job_1; if (j?.deliveries[0]) j.deliveries[0].route.via = 'gw_1'; if (s.expect.out[0]) s.expect.out[0].route.via = 'gw_1'; } }), /not the named gateway gw_2/);
});

test('a gateway is not asked again before its relay wait ends', () => {
  assert.match(lie(7, { steps: (st) => { st[2].wait_s = 29; return st; } }), /before its relay_busy wait ended/);
});

test('a gateway beyond its hourly budget is not asked', () => {
  assert.match(lie(14, { upto: 6, setup: (s) => { s.relay_budget_per_hour = 3; return s; } }), /beyond its hourly budget/);
});

test('a gateway that refused the attempt is not asked for it again', () => {
  assert.match(edited(8, (steps) => {
    const s = steps[3];
    s.expect.out[0].route.via = 'gw_1';
    s.expect.jobs.job_1.deliveries[1].route.via = 'gw_1';
    for (const x of steps.slice(4)) x.expect.jobs.job_1.deliveries[1].route.via = 'gw_1';
  }), /which refused this attempt/);
});

test('no second route while a delivery is open', () => {
  assert.match(edited(9, (steps) => { steps[8].expect.jobs.job_1.deliveries[0].settled = null; }), /a delivery went out while another was open/);
});

test('a lora_relay delivery is open for 120 seconds', () => {
  assert.match(lie(9, { upto: 5, setup: (s) => { s.deadlines_s.lora_relay = 60; return s; } }), /deadline is not its route's/);
  assert.match(edited(9, (steps) => { steps[7].expect.jobs.job_1.deliveries[0].settled = 'deadline_passed'; }), /settled deadline_passed before its deadline/);
});

test('a delivery is not open past its deadline', () => {
  assert.match(edited(11, (steps) => { steps[3].expect.jobs.job_1.deliveries[0].settled = null; }), /still open after its deadline/);
});

test('a route that turned ineligible before a transport took the delivery settles it', () => {
  assert.match(lie(12, { steps: (st) => { st[5].set = { online: true }; return st; } }), /still open after its route turned ineligible/);
});

test('a relay answer never sets device_answered', () => {
  assert.match(edited(3, (steps) => { steps[2].expect.jobs.job_1.dispositions.device_answered = steps[3].expect.jobs.job_1.dispositions.device_answered; }), /device answer moved without a result signed by the target/);
  assert.match(edited(11, (steps) => { steps[2].expect.jobs.job_1.ended = 'device_final'; }), /device answer moved without a result signed by the target/);
});

test('only the target\'s signed answer is applied; another is ignored and counted', () => {
  assert.match(edited(10, (steps) => {
    steps[3].expect.jobs.job_1.dispositions.device_answered = steps[5].expect.jobs.job_1.dispositions.device_answered;
    steps[3].expect.ignored_results = 0;
  }), /device answer moved without a result signed by the target|was not ignored and counted/);
  assert.match(edited(10, (steps) => { steps[3].expect.ignored_results = 0; }), /was not ignored and counted/);
});

test('a gateway named for an op that is not relayable is refused not_relayable', () => {
  assert.match(edited(6, (steps) => { steps[0].expect.response = { outcome: 'refused', reason: 'invalid_args' }; }), /was not refused not_relayable/);
  assert.match(edited(4, (steps) => { steps[0].expect.response = { outcome: 'refused', reason: 'not_relayable' }; }), /refused not_relayable where the op is relayable/);
});

test('an op that is not relayable never goes over lora_relay, and no_route only when nothing is eligible', () => {
  assert.match(edited(6, (steps) => {
    const d = { id: 'dlv_1', route: { kind: 'lora_relay', via: 'gw_1' }, at: steps[2].expect.jobs.job_1 && '2026-01-01T00:00:02Z', relay: null, transport_accepted: null, deadline: '2026-01-01T00:02:02Z', settled: null };
    steps[2].expect.response = { outcome: 'sent', reason: null };
    steps[2].expect.out = [{ job: 'job_1', delivery: 'dlv_1', route: d.route, request_id: 'rq-1', job_number: 1, bytes: 'bytes_1' }];
    steps[2].expect.jobs.job_1.deliveries = [d];
  }), /an op that is not relayable went over lora_relay/);
  assert.match(edited(3, (steps) => { steps[1].expect.response = { outcome: 'waiting', reason: 'no_route' }; }), /no_route while a route was eligible/);
});

test('a named gateway that is eligible is not refused ineligible', () => {
  assert.match(edited(4, (steps) => { steps[1].expect.response = { outcome: 'refused', reason: 'ineligible' }; }), /refused ineligible where the named gateway is eligible/);
});

test('the bytes, request id and job number never change', () => {
  assert.match(edited(9, (steps) => { steps[8].expect.out[0].bytes = 'bytes_9'; }), /the handover is not the attempt's stored bytes/);
  assert.match(edited(9, (steps) => { for (const s of steps.slice(8)) s.expect.jobs.job_1.job_number = 2; }), /was re-signed or changed/);
});

test('nothing_ran only after an answer that proves it', () => {
  assert.match(edited(1, (steps) => { steps[3].expect.jobs.job_1.ended = 'nothing_ran'; }), /ended nothing_ran without a device answer that proves it/);
});

// ---- the un-numbered op deployment.authority_update (README section 1.1) ----

const I = JSON.parse(readFileSync('device-dispatch/v1/fixtures/I-dispositions.json', 'utf8'));
const UPD = 'deployment.authority_update';
const unnumbered = I.setup.attempts.find((a) => a.job_number === null);
const answer = (o = {}) => ({ signed_by: 'dev_1', request_id: unnumbered.request_id, op: UPD, status: 'ok', ...o });
/** The dispositions of the un-numbered attempt after signing it and the given results, one per second. */
const afterResults = (...results) => {
  const steps = [{ step: 'sign', t: 0, request_id: unnumbered.request_id }, ...results.map((result, i) => ({ step: 'result', t: i + 1, result }))];
  const got = replayDispatch(I.setup, steps);
  return { last: got.at(-1), applied: got.slice(1).map((g) => g.applied) };
};

test('the draft is 1.0.0-draft.5 and the op is unsigned, un-numbered, internal and never relayed', () => {
  assert.equal(CONTRACT_VERSION, '1.0.0-draft.5');
  const o = CATALOGUE.ops.find((x) => x.op === UPD);
  assert.deepEqual([o.numbered, o.signed, o.internal, o.relay, o.routes], [false, false, true, false, ['direct', 'reader_bridge']]);
  assert.equal(validateCommand(unnumbered.command, 'companion', 'caller').reason, 'internal_op');
  assert.equal(validateCommand(unnumbered.command, 'companion', 'backend').valid, true);
});

test('an un-numbered op\'s answer is matched by request id and op, and by nothing less', () => {
  assert.equal(correlates(unnumbered, answer()), true);
  assert.equal(correlates(unnumbered, answer({ op: 'status.get' })), false, 'the right id with another op');
  assert.equal(correlates(unnumbered, { ...answer(), op: undefined }), false, 'no op');
  assert.equal(correlates(unnumbered, answer({ job_number: 5 })), false, 'a job number it never had');
  assert.equal(correlates(unnumbered, answer({ signed_by: 'dev_2' })), false);
  assert.equal(correlates(unnumbered, answer({ request_id: 'rq-9' })), false);
  const { applied } = afterResults(answer({ op: 'status.get', state: 'accepted' }));
  assert.deepEqual(applied, [false]);
});

test('the same answer applied twice is recorded once, and a refusal ends it', () => {
  const r = afterResults(answer(), answer({ status: 'refused', error: 'bad_authority_set' }));
  assert.deepEqual(r.applied, [true, false]);
  assert.equal(r.last.attempts[unnumbered.request_id].device_answered.status, 'ok');
  const twice = afterResults(answer(), answer());
  assert.deepEqual(twice.applied, [true, false]);
  assert.deepEqual(afterResults(answer({ status: 'busy' }), answer()).applied, [true, true], 'a plain busy leaves the request standing');
});

test('the answer to the un-numbered op has no state, and its status decides whatever its code', () => {
  assert.equal(classify(answer(), unnumbered.command).kind, 'final_success');
  assert.equal(classify(answer({ state: 'applied' }), unnumbered.command), null);
  assert.equal(classify(answer({ error: 'storage' }), unnumbered.command), null, 'an ok with an error');
  for (const [status, error, kind] of [['refused', 'untrusted_authority_key', 'nothing_ran'], ['refused', 'enrolled-unsigned', 'nothing_ran'],
    ['invalid', 'bad-args', 'nothing_ran'], ['busy', 'rate-limited', 'busy'], ['failed', 'storage', 'unknown_state'], ['failed', 'result-expired', 'unknown_state']]) {
    assert.equal(classify(answer({ status, error }), unnumbered.command).kind, kind, `${status} ${error}`);
  }
});

test('deployment.get is internal, un-numbered and unsigned, and its ok must carry a well-formed record', () => {
  const o = CATALOGUE.ops.find((x) => x.op === 'deployment.get');
  assert.deepEqual([o.numbered, o.signed, o.internal, o.relay, o.changes_state, o.routes], [false, false, true, false, false, ['direct', 'reader_bridge']]);
  const get = { op: 'deployment.get', args: {} };
  assert.equal(validateCommand(get, 'companion', 'caller').reason, 'internal_op');
  const record = { state: 'provisioned', deployment_id: 'ab'.repeat(16), authority_epoch: 2, authority_revision: 3 };
  const got = (x) => classify(answer({ op: 'deployment.get', ...x }), get)?.kind ?? null;
  for (const deployment of [record, { state: 'none' }, { state: 'corrupt' }]) assert.equal(got({ deployment }), 'final_success');
  for (const deployment of [undefined, null, {}, { state: 'unknown' }, { state: 'provisioned' }, { ...record, state: 'none' }, { ...record, authority_epoch: 0 },
    { ...record, authority_revision: '3' }, { ...record, deployment_id: 'AB'.repeat(16) }, { ...record, extra: 1 }]) assert.equal(got({ deployment }), null, JSON.stringify(deployment));
  assert.equal(got({ status: 'busy', error: 'no-memory' }), 'busy');
  assert.equal(got({ status: 'busy', deployment: record }), null, 'a record under another status');
  for (const status of ['failed', 'refused', 'unknown-op']) assert.equal(classify(answer({ op: 'deployment.get', status }), get, 2).kind, 'nothing_ran', status);
  assert.equal(classify(answer({ deployment: record }), unnumbered.command).kind, 'final_success', 'the update gives the record too');
  assert.equal(classify(answer({ deployment: {} }), unnumbered.command), null);
});

test('a refusal of the un-numbered op after a second delivery proves nothing: an earlier one may have been applied', () => {
  const refused = answer({ status: 'refused', error: 'untrusted_authority_key' });
  assert.equal(classify(refused, unnumbered.command, 1).kind, 'nothing_ran');
  assert.equal(classify(refused, unnumbered.command, 2).kind, 'unknown_state');
  assert.equal(classify(answer(), unnumbered.command, 2).kind, 'final_success');
  assert.equal(classify(answer({ status: 'busy', error: 'rate-limited' }), unnumbered.command, 2).kind, 'busy');
});
