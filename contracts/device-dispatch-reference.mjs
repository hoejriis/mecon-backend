// A reference model for the device dispatch contract (contracts/device-dispatch/v1): the rules of its README as
// code. The validator replays every fixture through it, the job lifecycle reference builds on it, and the fixture
// generator in scripts/ uses it to fill in expected outputs. It is a specification aid, not a Backend: no
// transport, no keys, no clock of its own.
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

export const CONTRACT_VERSION = '1.0.0-draft.5';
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
export const JOB_STATES = {
  open: ['accepted', 'progress', 'awaiting-confirm'], // an op that needs confirmation goes to awaiting-confirm
  final_success: ['applied', 'confirmed'], // applied is terminal on the device
  final_failure: ['reverted', 'failed'],
  cancelled: ['cancelled'],
  unknown: ['unknown'],
};
export const MESSAGE_STATES = ['queued', 'duty-held', 'transmitted', 'acked', 'timed-out'];
export const PACKET_OUTCOMES = ['transmitted', 'expired', 'failed', 'unknown'];
export const ALL_STATES = [...Object.values(JOB_STATES).flat(), ...MESSAGE_STATES];
export const RADIO_OPS = ['message.send', 'packet.transmit'];
export const COMMAND_REASONS = ['unknown_op', 'internal_op', 'wrong_role', 'invalid_args'];
export const ORIGIN_RESULTS = ['queued', 'duty-held', 'transmitted', 'refused', 'expired', 'failed', 'unknown', 'cancelled'];

export const iso = (start, seconds) => new Date(Date.parse(start) + seconds * 1000).toISOString().replace('.000Z', 'Z');

// Section 1: a command is valid only when the catalogue knows its op, a caller may request it, the device's role
// is one of the op's roles, and the args fit the op's schema. The reasons are checked in that order.
export function validateCommand(command, role, by = 'caller') {
  const isObject = command !== null && typeof command === 'object' && !Array.isArray(command);
  const entry = isObject && typeof command.op === 'string' ? CATALOGUE.ops.find((o) => o.op === command.op) : undefined;
  if (!entry) return { valid: false, reason: 'unknown_op' };
  if (entry.internal && by !== 'backend') return { valid: false, reason: 'internal_op' };
  if (!entry.roles.includes(role)) return { valid: false, reason: 'wrong_role' };
  const keys = Object.keys(command).sort().join(',');
  if (keys !== 'args,op' || !argValidators[entry.op](command.args)) return { valid: false, reason: 'invalid_args' };
  return { valid: true };
}

// Section 3: a job.cancel has something to cancel only in the states its op lists.
export const cancellable = (op, state) => !!CATALOGUE.ops.find((o) => o.op === op)?.cancellable_states.includes(state);

// Section 2: the dispositions of one attempt, each with its own timestamp or null.
export const newDispositions = () => ({ signed: null, transport_accepted: null, device_answered: null, rf_transmitted: null, acked: null });

// Section 3: a result belongs to an attempt only when signed by that attempt's device and naming its request id and
// its job number. An attempt of an un-numbered op (section 1.1) has no job number: its result belongs to it only when it
// is signed by the device, names the request id and carries the attempt's own op and no job number.
export const UNNUMBERED_OPS = CATALOGUE.ops.filter((o) => o.numbered === false).map((o) => o.op);
export const AUTHORITY_UPDATE = 'deployment.authority_update';
export const DEPLOYMENT_GET = 'deployment.get';
export const correlates = (target, result) => {
  const same = typeof result.signed_by === 'string' && result.signed_by === target.device && result.request_id === target.request_id;
  if (target.job_number === null) return same && result.op === target.command?.op && (result.job_number ?? null) === null;
  return same && result.job_number === target.job_number;
};

