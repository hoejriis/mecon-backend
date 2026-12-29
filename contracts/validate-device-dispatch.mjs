// Validates the device dispatch contract (contracts/device-dispatch/v1) without running a dispatcher: the catalogue, every
// schema, every fixture against fixtures.schema.json and its item schemas, the invariants of README sections 2 to 7 (the
// route rules of section 7 as properties of every step), that every fixture is used and that every catalogue op, step
// kind, command reason, origin result, route kind, relay answer, settle reason and route refusal is covered by a fixture,
// and the README's references. The fixtures are replayed by the core's dispatcher (core/tests/test_jobs_dispatch_cases.py).
// Called from validate.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { checkReadme } from './validate-common.mjs';

// The contract's version and closed vocabularies, as the README states them.
const CONTRACT_VERSION = '1.0.0-draft.3';
export const CATALOGUE = JSON.parse(readFileSync(new URL('./device-dispatch/v1/schemas/catalogue.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true });
const argValidators = Object.fromEntries(CATALOGUE.ops.map((o) => [o.op, ajv.compile(o.args)]));

// Section 3: a device answers with a status and, for some refusals, an error code. An `ok` answer carries the
// device's job state.
export const ANSWER_STATUSES = ['ok', 'refused', 'invalid', 'unknown-op', 'unsupported-version', 'busy', 'failed'];
export const ERROR_CODES = { replay: 'refused', duplicate: 'failed', 'job-open': 'busy', 'unknown-job': 'failed' };
// Device states differ by kind. A message (message.send) has message states; every other op is a device job with job
// states. A packet.transmit is a job: its state `applied` is final and carries the outcome, and a duty hold is the
// state `accepted` with `duty_held` true.
const ALL_STATES = [
  'accepted', 'progress', 'awaiting-confirm', 'applied', 'confirmed', 'reverted', 'failed', 'cancelled', 'unknown', // a job
  'queued', 'duty-held', 'transmitted', 'acked', 'timed-out', // a message
];
const RADIO_OPS = ['message.send', 'packet.transmit'];
const COMMAND_REASONS = ['unknown_op', 'internal_op', 'wrong_role', 'invalid_args'];
const ORIGIN_RESULTS = ['queued', 'duty-held', 'transmitted', 'refused', 'expired', 'failed', 'unknown', 'cancelled'];

const iso = (start, seconds) => new Date(Date.parse(start) + seconds * 1000).toISOString().replace('.000Z', 'Z');

// Section 1: a command is valid only when the catalogue knows its op, a caller may request it, the device's role
// is one of the op's roles, and the args fit the op's schema. The reasons are checked in that order.
function validateCommand(command, role, by = 'caller') {
  const isObject = command !== null && typeof command === 'object' && !Array.isArray(command);
  const entry = isObject && typeof command.op === 'string' ? CATALOGUE.ops.find((o) => o.op === command.op) : undefined;
  if (!entry) return { valid: false, reason: 'unknown_op' };
  if (entry.internal && by !== 'backend') return { valid: false, reason: 'internal_op' };
  if (!entry.roles.includes(role)) return { valid: false, reason: 'wrong_role' };
  const keys = Object.keys(command).sort().join(',');
  if (keys !== 'args,op' || !argValidators[entry.op](command.args)) return { valid: false, reason: 'invalid_args' };
  return { valid: true };
}

const DISPATCH_STEPS = ['sign', 'transport_accept', 'result'];
const ORIGIN_STEPS = ['start', 'result', 'heard', 'authority', 'native_ack', 'cancel_result', 'tick'];
const ROUTE_KINDS = ['direct', 'reader_bridge', 'lora_relay'];
const RELAY_ANSWERS = ['relay_accepted', 'relay_busy', 'relay_refused'];
const RELAY_REFUSAL_CODES = ['too-large', 'unknown-op', 'not-eligible'];
const SETTLE_REASONS = ['device_answered', 'relay_busy', 'relay_refused', 'ineligible', 'deadline_passed'];
const ROUTE_REFUSALS = ['not_relayable', 'ineligible'];
const ROUTE_WAITS = ['no_route', 'delivery_open'];
const ATTEMPT_ENDS = ['nothing_ran', 'device_final'];
const ROUTE_STEPS = ['create', 'deliver', 'transport_accept', 'relay_answer', 'result', 'world', 'tick'];
const DEADLINES_S = { direct: 60, reader_bridge: 60, lora_relay: 120 };
const BUDGET_WINDOW_S = 3600;

const SCHEMAS = ['command', 'result', 'dispositions', 'origin-state', 'delivery'];
export const ID = (contract, name) => `https://example.test/mecon/${contract}/v1/${name}`;

export function validateDeviceDispatch(dir = 'device-dispatch/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `device-dispatch/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `device-dispatch/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const files = readdirSync(join(dir, 'schemas')).filter((f) => f.endsWith('.json')).sort();
  const expected = [...SCHEMAS.map((s) => `${s}.schema.json`), 'catalogue.json'].sort();
  for (const f of expected) if (!files.includes(f)) fail(`schemas/${f} is missing`);
  for (const f of files) if (!expected.includes(f)) fail(`schemas/${f} is not part of the contract`);
  const v = {};
  for (const s of SCHEMAS) {
    try { ajv.addSchema(readJson(`schemas/${s}.schema.json`)); } catch (e) { fail(`schemas/${s}.schema.json: ${e.message}`); }
  }
  for (const s of SCHEMAS) {
    try { v[s] = ajv.getSchema(ID('device-dispatch', s)); if (!v[s]) throw new Error('not registered'); ok(`schemas/${s}.schema.json`); } catch (e) { fail(`schemas/${s}.schema.json: ${e.message}`); }
  }
  const fixtureFiles = checkReadme(dir, files, fail);
  ok('README.md references every schema and fixture, and carries no host name, issue number or token');

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const version = /version `([^`]+)`/.exec(readme)?.[1];
  if (version !== CONTRACT_VERSION) fail(`README version ${version} is not ${CONTRACT_VERSION}`);
  if (CATALOGUE.catalogue_version !== version) fail('schemas/catalogue.json catalogue_version is not the README version');

  // The catalogue: every op described, its args schema valid, and the README naming it.
  const seenOps = new Set();
  const before = failures;
  for (const o of CATALOGUE.ops) {
    if (seenOps.has(o.op)) fail(`catalogue: ${o.op} is listed twice`);
    seenOps.add(o.op);
    if (!/^[a-z]+\.[a-z]+$/.test(o.op)) fail(`catalogue: ${o.op} is not a valid op name`);
    if (!Array.isArray(o.roles) || !o.roles.length || o.roles.some((r) => !['companion', 'repeater'].includes(r))) fail(`catalogue: ${o.op} roles`);
    if (!Array.isArray(o.cancellable_states) || o.cancellable_states.some((x) => !ALL_STATES.includes(x)) || (o.internal && o.cancellable_states.length)) fail(`catalogue: ${o.op} cancellable_states`);
    if (o.internal ? o.status_read !== null : !CATALOGUE.ops.some((x) => x.op === o.status_read && x.internal && !x.changes_state)) fail(`catalogue: ${o.op} status_read must be null for an internal op, else an internal read op`);
    if (typeof o.changes_state !== 'boolean' || typeof o.internal !== 'boolean' || typeof o.relay !== 'boolean') fail(`catalogue: ${o.op} changes_state, internal and relay must be booleans`);
    if (o.relay && RADIO_OPS.includes(o.op)) fail(`catalogue: ${o.op} is a radio send of its own, and cannot be relayed`);
    if (o.args?.type !== 'object' || o.args.additionalProperties !== false || !Array.isArray(o.args.required)) fail(`catalogue: ${o.op} args must be a closed object schema with required fields`);
    if (!readme.includes(`\`${o.op}\``)) fail(`README.md does not name ${o.op}`);
    try { new Ajv2020({ strict: false }).compile(o.args); } catch (e) { fail(`catalogue: ${o.op} args: ${e.message}`); }
  }
  if (!Array.isArray(CATALOGUE.relay_roles) || !CATALOGUE.relay_roles.length || CATALOGUE.relay_roles.some((r) => !['companion', 'repeater'].includes(r))) fail('catalogue: relay_roles');
  if (failures === before) ok('schemas/catalogue.json');

  const docs = {};
  const fixtureSchema = ajv.compile(readJson('fixtures.schema.json'));
  for (const f of fixtureFiles) {
    const doc = readJson(`fixtures/${f}`);
    if (!fixtureSchema(doc)) { fail(`fixtures/${f}: ${JSON.stringify(fixtureSchema.errors)}`); continue; }
    if (doc.contract_version !== version) fail(`fixtures/${f}: contract_version is not the README's ${version}`);
    docs[f] = doc;
  }

  const coverage = {
    ops: new Set(), reasons: new Set(), dispatch: new Set(), origin: new Set(), results: new Set(),
    route: new Set(), kinds: new Set(), answers: new Set(), codes: new Set(), settled: new Set(), refusals: new Set(), waits: new Set(), ends: new Set(),
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [f, doc] of Object.entries(docs)) {
    const b0 = failures;
    if (doc.kind === 'dispatch') {
      let last = 0;
      const prev = {};
      doc.steps.forEach((s, i) => {
        coverage.dispatch.add(s.step);
        if (s.t < last) fail(`fixtures/${f}: step ${i + 1} goes back in time`);
        last = s.t;
        for (const [rq, d] of Object.entries(s.expect.attempts)) {
          if (!v.dispositions(d)) fail(`fixtures/${f}: step ${i + 1} ${rq} ${JSON.stringify(v.dispositions.errors)}`);
          const att = doc.setup.attempts.find((a) => a.request_id === rq);
          if (s.step === 'transport_accept' && s.request_id === rq && prev[rq] && !same(prev[rq].device_answered, d.device_answered)) fail(`fixtures/${f}: step ${i + 1} broker acceptance changed the device answer`);
          if (d.acked !== null && !(att.command.op === 'message.send' && att.command.args.kind === 'direct')) fail(`fixtures/${f}: ${rq} has a native ACK (acked) where the message is not direct`);
          if (d.rf_transmitted !== null && !RADIO_OPS.includes(att.command.op)) fail(`fixtures/${f}: ${rq} has a radio transmission for ${att.command.op}`);
          if (d.transport_accepted !== null && d.signed === null) fail(`fixtures/${f}: ${rq} was accepted by a transport without being signed`);
          if (prev[rq]) {
            for (const k of ['signed', 'transport_accepted', 'acked']) if (prev[rq][k] !== null && prev[rq][k] !== d[k]) fail(`fixtures/${f}: ${rq} ${k} changed once set`);
            if (prev[rq].rf_transmitted && (d.rf_transmitted.count < prev[rq].rf_transmitted.count || d.rf_transmitted.first_at !== prev[rq].rf_transmitted.first_at)) fail(`fixtures/${f}: ${rq} rf_transmitted went backwards`);
          }
          prev[rq] = d;
        }
      });
      for (const a of doc.setup.attempts) coverage.ops.add(a.command.op);
    } else if (doc.kind === 'commands') {
      doc.cases.forEach((c, i) => {
        const verdict = validateCommand(c.command, c.role, c.by);
        if (!same(c.expect, verdict)) fail(`fixtures/${f}: cases[${i}] (${c.note}) expect is not the catalogue's verdict: ${JSON.stringify(verdict)}`);
        if (c.expect.valid) coverage.ops.add(c.command.op);
        else { if (!COMMAND_REASONS.includes(c.expect.reason)) fail(`fixtures/${f}: cases[${i}] reason ${c.expect.reason}`); coverage.reasons.add(c.expect.reason); }
      });
    } else if (doc.kind === 'origin') {
      doc.runs.forEach((run, ri) => {
        const st = run.setup;
        if (st.window_s < 10 || st.window_s > 15) fail(`fixtures/${f}: runs[${ri}] window_s must be 10 to 15`);
        if (st.packet_fixed !== true || st.companion_timeout_s !== 120 || st.lifetime_s !== 600) fail(`fixtures/${f}: runs[${ri}] must be a fixed-bytes packet send with a Companion timeout of 120 s and a lifetime of 600 s`);
        if (JSON.stringify([...st.order].sort()) !== JSON.stringify(Object.keys(st.gateways).sort())) fail(`fixtures/${f}: runs[${ri}] order is not a seeded order of every gateway`);
        let prev = null;
        let ackAt = null;
        run.steps.forEach((s, i) => {
          coverage.origin.add(s.step);
          const e = s.expect;
          const at = `fixtures/${f}: runs[${ri}] step ${i + 1}`;
          if (!v['origin-state'](e)) fail(`${at} ${JSON.stringify(v['origin-state'].errors)}`);
          for (const o of e.origins) coverage.results.add(o.result);
          if (new Set(e.origins.map((o) => o.gateway)).size !== e.origins.length) fail(`${at} an origin repeats`);
          if (e.scheduled.length > 1) fail(`${at} more than one origin in one round`);
          // A further origin comes only when the last one ended without transmitting, or when the window or the Companion's 120 s has run out.
          if (e.scheduled.length && prev && prev.origins.length) {
            const lastNow = e.origins[prev.origins.length - 1];
            const failedNow = ['refused', 'expired', 'failed', 'unknown'].includes(lastNow.result);
            const due = prev.next_round_at !== null && iso(st.start, s.t) >= prev.next_round_at;
            if (!failedNow && !due) fail(`${at} a further origin was scheduled before its round was due`);
          }
          if (prev?.closed !== null && prev?.closed !== undefined && e.scheduled.length) fail(`${at} an origin after the scheduling closed`);
          if (e.closed === 'native_ack' && st.message_kind !== 'direct') fail(`${at} a native ACK stopped a channel message`);
          if (e.closed === 'lifetime' && s.t < st.lifetime_s) fail(`${at} closed before the lifetime`);
          if ((e.cancel_sent.length || e.cancel_given_up.length) && !['native_ack', 'cancel_result'].includes(s.step)) fail(`${at} a cancel outside a native ACK`);
          if (e.cancel_given_up.length && s.t < ackAt + 300) fail(`${at} a cancel given up before 300 s`);
          if (s.step === 'native_ack' && e.closed === 'native_ack') ackAt ??= s.t;
          for (const g of e.cancel_sent) {
            const before = prev?.origins.find((o) => o.gateway === g);
            if (!before || !['queued', 'duty-held', null].includes(before.result)) fail(`${at} a cancel to ${g}, whose job is no longer cancellable`);
            if (st.gateways[g].kind !== 'repeater') fail(`${at} a cancel to ${g}, which is not a Repeater origin`);
          }
          prev = e;
        });
      });
    } else if (doc.kind === 'route') {
      doc.runs.forEach((run, ri) => {
        const at = `fixtures/${f}: runs[${ri}]`;
        for (const m of checkRouteRun(run, v.delivery, coverage)) fail(`${at} ${m}`);
      });
    } else if (doc.kind === 'invalid') {
      doc.cases.forEach((c, i) => { if (v[c.schema](c.value)) fail(`fixtures/${f}: cases[${i}] (${c.note}) passes ${c.schema}, which must reject it`); });
    }
    if (failures === b0) ok(`fixtures/${f}`);
  }
  const lacking = (what, all, seen) => { for (const x of all) if (!seen.has(x)) fail(`no fixture covers ${what} ${x}`); };
  lacking('catalogue op', CATALOGUE.ops.map((o) => o.op), coverage.ops);
  lacking('command reason', COMMAND_REASONS, coverage.reasons);
  lacking('dispatch step', DISPATCH_STEPS, coverage.dispatch);
  lacking('origin step', ORIGIN_STEPS, coverage.origin);
  lacking('origin result', ORIGIN_RESULTS, coverage.results);
  lacking('route step', ROUTE_STEPS, coverage.route);
  lacking('route kind', ROUTE_KINDS, coverage.kinds);
  lacking('relay answer', RELAY_ANSWERS, coverage.answers);
  lacking('relay refusal code', RELAY_REFUSAL_CODES, coverage.codes);
  lacking('settle reason', SETTLE_REASONS, coverage.settled);
  lacking('route refusal', ROUTE_REFUSALS, coverage.refusals);
  lacking('route wait', ROUTE_WAITS, coverage.waits);
  lacking('attempt end', ATTEMPT_ENDS, coverage.ends);
  ok('every catalogue op, command reason, step kind, origin result, route kind, relay answer, settle reason and route refusal is covered by a fixture');
  return { checked, failures };
}

