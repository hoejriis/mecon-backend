// Writes the fixtures of contracts/job-lifecycle/v1 (A to I) and contracts/device-dispatch/v1 (I, J, L, M) from the
// scripted steps below, with every step's expected output filled in by the reference models. Run from contracts/:
//   node scripts/gen-job-dispatch-fixtures.mjs
// Review the diff by hand: the references are specification aids, and a second implementation replaying the same
// fixtures is what checks them. Fixture K of each contract (documents the schemas reject) is written by hand.
import { writeFileSync } from 'node:fs';
import { replayLifecycle, CONTRACT_VERSION as LIFECYCLE_VERSION } from '../job-lifecycle-reference.mjs';
import { replayDispatch, replayCommands, replayOrigins, replayRoutes, DEADLINES_S, CONTRACT_VERSION } from '../device-dispatch-reference.mjs';

const START = '2026-01-01T00:00:00Z';
const write = (dir, name, doc) => writeFileSync(`${dir}/fixtures/${name}.json`, JSON.stringify(doc, null, 1) + '\n');

// ---- job lifecycle ----
const LDIR = 'job-lifecycle/v1';
const setup = () => ({
  start: START,
  devices: { dev_1: { role: 'companion', member: true, blocked: false }, dev_2: { role: 'companion', member: true, blocked: false } },
  rights: { cal_1: ['dev_1'], cal_2: ['dev_2'] },
});
const W1 = 'worker_1';
const W2 = 'worker_2';
const create = (o) => ({ step: 'create', caller: 'cal_1', device: 'dev_1', ...o });
const claim = (job, worker = W1) => ({ step: 'claim', worker, job });
const sign = (job, worker = W1) => ({ step: 'sign', worker, job });
const deliver = (job, worker = W1) => ({ step: 'deliver', worker, job });
const ack = (job, target) => ({ step: 'transport_ack', job, target });
const advance = (seconds) => ({ step: 'advance', seconds });
const cancel = (job_id, caller = 'cal_1') => ({ step: 'cancel', caller, job_id });
const read = (job_id, caller = 'cal_1') => ({ step: 'read', caller, job_id });
const list = (caller) => ({ step: 'list', caller });
const authority = (o) => ({ step: 'authority', ...o });
// A device answer: status ok with the device's job state, or a status with an error code, the way the device sends it.
const result = (request_id, job_number, state, o = {}, signed_by = 'dev_1') => ({ signed_by, request_id, job_number, status: 'ok', state, ...o });
const failure = (request_id, job_number, status, o = {}, signed_by = 'dev_1') => ({ signed_by, request_id, job_number, status, ...o });
const answer = (...a) => ({ step: 'device_answer', result: result(...a) });
const event = (...a) => ({ step: 'device_event', result: result(...a) });
const refuse = (...a) => ({ step: 'device_answer', result: failure(...a) });
const put = (n = 'ctc_1') => ({ op: 'contact.put', args: { contact_ref: n, name: 'Synthetic One' } });
const rm = (n = 'ctc_1') => ({ op: 'contact.remove', args: { contact_ref: n } });
const chan = { op: 'message.send', args: { kind: 'channel', target: 'chan_1', text: 'synthetic broadcast' } };
const cfg = { op: 'config.apply', args: { settings: { tx_power: 14 } } };
const pkt = { op: 'packet.transmit', args: { packet_hex: '0a0b0c0d' } };
const dm = { op: 'message.send', args: { kind: 'direct', target: 'ctc_2', text: 'synthetic hello' } };

const lifecycle = (fixture, title, steps) => {
  const s = setup();
  const got = replayLifecycle(s, steps);
  return { fixture, title, kind: 'lifecycle', contract_version: LIFECYCLE_VERSION, setup: s, steps: steps.map((st, i) => ({ ...st, expect: got[i] })) };
};


write(LDIR, 'A-happy-path', lifecycle('A', 'A job runs to succeeded: create, claim, deliver, progress, an event, the final answer', [
  create({ command: put(), idempotency_key: 'key-a' }), claim('job_1'), deliver('job_1'), ack('job_1', 'att_1'), advance(2),
  answer('rq-1', 1, 'progress'), advance(3), event('rq-1', 1, 'awaiting-confirm', { data: 'synthetic detail' }), advance(1),
  answer('rq-1', 1, 'confirmed'), read('job_1'),
]));

write(LDIR, 'B-idempotent-create', lifecycle('B', 'Idempotent create, a conflicting reuse of the key, and reads scoped to the creator', [
  create({ command: rm(), idempotency_key: 'k1' }), create({ command: rm(), idempotency_key: 'k1' }),
  create({ command: rm('ctc_2'), idempotency_key: 'k1' }),
  create({ caller: 'cal_2', device: 'dev_2', command: rm(), idempotency_key: 'k1' }),
  read('job_1', 'cal_2'), read('job_x'), read('job_99'), list('cal_1'), list('cal_2'),
  create({ device: 'dev_2', command: rm() }), create({ command: { op: 'job.get', args: { target_job_number: 1 } } }),
]));

write(LDIR, 'C-crash-and-second-worker', lifecycle('C', 'A worker stores the signed bytes and delivers, then is gone; a second worker re-delivers the same bytes after the lease lapses', [
  create({ command: dm }), claim('job_1'), sign('job_1'), deliver('job_1'), deliver('job_1', W2), advance(31), claim('job_1', W2),
  deliver('job_1', W2), advance(30), claim('job_1', W2), deliver('job_1', W2), { step: 'restart' }, deliver('job_1', W2),
]));