// Section 3: what a well-formed answer means for a command. Null for an answer the contract does not allow: an unknown
// status, an error code under the wrong status, a state without `ok` or missing with it, a mark without `replay`, a
// state of the wrong kind for the op, an `acked` for a channel message, an outcome or duty hold where they do not belong.
export function classify(r, command, deliveries = 1) {
  if (!ANSWER_STATUSES.includes(r.status)) return null;
  if (UNNUMBERED_OPS.includes(command.op)) return classifyUnnumbered(r, command.op, deliveries);
  const error = r.error ?? null;
  const extras = r.outcome !== undefined || r.duty_held !== undefined;
  if (error !== null) {
    if (ERROR_CODES[error] !== r.status || r.state !== undefined || extras || (error === 'replay') !== (r.mark !== undefined)) return null;
    return { kind: { replay: 'replay', duplicate: 'duplicate', 'job-open': 'job_open', 'unknown-job': 'unknown_job' }[error] };
  }
  if (r.mark !== undefined) return null;
  if (r.status !== 'ok') {
    if (r.state !== undefined || extras) return null;
    return { kind: r.status === 'busy' ? 'busy' : r.status === 'failed' ? 'failed' : 'nothing_ran' };
  }
  const { op, args } = command;
  const st = r.state;
  if (op === 'message.send') {
    if (extras) return null;
    if (st === 'unknown') return { kind: 'unknown_state' };
    if (!MESSAGE_STATES.includes(st)) return null;
    if (st === 'acked' && args.kind !== 'direct') return null;
    if (st === 'transmitted') return { kind: args.kind === 'direct' ? 'open' : 'final_success' }; // a channel has no ACK to wait for
    if (st === 'acked') return { kind: 'final_success' };
    return { kind: 'open' }; // queued, duty-held and timed-out: a late ACK can still follow a time-out
  }
  if (r.duty_held !== undefined && !(op === 'packet.transmit' && st === 'accepted')) return null;
  if (r.outcome !== undefined && !(op === 'packet.transmit' && st === 'applied')) return null;
  if (op === 'packet.transmit' && st === 'applied') {
    if (!PACKET_OUTCOMES.includes(r.outcome)) return null;
    return { kind: r.outcome === 'transmitted' ? 'final_success' : r.outcome === 'unknown' ? 'unknown_state' : 'final_failure' };
  }
  const cls = Object.keys(JOB_STATES).find((k) => JOB_STATES[k].includes(st));
  if (!cls) return null;
  return { kind: cls === 'unknown' ? 'unknown_state' : cls };
}

// Section 1.1: the device's Deployment record as an answer gives it.
export function wellFormedRecord(d) {
  if (d === null || typeof d !== 'object') return false;
  const keys = Object.keys(d).sort().join();
  if (d.state !== 'provisioned') return ['none', 'corrupt'].includes(d.state) && keys === 'state';
  const count = (n) => Number.isInteger(n) && n >= 1 && n <= 4294967295;
  return keys === 'authority_epoch,authority_revision,deployment_id,state' && typeof d.deployment_id === 'string'
    && /^[0-9a-f]{32}$/.test(d.deployment_id) && count(d.authority_epoch) && count(d.authority_revision);
}

// Section 1.1: the answer to an un-numbered op. The status decides and the code is only recorded. `ok` is
// final. `failed` can follow the write, so it proves neither way. A refusal proves nothing ran only when the request was
// delivered once: a device that applied an earlier delivery refuses the same rotations. A state, a mark, an outcome or a
// duty hold is not well formed here. deployment.get changes nothing, so its refusal and its failure prove nothing ran
// however often it was delivered, and its ok must carry the record.
function classifyUnnumbered(r, op, deliveries) {
  if (r.state !== undefined || r.mark !== undefined || r.outcome !== undefined || r.duty_held !== undefined) return null;
  if (r.deployment !== undefined && (r.status !== 'ok' || !wellFormedRecord(r.deployment))) return null;
  if (r.status === 'ok') return (r.error ?? null) === null && (op !== DEPLOYMENT_GET || r.deployment !== undefined) ? { kind: 'final_success' } : null;
  if (r.status === 'busy') return { kind: 'busy' };
  if (op === DEPLOYMENT_GET) return { kind: 'nothing_ran' };
  if (r.status === 'failed') return { kind: 'unknown_state' };
  return { kind: deliveries > 1 ? 'unknown_state' : 'nothing_ran' };
}

