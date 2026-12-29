// Tests of the device dispatch contract checks: that the shipped contract passes, that every run of fixture M passes the
// route properties, and that the route properties refuse an expected output that breaks a rule of section 7. A broken
// output is made either by checking a run's outputs against another world than theirs (another fleet, a longer relay wait,
// a smaller budget), in which they are wrong, or by editing one step. The rules themselves are tested on the core's
// dispatcher (core/tests/test_jobs_dispatch_cases.py), which replays every fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateDeviceDispatch, checkRouteRun } from './validate-device-dispatch.mjs';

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
/** Run n's outputs as they are, checked against another world: its setup changed by `change(setup, steps)`. */
const elsewhere = (n, change) => {
  const r = run(n);
  change(r.setup, r.steps);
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
  assert.match(elsewhere(3, (w) => { w.devices.gw_1.fleet = 'flt_2'; }), /not an active, online gateway of the target's fleet/);
});

test('a Repeater is not a relay while the relay roles are Companions only', () => {
  assert.match(elsewhere(3, (w) => { w.devices.gw_1.role = 'repeater'; }), /not an active, online gateway of the target's fleet and of a relay role/);
});

test('a revoked or offline gateway is not a relay', () => {
  assert.match(elsewhere(3, (w) => { w.devices.gw_1.state = 'revoked'; }), /not an active, online gateway/);
  assert.match(elsewhere(3, (w) => { w.devices.gw_1.online = false; }), /not an active, online gateway/);
});

test('the first eligible gateway of the order is used', () => {
  assert.match(elsewhere(3, (w) => { w.order = ['gw_2', ...w.order.filter((x) => x !== 'gw_2')]; }), /not the first eligible gateway of the order/);
});

test('direct comes first, then a Reader bridge', () => {
  assert.match(elsewhere(2, (w) => { w.devices.tgt_1.online = true; }), /reader_bridge while direct was eligible or no Reader session qualifies/);
  assert.match(elsewhere(2, (w) => { w.readers = []; }), /reader_bridge while direct was eligible or no Reader session qualifies/);
  assert.match(elsewhere(3, (w) => { w.readers[0].account = 'acc_user'; }), /lora_relay while direct or a Reader bridge was eligible/);
});

test('the named gateway is used, and the created job keeps it', () => {
  assert.match(edited(4, (steps) => { for (const s of steps) if (s.expect.jobs.job_1) s.expect.jobs.job_1.via = 'gw_1'; }), /the created job does not keep the named gateway/);
  assert.match(edited(4, (steps) => { for (const s of steps) { const j = s.expect.jobs.job_1; if (j?.deliveries[0]) j.deliveries[0].route.via = 'gw_1'; if (s.expect.out[0]) s.expect.out[0].route.via = 'gw_1'; } }), /not the named gateway gw_2/);
});

test('a gateway is not asked again before its relay wait ends', () => {
  assert.match(elsewhere(7, (w, steps) => { steps[2].wait_s += 1; }), /before its relay_busy wait ended/);
});

test('a gateway beyond its hourly budget is not asked', () => {
  assert.match(elsewhere(14, (w) => { w.relay_budget_per_hour -= 1; }), /beyond its hourly budget/);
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
  assert.match(elsewhere(9, (w) => { w.deadlines_s.lora_relay = 60; }), /deadline is not its route's/);
  assert.match(edited(9, (steps) => { steps[7].expect.jobs.job_1.deliveries[0].settled = 'deadline_passed'; }), /settled deadline_passed before its deadline/);
});

test('a delivery is not open past its deadline', () => {
  assert.match(edited(11, (steps) => { steps[3].expect.jobs.job_1.deliveries[0].settled = null; }), /still open after its deadline/);
});

test('a route that turned ineligible before a transport took the delivery settles it', () => {
  assert.match(edited(12, (steps) => { steps[5].expect.jobs.job_1.deliveries.at(-1).settled = null; }), /still open after its route turned ineligible/);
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