write(LDIR, 'D-no-answer-unknown', lifecycle('D', 'No answer: identical re-delivery, the first read after 900 s of quiet and later reads every 300 s, unknown (never failed) at 3600 s from signing; and a device that lost the job', [
  create({ command: { op: 'packet.transmit', args: { packet_hex: '0a0b0c0d' } } }), claim('job_1'), deliver('job_1'), advance(61), claim('job_1'),
  deliver('job_1'), advance(339), claim('job_1'), deliver('job_1'), advance(501), claim('job_1'), deliver('job_1'), advance(300), claim('job_1'), deliver('job_1'), advance(2399), advance(1),
  answer('rq-1', 1, 'applied', { outcome: 'transmitted' }),
  create({ command: put('ctc_2') }), claim('job_2'), deliver('job_2'), advance(900), claim('job_2'), deliver('job_2'),
  refuse('rq-5', 2, 'failed', { error: 'unknown-job' }),
  create({ command: put('ctc_3') }), claim('job_3'), sign('job_3'), advance(20), deliver('job_3'), advance(3579), advance(1),
]));

write(LDIR, 'E-nothing-ran', lifecycle('E', 'What each device answer proves: refused ends the job, busy keeps the attempt, replay allows one new attempt above the mark, duplicate and a second replay read the job', [
  create({ command: put() }), claim('job_1'), deliver('job_1'), refuse('rq-1', 1, 'refused', { error: 'replay', mark: 5 }), deliver('job_1'),
  refuse('rq-1', 1, 'refused', { error: 'replay', mark: 5 }), answer('rq-2', 6, 'confirmed'),
  create({ command: put('ctc_2') }), claim('job_2'), deliver('job_2'), advance(61), claim('job_2'), deliver('job_2'),
  refuse('rq-3', 7, 'refused', { error: 'replay', mark: 7 }), deliver('job_2'), answer('rq-4', 7, 'confirmed'),
  create({ command: put('ctc_3') }), claim('job_3'), deliver('job_3'), refuse('rq-5', 8, 'refused', { error: 'replay', mark: 8 }), deliver('job_3'),
  refuse('rq-6', 9, 'refused', { error: 'replay', mark: 9 }), deliver('job_3'), answer('rq-7', 9, 'reverted'),
  create({ command: put('ctc_4') }), claim('job_4'), deliver('job_4'), refuse('rq-8', 10, 'invalid'),
  create({ command: put('ctc_5') }), claim('job_5'), deliver('job_5'), refuse('rq-9', 11, 'busy'), advance(61), claim('job_5'), deliver('job_5'),
  answer('rq-9', 11, 'accepted'), answer('rq-9', 11, 'confirmed'),
  create({ command: put('ctc_6') }), claim('job_6'), deliver('job_6'), refuse('rq-10', 12, 'busy', { error: 'job-open' }),
  create({ command: put('ctc_7') }), claim('job_7'), deliver('job_7'), refuse('rq-11', 13, 'failed', { error: 'duplicate' }), deliver('job_7'),
  answer('rq-12', 13, 'confirmed'),
  create({ command: put('ctc_8'), ttl_s: 100 }), claim('job_8'), deliver('job_8'), advance(101), refuse('rq-13', 14, 'refused', { error: 'replay', mark: 14 }),
  create({ command: put('ctc_9') }), claim('job_9'), deliver('job_9'), answer('rq-14', 15, 'unknown'),
  create({ command: put('ctc_10') }), claim('job_10'), deliver('job_10'), refuse('rq-15', 16, 'unknown-op'),
  create({ command: put('ctc_11') }), claim('job_11'), deliver('job_11'), refuse('rq-16', 17, 'unsupported-version'),
  create({ command: put('ctc_12') }), claim('job_12'), deliver('job_12'), answer('rq-17', 18, 'applied'),
]));

write(LDIR, 'F-cancel', lifecycle('F', 'Cancel before dispatch; after dispatch only once the device has acknowledged, in a cancellable state and with no other open request (a message never, a packet only while accepted); the outcome may still be succeeded', [
  create({ command: put() }), cancel('job_1'), claim('job_1'), cancel('job_1'),
  create({ command: put('ctc_2') }), claim('job_2'), deliver('job_2'), cancel('job_2'), deliver('job_2'), answer('rq-1', 1, 'accepted'), deliver('job_2'),
  cancel('job_2'), ack('job_2', 'ctl_1'), answer('rq-1', 1, 'confirmed'), cancel('job_2'),
  create({ command: put('ctc_3') }), claim('job_3'), deliver('job_3'), answer('rq-3', 3, 'accepted'), cancel('job_3'), deliver('job_3'),
  answer('rq-4', 4, 'cancelled'),
  create({ command: dm }), claim('job_4'), deliver('job_4'), answer('rq-5', 5, 'queued'), cancel('job_4'), deliver('job_4'), answer('rq-5', 5, 'transmitted'), answer('rq-5', 5, 'acked'),
  create({ command: put('ctc_5') }), claim('job_5'), deliver('job_5'), answer('rq-6', 6, 'accepted'),
  create({ command: put('ctc_6') }), claim('job_6'), deliver('job_6'), cancel('job_5'), deliver('job_5'), answer('rq-7', 7, 'confirmed'),
  deliver('job_5'), answer('rq-8', 8, 'cancelled'),
  create({ command: pkt }), claim('job_7'), deliver('job_7'), answer('rq-9', 9, 'accepted', { duty_held: true }), cancel('job_7'), deliver('job_7'),
  answer('rq-10', 10, 'cancelled'),
  create({ command: pkt }), claim('job_8'), deliver('job_8'), answer('rq-11', 11, 'progress'), cancel('job_8'), deliver('job_8'),
  answer('rq-11', 11, 'applied', { outcome: 'transmitted' }),
  create({ command: cfg }), claim('job_9'), deliver('job_9'), answer('rq-12', 12, 'awaiting-confirm'), cancel('job_9'), deliver('job_9'),
  answer('rq-13', 13, 'cancelled'),
]));