// Section 3 and 4: apply a device result to an attempt `{ device, request_id, job_number, command, dispositions }`
// at time `at` (an ISO string). Returns { applied }. A result that does not correlate, is not well formed or
// claims what the op cannot have is not applied, and the attempt is unchanged.
export function applyResult(att, result, at) {
  if (!correlates(att, result) || !classify(result, att.command)) return { applied: false };
  const d = att.dispositions;
  // Section 1.1: an un-numbered request has no replay guard of a job number, so the same answer twice is recorded once:
  // after an answer that is not a plain busy, a later one is ignored and counted.
  if (att.job_number === null && d.device_answered !== null && d.device_answered.status !== 'busy') return { applied: false };
  const transmitted = result.state === 'transmitted' || (result.state === 'applied' && result.outcome === 'transmitted');
  if (transmitted) {
    const n = result.rf_count ?? 1;
    d.rf_transmitted = d.rf_transmitted ? { count: d.rf_transmitted.count + n, first_at: d.rf_transmitted.first_at, last_at: at } : { count: n, first_at: at, last_at: at };
  }
  if (result.state === 'acked' && d.acked === null) d.acked = at;
  d.device_answered = { status: result.status, error: result.error ?? null, state: result.state ?? null, outcome: result.outcome ?? null, duty_held: result.duty_held ?? false, at };
  return { applied: true };
}

// Sections 2 and 3 on bare attempts: a fixture of kind `dispatch`.
export const DISPATCH_STEPS = ['sign', 'transport_accept', 'result'];
export function replayDispatch(setup, steps) {
  const atts = Object.fromEntries(setup.attempts.map((a) => [a.request_id, { ...a, dispositions: newDispositions() }]));
  let ignored = 0;
  return steps.map((s) => {
    const at = iso(setup.start, s.t);
    let applied = null;
    if (s.step === 'sign') {
      atts[s.request_id].dispositions.signed ??= at;
    } else if (s.step === 'transport_accept') {
      const a = atts[s.request_id];
      applied = a.dispositions.signed !== null; // nothing can be accepted that was never signed
      if (applied) a.dispositions.transport_accepted ??= at;
    } else if (s.step === 'result') {
      const target = Object.values(atts).find((a) => a.dispositions.signed !== null && correlates(a, s.result));
      applied = target ? applyResult(target, s.result, at).applied : false;
      if (!applied) ignored++;
    } else throw new Error(`unknown step ${s.step}`);
    return { applied, ignored_results: ignored, attempts: Object.fromEntries(Object.entries(atts).map(([k, a]) => [k, structuredClone(a.dispositions)])) };
  });
}

// Section 1's reasons, one case at a time: a fixture of kind `commands`.
export const replayCommands = (cases) => cases.map((c) => validateCommand(c.command, c.role, c.by));