// Section 7's rules as properties of one run of a `route` fixture, checked on its expected outputs, with no
// dispatcher: the world (devices and Reader sessions) is tracked here from the setup and the `world` steps, and every
// delivery, refusal and wait is checked against it. Returns the problems found; adds what the run covers to `coverage`.
const NOTHING_RAN = ['refused', 'invalid', 'unknown-op', 'unsupported-version'];
export function checkRouteRun(run, validDelivery, coverage = null) {
  const problems = [];
  const st = run.setup;
  const add = (k, x) => coverage?.[k].add(x);
  if (JSON.stringify(st.deadlines_s) !== JSON.stringify(DEADLINES_S)) problems.push(`deadlines_s must be ${JSON.stringify(DEADLINES_S)}`);
  if (JSON.stringify([...st.order].sort()) !== JSON.stringify(Object.keys(st.devices).sort())) problems.push('order is not a seeded order of every device');
  const devices = structuredClone(st.devices);
  const readers = structuredClone(st.readers);
  const entry = (op) => CATALOGUE.ops.find((o) => o.op === op);
  const directUp = (j) => devices[j.device].online === true;
  const bridged = (j) => {
    const d = devices[j.device];
    return readers.some((r) => r.online === true && (r.account === d.owner || r.account === d.assigned) && r.link_node_key === d.node_key);
  };
  const gatewayOk = (g, j) => {
    const gw = devices[g];
    const d = devices[j.device];
    return !!gw && g !== j.device && gw.fleet === d.fleet && gw.state === 'active' && gw.online === true && CATALOGUE.relay_roles.includes(gw.role);
  };
  const busyUntil = {};
  const carried = {};
  const refusedBy = {};
  const freeFor = (g, j, t) => t >= (busyUntil[g] ?? -Infinity)
    && (carried[g] ?? []).filter((x) => x > t - BUDGET_WINDOW_S).length < st.relay_budget_per_hour
    && !(refusedBy[j.id] ?? []).includes(g);
  let prev = { jobs: {}, ignored_results: 0 };
  let last = 0;
  run.steps.forEach((s, i) => {
    const p = (m) => problems.push(`step ${i + 1} (${s.step}): ${m}`);
    const e = s.expect;
    const t = s.t;
    add('route', s.step);
    if (t < last) p('goes back in time');
    last = t;
    if (s.step === 'world') {
      if (s.device !== undefined) Object.assign(devices[s.device], s.set);
      else Object.assign(readers.find((r) => r.session === s.reader), s.set);
    }
    if (e.ignored_results < prev.ignored_results) p('ignored_results went down');
    for (const id of Object.keys(prev.jobs)) if (!e.jobs[id]) p(`${id} disappeared`);
    for (const [id, j] of Object.entries(e.jobs)) {
      const q = prev.jobs[id];
      const jj = { ...j, id };
      if (j.ended !== null) add('ends', j.ended);
      if (j.ended !== null && !ATTEMPT_ENDS.includes(j.ended)) p(`${id} ended ${j.ended}`);
      if (j.ended === 'nothing_ran') {
        const a = j.dispositions.device_answered;
        if (!a || !(NOTHING_RAN.includes(a.status) || (a.status === 'busy' && a.error === 'job-open'))) p(`${id} ended nothing_ran without a device answer that proves it`);
      }
      // Section 7.6: the bytes never change; a route change is a re-delivery of the identical stored bytes.
      if (q && (q.request_id !== j.request_id || q.job_number !== j.job_number || q.bytes !== j.bytes || q.device !== j.device || q.via !== j.via)) p(`${id} was re-signed or changed`);
      if (q && q.ended !== null && q.ended !== j.ended) p(`${id} ended changed once set`);
      // Section 7.5: relay answers are never device results; the only result is the target's own.
      const answerMoved = q && (JSON.stringify(q.dispositions.device_answered) !== JSON.stringify(j.dispositions.device_answered) || q.ended !== j.ended);
      if (answerMoved && !(s.step === 'result' && s.result.signed_by === j.device && s.result.request_id === j.request_id && s.result.job_number === j.job_number)) p(`${id} device answer moved without a result signed by the target for its request id and job number`);
      const accepted = j.deliveries.map((d) => d.transport_accepted).filter((x) => x !== null).sort();
      if ((accepted[0] ?? null) !== j.dispositions.transport_accepted) p(`${id} transport_accepted is not the first delivery a transport took`);
      if (j.via !== null && !entry(j.op).relay) p(`${id} names a gateway for an op that is not relayable`);
      j.deliveries.forEach((d, k) => {
        if (validDelivery && !validDelivery(d)) p(`${id} ${d.id} ${JSON.stringify(validDelivery.errors)}`);
        add('kinds', d.route.kind);
        if (d.settled !== null) add('settled', d.settled);
        if (d.relay !== null) { add('answers', d.relay.answer); if (d.relay.code) add('codes', d.relay.code); }
        if (d.deadline !== iso(st.start, (Date.parse(d.at) - Date.parse(st.start)) / 1000 + st.deadlines_s[d.route.kind])) p(`${id} ${d.id} deadline is not its route's`);
        if ((d.route.kind === 'lora_relay') !== (d.route.via !== null)) p(`${id} ${d.id} via goes with lora_relay only`);
        if (d.route.kind === 'lora_relay' && !entry(j.op).relay) p(`${id} ${d.id} an op that is not relayable went over lora_relay`);
        if (d.route.kind !== 'lora_relay' && d.relay !== null) p(`${id} ${d.id} a relay answer on a ${d.route.kind} delivery`);
        const b = q?.deliveries[k];
        if (b) {
          if (b.id !== d.id || JSON.stringify(b.route) !== JSON.stringify(d.route) || b.at !== d.at || b.deadline !== d.deadline) p(`${id} ${d.id} changed`);
          for (const key of ['transport_accepted', 'settled', 'relay']) if (b[key] !== null && JSON.stringify(b[key]) !== JSON.stringify(d[key])) p(`${id} ${d.id} ${key} changed once set`);
          if (b.settled === null && d.settled !== null) {
            // How a delivery may be settled, and when.
            const why = d.settled;
            if (why === 'deadline_passed' && iso(st.start, t) < d.deadline) p(`${id} ${d.id} settled deadline_passed before its deadline`);
            if (why === 'ineligible') {
              const still = d.route.kind === 'direct' ? directUp(jj) : d.route.kind === 'reader_bridge' ? bridged(jj) : gatewayOk(d.route.via, jj);
              if (s.step !== 'world' || d.transport_accepted !== null || still) p(`${id} ${d.id} settled ineligible while its route was still eligible or after a transport took it`);
            }
            if ((why === 'relay_busy' || why === 'relay_refused') && !(s.step === 'relay_answer' && s.delivery === d.id && s.answer === why)) p(`${id} ${d.id} settled ${why} without that relay answer`);
            if (why === 'device_answered' && !answerMoved && !(s.step === 'result' && s.result.signed_by === j.device)) p(`${id} ${d.id} settled device_answered without the target's answer`);
          }
          if (b.settled === null && d.settled === null && iso(st.start, t) >= d.deadline) p(`${id} ${d.id} still open after its deadline`);
        } else if (q && k < q.deliveries.length) p(`${id} lost a delivery`);
      });
      const fresh = j.deliveries.length - (q?.deliveries.length ?? 0);
      if (fresh < 0 || fresh > 1 || (fresh === 1 && !(s.step === 'deliver' && s.job === id))) p(`${id} a delivery appeared outside its deliver step`);
    }
    // Section 7.6: a route that turned ineligible before a transport took the delivery settles it.
    if (s.step === 'world') {
      for (const [id, j] of Object.entries(e.jobs)) {
        for (const d of j.deliveries) {
          const jj = { ...j, id };
          const still = d.route.kind === 'direct' ? directUp(jj) : d.route.kind === 'reader_bridge' ? bridged(jj) : gatewayOk(d.route.via, jj);
          if (d.settled === null && d.transport_accepted === null && !still) p(`${id} ${d.id} still open after its route turned ineligible`);
        }
      }
    }
    if (s.step === 'create') {
      if (e.response.outcome === 'refused') add('refusals', e.response.reason);
      if (e.response.outcome === 'created' && e.jobs[e.response.job]?.via !== (s.via ?? null)) p('the created job does not keep the named gateway');
      const relayable = entry(s.command?.op)?.relay === true;
      const valid = validateCommand(s.command, devices[s.device].role, s.by ?? 'caller').valid;
      if (valid && s.via !== undefined && !relayable && !(e.response.outcome === 'refused' && e.response.reason === 'not_relayable')) p('a gateway named for an op that is not relayable was not refused not_relayable');
      if (e.response.reason === 'not_relayable' && (!valid || s.via === undefined || relayable)) p('refused not_relayable where the op is relayable or no gateway is named');
      if (e.response.outcome === 'refused' && Object.keys(e.jobs).length !== Object.keys(prev.jobs).length) p('a refused create made a job');
    } else if (s.step === 'deliver') {
      const j = { ...e.jobs[s.job], id: s.job };
      const before = prev.jobs[s.job].deliveries;
      const r = e.response;
      if (r.outcome === 'refused') add('refusals', r.reason);
      if (r.outcome === 'waiting') add('waits', r.reason);
      const relayable = entry(j.op).relay;
      const lower = !directUp(j) && !bridged(j);
      // Section 7.6: while a delivery is open no other route is tried.
      const open = before.filter((d, k) => j.deliveries[k].settled === null);
      if (open.length && r.outcome !== 'waiting') p('a delivery went out while another was open');
      if ((r.reason === 'delivery_open') !== (open.length > 0)) p('delivery_open is not the same as an open delivery');
      if (r.outcome === 'sent') {
        const o = e.out[0];
        const d = j.deliveries[j.deliveries.length - 1];
        if (e.out.length !== 1 || o.delivery !== d.id || JSON.stringify(o.route) !== JSON.stringify(d.route) || o.request_id !== j.request_id || o.job_number !== j.job_number || o.bytes !== j.bytes || o.job !== s.job) p('the handover is not the attempt\'s stored bytes on the new delivery');
        if (d.at !== iso(st.start, t)) p('the new delivery is not stamped with its step');
        // Section 7.4: the first eligible route in the order direct, reader_bridge, lora_relay.
        if (d.route.kind === 'direct' && !directUp(j)) p('direct while the target\'s link is down');
        if (d.route.kind === 'reader_bridge' && (directUp(j) || !bridged(j))) p('reader_bridge while direct was eligible or no Reader session qualifies');
        if (d.route.kind === 'lora_relay') {
          const g = d.route.via;
          if (!lower) p('lora_relay while direct or a Reader bridge was eligible');
          if (!gatewayOk(g, j)) p(`lora_relay through ${g}, which is not an active, online gateway of the target's fleet and of a relay role`);
          if (j.via !== null && g !== j.via) p(`lora_relay through ${g}, not the named gateway ${j.via}`);
          if (t < (busyUntil[g] ?? -Infinity)) p(`lora_relay through ${g} before its relay_busy wait ended`);
          if ((carried[g] ?? []).filter((x) => x > t - BUDGET_WINDOW_S).length >= st.relay_budget_per_hour) p(`lora_relay through ${g} beyond its hourly budget`);
          if ((refusedBy[s.job] ?? []).includes(g)) p(`lora_relay through ${g}, which refused this attempt`);
          if (j.via === null && st.order.slice(0, st.order.indexOf(g)).some((x) => gatewayOk(x, j) && freeFor(x, j, t))) p(`lora_relay through ${g}, not the first eligible gateway of the order`);
          (carried[g] ??= []).push(t);
        }
      } else {
        if (e.out.length) p('something was handed over without a sent delivery');
        if (r.outcome === 'refused' && (r.reason !== 'ineligible' || !lower || !relayable || j.via === null || gatewayOk(j.via, j))) p('refused ineligible where the named gateway is eligible, or a gateway was not needed');
        if (r.reason === 'no_route') {
          const could = lower && relayable && (j.via !== null ? gatewayOk(j.via, j) && freeFor(j.via, j, t) : st.order.some((x) => gatewayOk(x, j) && freeFor(x, j, t)));
          if (!lower || could) p('no_route while a route was eligible');
        }
      }
    } else if (e.out.length) p('something was handed over outside a deliver step');
    if (s.step === 'relay_answer') {
      add('answers', s.answer);
      const d = Object.values(e.jobs).flatMap((j) => j.deliveries).find((x) => x.id === s.delivery);
      if (s.answer === 'relay_busy') busyUntil[d.route.via] = t + s.wait_s;
      if (s.answer === 'relay_refused') (refusedBy[Object.keys(e.jobs).find((id) => e.jobs[id].deliveries.includes(d))] ??= []).push(d.route.via);
      if (s.answer !== 'relay_accepted' && d.transport_accepted !== null) p('relay_busy or relay_refused set transport_accepted');
      if (s.answer === 'relay_accepted' && d.transport_accepted !== iso(st.start, t)) p('relay_accepted did not set transport_accepted');
    }
    if (s.step === 'result') {
      const target = Object.values(e.jobs).find((j) => j.request_id === s.result.request_id);
      const counted = e.ignored_results === prev.ignored_results + 1;
      if (!target || s.result.signed_by !== target.device || s.result.job_number !== target.job_number) { if (!counted) p('a result not signed by the target for its request id and job number was not ignored and counted'); }
    } else if (e.ignored_results !== prev.ignored_results) p('ignored_results moved outside a result step');
    prev = e;
  });
  return problems;
}