write(LDIR, 'G-authority', lifecycle('G', 'Authority re-checked before every delivery: refused before the first, re-delivery stops after, blocked flag, and events after the device left reach', [
  create({ command: put() }), claim('job_1'), authority({ caller: 'cal_1', device: 'dev_1', right: false }), deliver('job_1'),
  authority({ caller: 'cal_1', device: 'dev_1', right: true }),
  create({ command: put('ctc_2') }), claim('job_2'), deliver('job_2'), authority({ device: 'dev_1', member: false }), advance(61), claim('job_2'),
  deliver('job_2'), authority({ device: 'dev_1', member: true }), deliver('job_2'), advance(3600),
  create({ command: put('ctc_3') }), claim('job_3'), authority({ device: 'dev_1', blocked: true }), deliver('job_3'),
  create({ command: put('ctc_4') }), authority({ device: 'dev_1', blocked: false }),
  create({ command: put('ctc_4') }), claim('job_4'), deliver('job_4'), answer('rq-2', 2, 'progress'), authority({ device: 'dev_1', member: false }),
  event('rq-2', 2, 'awaiting-confirm', { data: 'after leaving reach' }),
]));

write(LDIR, 'H-forged-and-late', lifecycle('H', 'Results that are unsigned, from another device, or name the wrong request or job number are ignored and counted; late results never move a terminal job', [
  create({ command: put() }), claim('job_1'), deliver('job_1'),
  answer('rq-1', 1, 'confirmed', {}, null), answer('rq-1', 1, 'confirmed', {}, 'dev_2'), answer('rq-1', 99, 'confirmed'), answer('rq-9', 1, 'confirmed'), answer('rq-1', 1, 'acked'),
  answer('rq-1', 1, 'progress'), answer('rq-1', 1, 'confirmed'), event('rq-1', 1, 'progress'), answer('rq-1', 1, 'confirmed'),
]));

write(LDIR, 'I-message-status-read', lifecycle('I', 'A message is not a job: its status is read with message.get, never job.get; a found entry settles like any state, a not found one settles nothing; a time-out is not final; a channel message ends at transmitted', [
  create({ command: dm }), claim('job_1'), deliver('job_1'), advance(61), claim('job_1'), deliver('job_1'),
  refuse('rq-1', 1, 'failed', { error: 'duplicate' }), deliver('job_1'),
  answer('rq-2', 1, 'transmitted', { epoch: 3 }), answer('rq-1', 1, 'acked'),
  create({ command: dm }), claim('job_2'), deliver('job_2'), advance(900), claim('job_2'), deliver('job_2'),
  answer('rq-4', 2, 'unknown', { epoch: 4 }), advance(299), claim('job_2'), deliver('job_2'), advance(3600),
  create({ command: dm }), claim('job_3'), deliver('job_3'), answer('rq-5', 3, 'transmitted'), answer('rq-5', 3, 'timed-out'), answer('rq-5', 3, 'acked'),
  create({ command: dm }), claim('job_4'), deliver('job_4'), answer('rq-6', 4, 'transmitted'), answer('rq-6', 4, 'timed-out'), advance(3600),
  create({ command: chan }), claim('job_5'), deliver('job_5'), answer('rq-7', 5, 'transmitted'), answer('rq-7', 5, 'acked'),
]));