// Section 6: the origin rules for a multi-gateway send of a packet whose bytes are fixed. A fixture of kind
// `origin`. Each origin is its own job with its own single attempt; choosing another origin sends the same public
// packet bytes from a different gateway and never repeats an origin's attempt.
export const ORIGIN_STEPS = ['start', 'result', 'heard', 'authority', 'native_ack', 'cancel_result', 'tick'];
export const CLOSED_REASONS = ['native_ack', 'no_candidates', 'lifetime', 'no_origin'];
const FAILED_ORIGIN = ['refused', 'expired', 'failed', 'unknown'];
const PENDING_ORIGIN = [null, 'queued', 'duty-held', 'cancelled']; // a cancelled origin that later transmits counts as transmitted
const CANCELLABLE_ORIGIN = [null, 'queued', 'duty-held'];
export const CANCEL_RETRY_S = 300;
export function replayOrigins(setup, steps) {
  const gws = structuredClone(setup.gateways);
  const origins = [];
  let nextRound = null;
  let closed = null;
  let ignored = 0;
  let begun = null;
  let ackedAt = null;
  const eligible = (g) => g.eligible && g.reachable && g.authorized && (g.kind !== 'companion' || (g.connected && g.capable));
  const view = (scheduled, cancelSent, givenUp) => ({
    origins: origins.map((o) => ({ ...o })), next_round_at: nextRound === null ? null : iso(setup.start, nextRound), scheduled, cancel_sent: cancelSent, cancel_given_up: givenUp, closed, ignored_results: ignored,
  });
  return steps.map((s) => {
    const scheduled = [];
    const cancelSent = [];
    const givenUp = [];
    const at = iso(setup.start, s.t);
    // One round: the next origin is the first, in the setup's seeded order, of the eligible gateways that are
    // authorised again now, have neither heard nor transmitted the packet and have not been an origin.
    const round = () => {
      const pick = setup.order.find((n) => !origins.some((o) => o.gateway === n) && !gws[n].heard && eligible(gws[n]));
      nextRound = null;
      if (pick === undefined) { closed = origins.length ? 'no_candidates' : 'no_origin'; return; }
      origins.push({ gateway: pick, result: null, transmitted_at: null });
      scheduled.push(pick);
    };
    const live = () => closed === null && begun !== null;
    if (s.step === 'start') {
      begun = s.t;
      const first = setup.order.find((n) => gws[n].kind === 'companion' && eligible(gws[n]));
      if (first !== undefined) {
        origins.push({ gateway: first, result: null, transmitted_at: null });
        scheduled.push(first);
        nextRound = s.t + setup.companion_timeout_s; // no transmission by then: fall back to Repeaters
      } else round();
    } else if (s.step === 'result') {
      const o = origins.find((x) => x.gateway === s.gateway);
      if (begun === null || !o || !PENDING_ORIGIN.includes(o.result)) ignored++;
      else {
        o.result = s.status;
        const latest = o === origins[origins.length - 1];
        if (s.status === 'transmitted') {
          o.transmitted_at = at;
          gws[o.gateway].heard = true;
          if (latest && closed === null) nextRound = s.t + setup.window_s;
        } else if (FAILED_ORIGIN.includes(s.status) && latest && closed === null) round();
      }
    } else if (s.step === 'heard') {
      gws[s.gateway].heard = true;
    } else if (s.step === 'authority') {
      gws[s.gateway].authorized = s.authorized;
    } else if (s.step === 'native_ack') {
      if (setup.message_kind !== 'direct' || !live()) ignored++;
      else {
        closed = 'native_ack';
        nextRound = null;
        ackedAt = s.t;
        // Only Repeater origins whose jobs are still dispatched are cancelled, never the Companion.
        for (const o of origins) if (gws[o.gateway].kind === 'repeater' && CANCELLABLE_ORIGIN.includes(o.result)) cancelSent.push(o.gateway);
      }
    } else if (s.step === 'cancel_result') {
      const o = origins.find((x) => x.gateway === s.gateway);
      if (ackedAt === null || !o || gws[o.gateway].kind !== 'repeater' || !CANCELLABLE_ORIGIN.includes(o.result)) ignored++;
      else if (s.accepted) o.result = 'cancelled';
      else if (s.t < ackedAt + CANCEL_RETRY_S) cancelSent.push(o.gateway); // a refused cancel is retried for up to 300 s
      else givenUp.push(o.gateway);
    } else if (s.step === 'tick') {
      if (live()) {
        if (s.t >= begun + setup.lifetime_s) { closed = 'lifetime'; nextRound = null; }
        else if (nextRound !== null && s.t >= nextRound) round();
      }
    } else throw new Error(`unknown step ${s.step}`);
    return view(scheduled, cancelSent, givenUp);
  });
}

// Section 7: routes. How one attempt's stored bytes reach the device: `direct` (the target's own link), `reader_bridge`
// (a Reader session holding a local link to the target) or `lora_relay` (an online gateway of the same fleet, by
// rf.request over LoRa). A fixture of kind `route`: each run creates jobs (one signed attempt each), asks for
// deliveries, and feeds transport acceptances, the gateways' relay answers, device results and changes of the world.
export const ROUTE_KINDS = ['direct', 'reader_bridge', 'lora_relay'];
export const RELAY_ANSWERS = ['relay_accepted', 'relay_busy', 'relay_refused'];
export const RELAY_REFUSAL_CODES = ['too-large', 'unknown-op', 'not-eligible'];
export const SETTLE_REASONS = ['device_answered', 'relay_busy', 'relay_refused', 'ineligible', 'deadline_passed'];
export const ROUTE_REFUSALS = ['not_relayable', 'ineligible'];
export const ROUTE_WAITS = ['no_route', 'delivery_open'];
export const ATTEMPT_ENDS = ['nothing_ran', 'device_final'];
export const ROUTE_STEPS = ['create', 'deliver', 'transport_accept', 'relay_answer', 'result', 'world', 'tick'];
export const DEADLINES_S = { direct: 60, reader_bridge: 60, lora_relay: 120 };
export const BUDGET_WINDOW_S = 3600;
const opEntry = (op) => CATALOGUE.ops.find((o) => o.op === op);
// Section 3 on one attempt: a device answer that proves nothing ran, or that ends the attempt with the device's word.
// Any other answer (an open state, a plain busy, duplicate, unknown-job) leaves the attempt standing.
const ENDS = { nothing_ran: 'nothing_ran', replay: 'nothing_ran', job_open: 'nothing_ran', final_success: 'device_final', final_failure: 'device_final', cancelled: 'device_final', unknown_state: 'device_final', failed: 'device_final' };