// ---- device dispatch ----
const DDIR = 'device-dispatch/v1';
const dispatchStep = (step, t, o = {}) => ({ step, t, ...o });
const authUpdate = { op: 'deployment.authority_update', args: { authority_set: '{"v":1,"deployment_id":"0123456789abcdef0123456789abcdef","authority_epoch":1,"authority_revision":2,"issued_at":1760000000,"members":[],"revoked":[]}', authority_set_sig: `${'A'.repeat(86)}==` } };
const depGet = { op: 'deployment.get', args: {} };
const record = (epoch, revision) => ({ state: 'provisioned', deployment_id: '0123456789abcdef0123456789abcdef', authority_epoch: epoch, authority_revision: revision });
const ures = (request_id, op, o = {}) => ({ signed_by: 'dev_1', request_id, op, status: 'ok', ...o });
const res = (request_id, job_number, state, o = {}) => ({ signed_by: 'dev_1', request_id, job_number, status: 'ok', state, ...o });
{
  const s = {
    start: START,
    attempts: [
      { request_id: 'rq-1', device: 'dev_1', role: 'companion', job_number: 1, command: dm },
      { request_id: 'rq-2', device: 'dev_1', role: 'companion', job_number: 2, command: { op: 'message.send', args: { kind: 'channel', target: 'chan_1', text: 'synthetic broadcast' } } },
      { request_id: 'rq-3', device: 'dev_1', role: 'companion', job_number: 3, command: put() },
      { request_id: 'rq-4', device: 'dev_1', role: 'companion', job_number: 4, command: pkt },
      { request_id: 'rq-5', device: 'dev_1', role: 'companion', job_number: null, command: authUpdate },
      { request_id: 'rq-6', device: 'dev_1', role: 'companion', job_number: null, command: depGet },
    ],
  };
  const steps = [
    dispatchStep('sign', 0, { request_id: 'rq-1' }), dispatchStep('sign', 0, { request_id: 'rq-2' }), dispatchStep('sign', 0, { request_id: 'rq-4' }),
    dispatchStep('transport_accept', 1, { request_id: 'rq-1' }), dispatchStep('transport_accept', 1, { request_id: 'rq-2' }),
    dispatchStep('transport_accept', 1, { request_id: 'rq-3' }),
    dispatchStep('result', 2, { result: res('rq-1', 1, 'queued') }), dispatchStep('result', 3, { result: res('rq-3', 3, 'confirmed') }),
    dispatchStep('result', 5, { result: res('rq-1', 1, 'duty-held') }),
    dispatchStep('result', 10, { result: res('rq-1', 1, 'transmitted', { rf_count: 1 }) }), dispatchStep('result', 11, { result: res('rq-2', 2, 'transmitted') }),
    dispatchStep('result', 12, { result: res('rq-1', 1, 'transmitted', { rf_count: 1 }) }), dispatchStep('result', 13, { result: res('rq-2', 2, 'acked') }),
    dispatchStep('result', 14, { result: res('rq-1', 1, 'timed-out') }), dispatchStep('result', 15, { result: res('rq-1', 1, 'acked') }),
    dispatchStep('result', 16, { result: res('rq-4', 4, 'accepted', { duty_held: true }) }), dispatchStep('result', 17, { result: res('rq-4', 4, 'queued') }),
    dispatchStep('result', 18, { result: res('rq-4', 4, 'applied', { outcome: 'transmitted' }) }),
    // An un-numbered request (section 1.1): matched by its request id and its op. A result of another op under the same id,
    // one that carries a job number and one signed by another device are ignored; the answer applies once, and the same
    // answer again is ignored.
    dispatchStep('sign', 19, { request_id: 'rq-5' }), dispatchStep('transport_accept', 20, { request_id: 'rq-5' }),
    dispatchStep('result', 21, { result: ures('rq-5', 'status.get', { state: 'accepted' }) }),
    dispatchStep('result', 22, { ill_formed: true, result: { ...ures('rq-5', 'deployment.authority_update'), job_number: 5 } }),
    dispatchStep('result', 23, { result: { ...ures('rq-5', 'deployment.authority_update'), signed_by: 'dev_2' } }),
    dispatchStep('result', 24, { result: ures('rq-5', 'deployment.authority_update') }),
    dispatchStep('result', 25, { result: ures('rq-5', 'deployment.authority_update') }),
    dispatchStep('result', 26, { result: ures('rq-5', 'deployment.authority_update', { status: 'refused', error: 'bad_authority_set' }) }),
    // The read of the device's record: an ok without the record is ignored, a busy leaves the request standing whatever
    // its code, and the record ends it.
    dispatchStep('sign', 27, { request_id: 'rq-6' }), dispatchStep('transport_accept', 28, { request_id: 'rq-6' }),
    dispatchStep('result', 29, { ill_formed: true, result: ures('rq-6', 'deployment.get') }),
    dispatchStep('result', 30, { ill_formed: true, result: ures('rq-6', 'deployment.get', { deployment: { state: 'provisioned' } }) }),
    dispatchStep('result', 31, { result: ures('rq-6', 'deployment.get', { status: 'busy', error: 'no-memory' }) }),
    dispatchStep('result', 32, { result: ures('rq-6', 'deployment.get', { deployment: record(1, 2) }) }),
    dispatchStep('result', 33, { result: ures('rq-6', 'deployment.get', { deployment: record(1, 1) }) }),
  ];
  const got = replayDispatch(s, steps);
  write(LDIR, 'J-abandon-after-busy', lifecycle('J', 'The abandon deadline after a busy: a job whose every delivery was answered busy ends refused; one delivery that may have left without an answer keeps it unknown', [
  create({ command: put('ctc_1') }), claim('job_1'), deliver('job_1'), refuse('rq-1', 1, 'busy'), advance(3599), advance(1),
  create({ command: put('ctc_2') }), claim('job_2'), deliver('job_2'), refuse('rq-2', 2, 'busy'), advance(61), claim('job_2'), deliver('job_2'), advance(3539),
  create({ command: put('ctc_3') }), claim('job_3'), deliver('job_3'), advance(61), claim('job_3'), deliver('job_3'), refuse('rq-3', 3, 'busy'), advance(3539),
  create({ command: put('ctc_4') }), claim('job_4'), deliver('job_4'), advance(900), claim('job_4'), deliver('job_4'), refuse('rq-5', 4, 'busy'), advance(2700),
]));

write(DDIR, 'I-dispositions', { fixture: 'I', title: 'Dispositions kept distinct: broker acceptance, duty hold, transmission, a native ACK on a direct message and never on a channel message', kind: 'dispatch', contract_version: CONTRACT_VERSION, setup: s, steps: steps.map((st, i) => ({ ...st, expect: got[i] })) });
}
{
  const cases = [
    { note: 'contact.put by a caller to a companion', by: 'caller', role: 'companion', command: put() },
    { note: 'contact.remove by a caller to a companion', by: 'caller', role: 'companion', command: rm() },
    { note: 'message.send, direct, by a caller to a companion', by: 'caller', role: 'companion', command: dm },
    { note: 'packet.transmit to a repeater', by: 'caller', role: 'repeater', command: { op: 'packet.transmit', args: { packet_hex: '0a0b0c0d' } } },
    { note: 'config.apply to a repeater', by: 'caller', role: 'repeater', command: { op: 'config.apply', args: { settings: { tx_power: 14, repeat: true } } } },
    { note: 'job.cancel signed by the Backend', by: 'backend', role: 'companion', command: { op: 'job.cancel', args: { target_job_number: 4 } } },
    { note: 'job.get signed by the Backend', by: 'backend', role: 'repeater', command: { op: 'job.get', args: { target_job_number: 4 } } },
    { note: 'message.get signed by the Backend', by: 'backend', role: 'companion', command: { op: 'message.get', args: { message: 'msg_4' } } },
    { note: 'message.get requested by a caller', by: 'caller', role: 'companion', command: { op: 'message.get', args: { message: 'msg_4' } } },
    { note: 'message.get for a repeater', by: 'backend', role: 'repeater', command: { op: 'message.get', args: { message: 'msg_4' } } },
    { note: 'an op the catalogue does not list', by: 'caller', role: 'companion', command: { op: 'device.erase', args: {} } },
    { note: 'job.get requested by a caller', by: 'caller', role: 'companion', command: { op: 'job.get', args: { target_job_number: 4 } } },
    { note: 'contact.put to a repeater: a known op for the wrong role', by: 'caller', role: 'repeater', command: put() },
    { note: 'message.send to a repeater', by: 'caller', role: 'repeater', command: dm },
    { note: 'contact.remove with no args', by: 'caller', role: 'companion', command: { op: 'contact.remove', args: {} } },
    { note: 'contact.remove with an extra arg', by: 'caller', role: 'companion', command: { op: 'contact.remove', args: { contact_ref: 'ctc_1', force: true } } },
    { note: 'contact.remove with no args key at all', by: 'caller', role: 'companion', command: { op: 'contact.remove' } },
    { note: 'a command with an extra top-level key', by: 'caller', role: 'companion', command: { op: 'contact.remove', args: { contact_ref: 'ctc_1' }, raw: 'x' } },
    { note: 'message.send with a kind outside the enum', by: 'caller', role: 'companion', command: { op: 'message.send', args: { kind: 'broadcast', target: 'ctc_2', text: 'x' } } },
    { note: 'packet.transmit with an odd number of hex digits', by: 'caller', role: 'repeater', command: { op: 'packet.transmit', args: { packet_hex: '0a0b0c0' } } },
    { note: 'config.apply with no settings', by: 'caller', role: 'repeater', command: { op: 'config.apply', args: { settings: {} } } },
    { note: 'an op that is not a string', by: 'caller', role: 'companion', command: { op: 7, args: {} } },
    { note: 'a command that is not an object', by: 'caller', role: 'companion', command: 'contact.put' },
    { note: 'job.cancel with job number 0, signed by the Backend', by: 'backend', role: 'companion', command: { op: 'job.cancel', args: { target_job_number: 0 } } },
    { note: 'device.reboot to a repeater', by: 'caller', role: 'repeater', command: { op: 'device.reboot', args: {} } },
    { note: 'status.get to a companion', by: 'caller', role: 'companion', command: { op: 'status.get', args: {} } },
    { note: 'link.reset to a repeater', by: 'caller', role: 'repeater', command: { op: 'link.reset', args: {} } },
    { note: 'deployment.authority_update signed by the Backend, a set and a signature', by: 'backend', role: 'companion', command: authUpdate },
    { note: 'deployment.authority_update with a rotation statement, to a repeater', by: 'backend', role: 'repeater', command: { op: 'deployment.authority_update', args: { ...authUpdate.args, rotations: [{ rotation: '{"v":1}', sig: `${'B'.repeat(86)}==` }] } } },
    { note: 'deployment.get by the Backend', by: 'backend', role: 'companion', command: depGet },
    { note: 'deployment.get to a repeater', by: 'backend', role: 'repeater', command: depGet },
    { note: 'deployment.get requested by a caller', by: 'caller', role: 'companion', command: depGet },
    { note: 'deployment.get with an argument', by: 'backend', role: 'companion', command: { op: 'deployment.get', args: { full: true } } },
    { note: 'deployment.authority_update requested by a caller', by: 'caller', role: 'companion', command: authUpdate },
    { note: 'deployment.authority_update with no set signature', by: 'backend', role: 'companion', command: { op: 'deployment.authority_update', args: { authority_set: authUpdate.args.authority_set } } },
    { note: 'deployment.authority_update with a job number', by: 'backend', role: 'companion', command: { op: 'deployment.authority_update', args: { ...authUpdate.args, job_number: 3 } } },
    { note: 'deployment.authority_update with more than 8 rotation statements', by: 'backend', role: 'companion', command: { op: 'deployment.authority_update', args: { ...authUpdate.args, rotations: Array.from({ length: 9 }, () => ({ rotation: '{"v":1}', sig: `${'B'.repeat(86)}==` })) } } },
    { note: 'rf.request for a gateway, signed by the Backend', by: 'backend', role: 'companion', command: { op: 'rf.request', args: { to: 'ab'.repeat(32), message: '{"synthetic":"signed request"}' } } },
    { note: 'rf.request asked for by a caller', by: 'caller', role: 'companion', command: { op: 'rf.request', args: { to: 'ab'.repeat(32), message: 'x' } } },
    { note: 'rf.request with a message over the radio limit of 1024 bytes', by: 'backend', role: 'companion', command: { op: 'rf.request', args: { to: 'ab'.repeat(32), message: 'x'.repeat(1025) } } },
  ];
  const got = replayCommands(cases);
  write(DDIR, 'J-typed-commands', { fixture: 'J', title: 'Typed commands: every catalogue op accepted, and invalid commands refused before anything is signed', kind: 'commands', contract_version: CONTRACT_VERSION, cases: cases.map((c, i) => ({ ...c, expect: got[i] })) });
}
{
  const gw = (kind, o = {}) => ({ kind, connected: kind === 'companion', capable: kind === 'companion', eligible: true, reachable: true, authorized: true, heard: false, ...o });
  const run = (note, message_kind, gateways, order, steps) => {
    const s = { start: START, message_kind, packet_fixed: true, window_s: 12, companion_timeout_s: 120, lifetime_s: 600, order, gateways };
    const got = replayOrigins(s, steps);
    return { note, setup: s, steps: steps.map((st, i) => ({ ...st, expect: got[i] })) };
  };
  const o = (step, t, x = {}) => ({ step, t, ...x });
  const rep3 = { comp: gw('companion'), rep_1: gw('repeater'), rep_2: gw('repeater'), rep_3: gw('repeater') };
  const runs = [
    run('The Companion first; no transmission within 120 s, so a Repeater; rounds continue until every eligible gateway has heard or transmitted the packet', 'direct', rep3,
      ['comp', 'rep_2', 'rep_1', 'rep_3'],
      [o('start', 0), o('result', 1, { gateway: 'comp', status: 'queued' }), o('result', 5, { gateway: 'comp', status: 'duty-held' }), o('tick', 119), o('tick', 120),
        o('result', 130, { gateway: 'rep_2', status: 'transmitted' }), o('heard', 135, { gateway: 'rep_1' }), o('tick', 141), o('tick', 142),
        o('result', 150, { gateway: 'rep_3', status: 'transmitted' }), o('tick', 162)]),
    run('The Companion transmits: the window opens and the next round picks a gateway; a native ACK stops scheduling and cancels only Repeater origins still dispatched; a refused cancel is retried for up to 300 s and then given up', 'direct', rep3,
      ['comp', 'rep_1', 'rep_2', 'rep_3'],
      [o('start', 0), o('result', 2, { gateway: 'comp', status: 'transmitted' }), o('tick', 13), o('tick', 14), o('result', 15, { gateway: 'rep_1', status: 'queued' }),
        o('native_ack', 16), o('cancel_result', 20, { gateway: 'rep_1', accepted: false }), o('cancel_result', 317, { gateway: 'rep_1', accepted: false }),
        o('result', 330, { gateway: 'rep_1', status: 'transmitted' }), o('tick', 340)]),
    run('The Companion is never cancelled; a Repeater whose cancel was accepted and which then reports transmitted counts as transmitted', 'direct', rep3,
      ['comp', 'rep_1', 'rep_2', 'rep_3'],
      [o('start', 0), o('result', 1, { gateway: 'comp', status: 'queued' }), o('tick', 120), o('result', 121, { gateway: 'rep_1', status: 'queued' }),
        o('native_ack', 125), o('cancel_result', 126, { gateway: 'rep_1', accepted: true }), o('result', 130, { gateway: 'rep_1', status: 'transmitted' }), o('result', 131, { gateway: 'comp', status: 'transmitted' })]),
    run('A Repeater that expires its own hold after 60 s reports expired, and the next round starts at once', 'channel',
      { comp: gw('companion', { connected: false }), rep_1: gw('repeater'), rep_2: gw('repeater') }, ['comp', 'rep_1', 'rep_2'],
      [o('start', 0), o('result', 1, { gateway: 'rep_1', status: 'queued' }), o('tick', 59), o('result', 61, { gateway: 'rep_1', status: 'expired' }), o('result', 70, { gateway: 'rep_2', status: 'transmitted' })]),
    run('A channel message: no Companion connected, so a Repeater; an ACK on a channel is ignored; an origin that is not an origin is ignored; a gateway no longer authorised is skipped', 'channel',
      { comp: gw('companion', { connected: false }), rep_1: gw('repeater'), rep_2: gw('repeater'), rep_3: gw('repeater') }, ['comp', 'rep_2', 'rep_1', 'rep_3'],
      [o('start', 0), o('result', 3, { gateway: 'rep_2', status: 'transmitted' }), o('native_ack', 5), o('authority', 8, { gateway: 'rep_1', authorized: false }),
        o('result', 9, { gateway: 'rep_9', status: 'transmitted' }), o('tick', 15)]),
    run('An origin that ends unknown, failed, refused or expired is not resent: the next round picks another origin, each gateway at most once, until none is left', 'direct',
      { ...rep3, rep_4: gw('repeater') }, ['comp', 'rep_1', 'rep_2', 'rep_3', 'rep_4'],
      [o('start', 0), o('result', 4, { gateway: 'comp', status: 'unknown' }), o('result', 6, { gateway: 'rep_1', status: 'failed' }),
        o('result', 8, { gateway: 'rep_2', status: 'refused' }), o('result', 9, { gateway: 'rep_3', status: 'expired' }), o('result', 10, { gateway: 'rep_3', status: 'transmitted' }),
        o('result', 11, { gateway: 'rep_4', status: 'transmitted' }), o('tick', 30)]),
    run('No eligible origin', 'direct', { comp: gw('companion', { capable: false }), rep_1: gw('repeater', { reachable: false }) }, ['comp', 'rep_1'], [o('start', 0), o('tick', 50)]),
    run('A send that never transmits ends with its lifetime of 600 s', 'channel', { rep_1: gw('repeater') }, ['rep_1'],
      [o('start', 0), o('result', 3, { gateway: 'rep_1', status: 'queued' }), o('tick', 599), o('tick', 600)]),
  ];
  write(DDIR, 'L-origins', { fixture: 'L', title: 'Origin rules for a multi-gateway send of a packet with fixed bytes', kind: 'origin', contract_version: CONTRACT_VERSION, runs });
}
{
  // Fixture M: routes. One synthetic fleet (flt_1) with a target Companion, gateways of every kind the eligibility rules
  // turn away, and Reader sessions that hold a link to the target or to something else. Each run starts from this world
  // and changes only what its scenario needs.
  const dev = (role, o = {}) => ({ fleet: 'flt_1', role, node_key: null, state: 'active', online: true, owner: 'acc_owner', assigned: null, ...o });
  const world = (o = {}) => ({
    start: START,
    deadlines_s: { ...DEADLINES_S },
    relay_budget_per_hour: 6,
    devices: {
      tgt_1: dev('companion', { node_key: 'nk_tgt_1', online: false, assigned: 'acc_user' }),
      gw_other: dev('companion', { fleet: 'flt_2', node_key: 'nk_other', owner: 'acc_stranger' }),
      rep_1: dev('repeater', { node_key: 'nk_rep_1' }),
      gw_revoked: dev('companion', { node_key: 'nk_revoked', state: 'revoked' }),
      gw_offline: dev('companion', { node_key: 'nk_offline', online: false }),
      gw_1: dev('companion', { node_key: 'nk_gw_1' }),
      gw_2: dev('companion', { node_key: 'nk_gw_2' }),
      ...o.devices,
    },
    readers: o.readers ?? [
      { session: 'rdr_stranger', account: 'acc_stranger', link_node_key: 'nk_tgt_1', online: true },
      { session: 'rdr_wrong_key', account: 'acc_user', link_node_key: 'nk_gw_1', online: true },
      { session: 'rdr_user', account: 'acc_user', link_node_key: 'nk_tgt_1', online: false },
    ],
    order: ['tgt_1', 'gw_other', 'rep_1', 'gw_revoked', 'gw_offline', 'gw_1', 'gw_2'],
    ...(o.budget ? { relay_budget_per_hour: o.budget } : {}),
  });
  const r = (step, t, x = {}) => ({ step, t, ...x });
  const reboot = { op: 'device.reboot', args: {} };
  const status = { op: 'status.get', args: {} };
  const create = (t, command, x = {}) => r('create', t, { device: 'tgt_1', command, ...x });
  const deliver = (t, job = 'job_1') => r('deliver', t, { job });
  const relay = (t, delivery, answer, x = {}) => r('relay_answer', t, { delivery, answer, ...x });
  const accept = (t, delivery) => r('transport_accept', t, { delivery });
  const from = (t, result, signed_by = 'tgt_1') => r('result', t, { result: { signed_by, ...result } });
  const ok = (request_id, job_number, state = 'applied') => ({ request_id, job_number, status: 'ok', state });
  const set = (t, device, s) => r('world', t, { device, set: s });
  const setReader = (t, reader, s) => r('world', t, { reader, set: s });
  const run = (note, setup, steps) => {
    const got = replayRoutes(setup, steps);
    return { note, setup, steps: steps.map((st, i) => ({ ...st, expect: got[i] })) };
  };
  const runs = [
    run('1. The target is online: the route is direct, even with a Reader bridge and gateways present', world({
      devices: { tgt_1: dev('companion', { node_key: 'nk_tgt_1', assigned: 'acc_user' }) },
      readers: [{ session: 'rdr_user', account: 'acc_user', link_node_key: 'nk_tgt_1', online: true }],
    }),
      [create(0, status), deliver(1), accept(2, 'dlv_1'), from(3, ok('rq-1', 1))]),
    run('2. The target is offline and a Reader session of its assigned user holds a link that proved its node key: the route is reader_bridge (a stranger\'s session and a session linked to another device are not)', world({
      readers: [
        { session: 'rdr_stranger', account: 'acc_stranger', link_node_key: 'nk_tgt_1', online: true },
        { session: 'rdr_wrong_key', account: 'acc_user', link_node_key: 'nk_gw_1', online: true },
        { session: 'rdr_user', account: 'acc_user', link_node_key: 'nk_tgt_1', online: true },
      ],
    }), [create(0, reboot), deliver(1), accept(2, 'dlv_1'), from(30, ok('rq-1', 1))]),
    run('3. No Reader bridge: lora_relay through the first eligible gateway of the seeded order, past the target itself, a gateway of another fleet, a Repeater, a revoked gateway and an offline one; the target\'s signed answer is applied', world(),
      [create(0, reboot), deliver(1), relay(2, 'dlv_1', 'relay_accepted'), from(29, ok('rq-1', 1))]),
    run('4. The caller names a gateway (via): it is used, not the first of the order; a named gateway of another fleet is refused ineligible and nothing is sent', world(),
      [create(0, reboot, { via: 'gw_2' }), deliver(1), relay(2, 'dlv_1', 'relay_accepted'), from(40, ok('rq-1', 1)),
        create(41, status, { via: 'gw_other' }), deliver(42, 'job_2'), create(43, status, { via: 'gw_revoked' }), deliver(44, 'job_3')]),
    run('5. A Repeater named as the gateway is refused ineligible while the relay roles are Companions only', world(),
      [create(0, reboot, { via: 'rep_1' }), deliver(1)]),
    run('6. An op that is not relayable is never offered a lora_relay route: refused not_relayable when a gateway is named, before anything is signed; no_route when only relays exist', world(),
      [create(0, { op: 'contact.put', args: { contact_ref: 'ctc_1', name: 'Synthetic One' } }, { via: 'gw_1' }),
        create(1, { op: 'message.send', args: { kind: 'direct', target: 'ctc_2', text: 'synthetic hello' } }), deliver(2, 'job_1'),
        setReader(3, 'rdr_user', { online: true }), deliver(4, 'job_1'), accept(5, 'dlv_1')]),
    run('7. relay_busy with wait_s: nothing was transmitted; another eligible gateway at once, and the busy gateway not asked again before its wait ends', world(),
      [create(0, reboot), deliver(1), relay(2, 'dlv_1', 'relay_busy', { wait_s: 30 }), deliver(3), relay(4, 'dlv_2', 'relay_busy', { wait_s: 30 }),
        deliver(31), deliver(32), relay(33, 'dlv_3', 'relay_accepted'), from(60, ok('rq-1', 1))]),
    run('8. relay_refused: the gateway did not take it, and another route is used at once; when the target comes online, direct', world(),
      [create(0, reboot), deliver(1), relay(2, 'dlv_1', 'relay_refused', { code: 'too-large' }), deliver(2), relay(3, 'dlv_2', 'relay_refused', { code: 'not-eligible' }),
        deliver(4), set(5, 'tgt_1', { online: true }), deliver(6), accept(7, 'dlv_3'), from(8, ok('rq-1', 1))]),
    run('9. No second route while a delivery is open, even when its gateway goes offline after taking it; after its deadline the identical bytes go over another route with the same request id and job number, and the target answers its stored result; the late answer over the first route changes nothing', world(),
      [create(0, reboot), deliver(0), relay(1, 'dlv_1', 'relay_accepted'), set(2, 'gw_1', { online: false }), deliver(60), setReader(61, 'rdr_user', { online: true }), deliver(62), deliver(119),
        deliver(120), accept(121, 'dlv_2'), from(122, ok('rq-1', 1)), from(130, ok('rq-1', 1))]),
    run('10. A reply signed by the gateway, not the target, is ignored and counted; so is one naming another job number; the target\'s own reply is applied', world(),
      [create(0, reboot), deliver(1), relay(2, 'dlv_1', 'relay_accepted'), from(20, ok('rq-1', 1), 'gw_1'), from(21, ok('rq-1', 2)), from(25, ok('rq-1', 1))]),
    run('11. A relay answer never ends the job and never sets device_answered: relay_accepted, then relay_refused on the next delivery after the deadline', world(),
      [create(0, status), deliver(0), relay(1, 'dlv_1', 'relay_accepted'), r('tick', 120), deliver(121), relay(122, 'dlv_2', 'relay_refused', { code: 'unknown-op' }), r('tick', 300)]),
    run('12. A gateway that left the fleet between two deliveries is not used; a gateway that went offline before it took a delivery settles it ineligible', world(),
      [create(0, reboot), deliver(1), relay(2, 'dlv_1', 'relay_busy', { wait_s: 10 }), set(5, 'gw_1', { fleet: 'flt_2' }), deliver(12), set(13, 'gw_2', { online: false }),
        deliver(14), set(15, 'gw_offline', { online: true }), deliver(16)]),
    run('13. The target answers refused with replay and a mark: the attempt ends as nothing ran, as on its own link', world({ devices: { tgt_1: dev('companion', { node_key: 'nk_tgt_1', assigned: 'acc_user' }) } }),
      [create(0, status), deliver(1), accept(2, 'dlv_1'), from(3, { request_id: 'rq-1', job_number: 1, status: 'refused', error: 'replay', mark: 9 })]),
    run('14. The hourly relay budget: a gateway that has carried its budget in the last hour is skipped for the next eligible one, and the delivery waits when none is left', world({ budget: 2 }),
      [create(0, reboot), deliver(0), relay(1, 'dlv_1', 'relay_busy', { wait_s: 5 }), deliver(6), relay(7, 'dlv_2', 'relay_busy', { wait_s: 1 }),
        deliver(8), relay(9, 'dlv_3', 'relay_busy', { wait_s: 1 }), deliver(10), relay(11, 'dlv_4', 'relay_busy', { wait_s: 1 }),
        deliver(12), deliver(3601), relay(3602, 'dlv_5', 'relay_accepted'), from(3630, ok('rq-1', 1))]),
    run('15. A relayed device.reboot whose reply is lost: its deadline passes with no answer, and its status read (job.get, signed by the Backend, with no job number of its own) goes over the same relay and is answered with the job\'s state', world(),
      [create(0, reboot), deliver(0), relay(1, 'dlv_1', 'relay_accepted'), r('tick', 120),
        create(121, { op: 'job.get', args: { target_job_number: 1 } }, { by: 'backend' }), deliver(121, 'job_2'), relay(122, 'dlv_2', 'relay_accepted'),
        from(150, ok('rq-2', 1))]),
  ];
  write(DDIR, 'M-routes', { fixture: 'M', title: 'Routes: direct, a Reader bridge and a LoRa relay through a gateway of the same fleet; eligibility at each delivery, relay answers that are never device results, no second route while a delivery is open', kind: 'route', contract_version: CONTRACT_VERSION, runs });
}