export function replayRoutes(setup, steps) {
  const devices = structuredClone(setup.devices);
  const readers = structuredClone(setup.readers);
  const jobs = {};
  const deliveries = {}; // id to { job, view, reader, deadline_t }
  const sentThrough = {}; // gateway to the times of the lora_relay deliveries it carried
  const busyUntil = {}; // gateway to the time its relay_busy wait ends
  const numbers = {};
  let ignored = 0;
  let jobCount = 0;
  let deliveryCount = 0;

  // Section 7.2: who may carry an attempt, checked before each delivery.
  const directUp = (j) => devices[j.device].online === true;
  const bridgeOk = (r, j) => {
    const d = devices[j.device];
    if (r.online !== true) return false;
    if (r.account !== d.owner && !(d.assigned !== null && r.account === d.assigned)) return false;
    return r.link_node_key === d.node_key;
  };
  const bridgeFor = (j) => readers.find((r) => bridgeOk(r, j));
  const relayEligible = (g, j) => {
    const gw = devices[g];
    const d = devices[j.device];
    if (!gw || g === j.device) return false;
    if (gw.fleet !== d.fleet) return false;
    if (gw.state !== 'active') return false;
    if (gw.online !== true) return false;
    return CATALOGUE.relay_roles.includes(gw.role);
  };
  // Section 7.7: a gateway in its relay_busy wait, or at its hourly budget, is not asked.
  const relayFree = (g, t) => {
    if (busyUntil[g] !== undefined && t < busyUntil[g]) return false;
    const recent = (sentThrough[g] ?? []).filter((x) => x > t - BUDGET_WINDOW_S).length;
    return recent < setup.relay_budget_per_hour;
  };
  const stillEligible = (dl) => {
    const j = jobs[dl.job];
    const kind = dl.view.route.kind;
    if (kind === 'direct') return directUp(j);
    if (kind === 'reader_bridge') return bridgeOk(readers.find((r) => r.session === dl.reader), j);
    return relayEligible(dl.view.route.via, j);
  };
  const openOf = (j) => j.deliveries.map((id) => deliveries[id]).find((dl) => dl.view.settled === null);

  return steps.map((s) => {
    const at = iso(setup.start, s.t);
    let response = null;
    const out = [];
    // Section 7.6: a delivery whose deadline has passed with no device answer is settled, and only then may another follow.
    for (const dl of Object.values(deliveries)) if (dl.view.settled === null && s.t >= dl.deadline_t) dl.view.settled = 'deadline_passed';

    if (s.step === 'create') {
      const checked = validateCommand(s.command, devices[s.device].role, s.by ?? 'caller');
      const via = s.via ?? null;
      if (!checked.valid) response = { outcome: 'refused', reason: checked.reason };
      else if (via !== null && !opEntry(s.command.op).relay) response = { outcome: 'refused', reason: 'not_relayable' };
      else {
        const id = `job_${++jobCount}`;
        // Section 1: a job.get is a plain read with no job number of its own; its answer names the job it reads.
        const read = s.command.op === 'job.get';
        if (!read) numbers[s.device] = (numbers[s.device] ?? 0) + 1;
        jobs[id] = {
          device: s.device, command: s.command, via, request_id: `rq-${jobCount}`, job_number: read ? s.command.args.target_job_number : numbers[s.device], bytes: `bytes_${jobCount}`,
          dispositions: { ...newDispositions(), signed: at }, ended: null, deliveries: [], refused_by: [],
        };
        response = { outcome: 'created', reason: null, job: id };
      }
    } else if (s.step === 'deliver') {
      const j = jobs[s.job];
      if (j.ended !== null) throw new Error(`${s.job}: an ended attempt is not delivered`);
      let route = null;
      let reader;
      if (openOf(j)) response = { outcome: 'waiting', reason: 'delivery_open' };
      else if (directUp(j)) route = { kind: 'direct', via: null };
      else if (bridgeFor(j)) { route = { kind: 'reader_bridge', via: null }; reader = bridgeFor(j).session; }
      else if (opEntry(j.command.op).relay) {
        if (j.via !== null) {
          if (!relayEligible(j.via, j)) response = { outcome: 'refused', reason: 'ineligible' };
          else if (relayFree(j.via, s.t) && !j.refused_by.includes(j.via)) route = { kind: 'lora_relay', via: j.via };
        } else {
          // A gateway that refused this attempt is not asked for it again: another route is used at once.
          const g = setup.order.find((x) => relayEligible(x, j) && relayFree(x, s.t) && !j.refused_by.includes(x));
          if (g !== undefined) route = { kind: 'lora_relay', via: g };
        }
      }
      if (route) {
        const id = `dlv_${++deliveryCount}`;
        const deadline_t = s.t + setup.deadlines_s[route.kind];
        deliveries[id] = { job: s.job, reader, deadline_t, view: { id, route, at, relay: null, transport_accepted: null, deadline: iso(setup.start, deadline_t), settled: null } };
        j.deliveries.push(id);
        if (route.kind === 'lora_relay') (sentThrough[route.via] ??= []).push(s.t);
        out.push({ job: s.job, delivery: id, route, request_id: j.request_id, job_number: j.job_number, bytes: j.bytes });
        response = { outcome: 'sent', reason: null };
      } else response ??= { outcome: 'waiting', reason: 'no_route' };
    } else if (s.step === 'transport_accept') {
      const dl = deliveries[s.delivery];
      if (!dl || dl.view.settled !== null || dl.view.route.kind === 'lora_relay') throw new Error(`${s.delivery}: not an open direct or reader_bridge delivery`);
      dl.view.transport_accepted ??= at;
      jobs[dl.job].dispositions.transport_accepted ??= at;
    } else if (s.step === 'relay_answer') {
      // Section 7.5: the gateway's own answer is a relay disposition, never a device result.
      const dl = deliveries[s.delivery];
      if (!dl || dl.view.settled !== null || dl.view.route.kind !== 'lora_relay' || dl.view.relay !== null) throw new Error(`${s.delivery}: not an open lora_relay delivery awaiting its relay answer`);
      dl.view.relay = { answer: s.answer, wait_s: s.answer === 'relay_busy' ? s.wait_s : null, code: s.answer === 'relay_refused' ? s.code : null };
      if (s.answer === 'relay_accepted') {
        dl.view.transport_accepted = at;
        jobs[dl.job].dispositions.transport_accepted ??= at;
      } else if (s.answer === 'relay_busy') {
        dl.view.settled = 'relay_busy';
        busyUntil[dl.view.route.via] = s.t + s.wait_s;
      } else {
        dl.view.settled = 'relay_refused';
        jobs[dl.job].refused_by.push(dl.view.route.via);
      }
    } else if (s.step === 'result') {
      // Section 7.5: the only result is the target's own, signed by the target and naming its request id and job number.
      const j = Object.values(jobs).find((x) => correlates(x, s.result));
      const applied = j ? applyResult(j, s.result, at).applied : false;
      if (applied) {
        for (const id of j.deliveries) if (deliveries[id].view.settled === null) deliveries[id].view.settled = 'device_answered';
        const sent = j.deliveries.filter((id) => deliveries[id].view.settled !== 'ineligible').length;
        j.ended ??= ENDS[classify(s.result, j.command, sent).kind] ?? null;
      } else ignored++;
      response = null;
    } else if (s.step === 'world') {
      if (s.device !== undefined) Object.assign(devices[s.device], s.set);
      else Object.assign(readers.find((r) => r.session === s.reader), s.set);
      // Section 7.6: a route that turned ineligible before a transport took the delivery settles it; nothing was sent.
      for (const dl of Object.values(deliveries)) if (dl.view.settled === null && dl.view.transport_accepted === null && !stillEligible(dl)) dl.view.settled = 'ineligible';
    } else if (s.step !== 'tick') throw new Error(`unknown step ${s.step}`);

    return {
      response, out, ignored_results: ignored,
      jobs: Object.fromEntries(Object.entries(jobs).map(([id, j]) => [id, {
        device: j.device, op: j.command.op, via: j.via, request_id: j.request_id, job_number: j.job_number, bytes: j.bytes,
        dispositions: structuredClone(j.dispositions), ended: j.ended, deliveries: j.deliveries.map((d) => structuredClone(deliveries[d].view)),
      }])),
    };
  });
}
