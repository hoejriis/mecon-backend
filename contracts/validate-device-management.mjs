// Validates the Device Management API contract (contracts/device-management/v1): the OpenAPI document and its schemas, the
// profile against its schema and the reference, the per-role allowlist against the rules that keep a permission from widening,
// the fixtures against the schema of the answer they illustrate and against the body a case produces, the case files against
// their schema, and a replay of every case against the reference model of device-management-reference.mjs. A case that could
// prove nothing is refused: a request with no expectation, a case that ends on an action, a case citing no rule or one that does
// not exist. After every step of every case the reference's invariants are checked (a job only moves along the moves of the job
// lifecycle, is delivered once and only by its owner, lives at most seven days; one update is open on a device and a succeeded
// update left the device on its version; nobody has more than five devices; nothing a device reported is in the audit, an event
// or a preview). Every rule, every error code, every operation, every declared status, every job state, every update phase,
// every outcome reason, every audit action, every lifecycle state and every lifecycle operation must be asserted by a case;
// after every step a device that is not removed is in exactly one fleet, and one whose credentials are revoked is never acted on
// as live; a console line is kept only until it is sent, and no subscription to a live log outlives its lease or passes a line
// to anyone but a Fleet Owner; and no job, console answer or live log carries a secret, a message text or a packet the Backend
// holds. Called from validate.mjs.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  Backend, mergeWorld, CONTRACT_VERSION, MEMBERSHIP, MEMBERSHIPS, PRINCIPALS, OPERATIONS, SYSTEM_OPERATIONS, JOB_STATES, TERMINAL, TRANSITIONS, OUTCOME_REASONS, JOB_OPERATIONS, UPDATE_METHODS, UPDATE_PHASES, UPDATE_FINAL_PHASES, CANCELLABLE_PHASES, ENROLMENT_STATES,
  FEATURES, FEATURE_STATES, AUDIT_ACTIONS, ERRORS, PREVIEW_TTL_S, JOB_TTL_S, ENROLMENT_TTL_S, READ_TTL_S, ABANDON_S, MAX_DEVICES_PER_USER, MAX_OPEN_READS, LOG_LINES_DEFAULT, LOG_LINES_MAX, PROVISION_MAX_BYTES,
  INVENTORY_LIMIT_DEFAULT, INVENTORY_LIMIT_MAX, CAPABILITIES_MAX, FLEET_OPERATIONS, STEP_KINDS, ISSUED_STEP_KINDS, BROKER_PROFILE_KEYS, STEP_MEMBERS, SECRET_STEP_FIELDS, CA_MAX_CHARS, provisioningProblems, CONFIG_KEYS, CONFIG_KINDS, CONFIG_CHANGES_MAX, CONFIG_VALIDITY, CONFIG_OUTCOMES, REBOOT_PHASES, REBOOT_CAPABILITY,
  LIFECYCLE_OPERATIONS, LIFECYCLE_STATES, LIFECYCLE_ACTIONS, PREVIEW_OPERATIONS,
  CONSOLE_CAPABILITY, CONSOLE_LINE_MAX_BYTES, CONSOLE_REPLY_MAX_BYTES, CONSOLE_OUTPUT_LINES_MAX, CONSOLE_TTL_S, CONSOLE_CLASSES, CONSOLE_STATUSES, CONSOLE_OUTCOMES,
  LOGTAIL_CAPABILITY, LOGTAIL_LEASE_S, LOGTAIL_MAX_PER_DEVICE, LOGTAIL_MAX_PER_CALLER, LOGTAIL_BUFFER, LOG_EVENTS, LOG_CALLERS, LOGTAIL_END_REASONS,
  DEBUG_CAPABILITY, WIFI_SCAN_CAPABILITY, DEBUG_OPERATIONS, DEBUG_LEASE_S, DEBUG_MAX_PER_DEVICE, DEBUG_MAX_PER_CALLER, DEBUG_BUFFER, DEBUG_END_REASONS, DEBUG_BOOTS, DEBUG_RING_PAGE, WIFI_SCAN_PAGE, WIFI_SCAN_MAX, WIFI_AUTH, DEBUG_REFUSALS, DEBUG_TAIL_ACTIONS, DEBUG_READ_ACTIONS,
  FLEET_CHANGES, HEALTH_EVERY_MIN_S, HEALTH_EVERY_DEFAULT_S, HEALTH_GRACE_S, PRESENCE_STATES, PRESENCE_BLUETOOTH,
  CONTEST_OPERATIONS, CONTEST_OUTCOMES, OFFER_OPERATIONS, OFFER_STATES, OFFER_TTL_DEFAULT_S, OFFER_TTL_MIN_S, OFFER_TTL_MAX_S, OFFER_ACTIONS, OFFER_CLOSED, ACCEPT_REFUSALS,
} from './device-management-reference.mjs';
import { majorOf, pinnedVersion } from './validate-common.mjs';

const DIR = 'device-management/v1';
/** True when `want` is contained in `have`: objects by key, arrays by length and element, scalars exactly. */
export function subset(want, have) {
  if (want === null || typeof want !== 'object') return want === have;
  if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length && want.every((w, i) => subset(w, have[i]));
  return have !== null && typeof have === 'object' && Object.entries(want).every(([k, v]) => subset(v, have[k]));
}
/** A body with every id, the confirmation token and the address asked about replaced, so that two answers can be compared for what they say. */
const MASKED = /(^|_)id$|^confirm_token$|^offered_to$|^offer_address$/;
const maskIds = (v) => (Array.isArray(v) ? v.map(maskIds) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, MASKED.test(k) ? '<masked>' : maskIds(x)])) : v);
const OPERATION = { capabilities: 'getCapabilities', device: 'getDevice', releases: 'listReleases', enrol: 'createEnrolment', bind: 'bindEnrolment', confirm: 'confirmEnrolment', preview: 'previewOperation', apply: 'applyPreview', read: 'startRead', job: 'getJob', jobs: 'listJobs', cancel: 'cancelJob', audit: 'readAudit', fleets: 'listFleets', inventory: 'listFleetDevices', configuration: 'getConfiguration', subscribe: 'subscribeLogTail', renew: 'renewLogTail', unsubscribe: 'endLogTail', tail: 'readLogTail', console: 'sendConsoleLine', enrolment: 'getEnrolment', enrolments: 'listEnrolments', accounts: 'listFleetAccounts', offers: 'listDeviceAssignmentOffers', contests: 'listContests', resolve: 'resolveContest', fleet_preview: 'previewFleetOperation', debug_subscribe: 'subscribeDebugTail', debug_renew: 'renewDebugTail', debug_end: 'endDebugTail', debug_tail: 'readDebugTail', debug_ring: 'readDebugRing', wifi_scan: 'readWifiScan' };
const OK_SCHEMA = { getCapabilities: 'Capabilities', getDevice: 'DeviceView', listReleases: 'ReleaseList', createEnrolment: 'EnrolmentResult', bindEnrolment: 'BindResult', confirmEnrolment: 'EnrolmentResult', previewOperation: 'Preview', applyPreview: 'AppliedChange', previewFleetOperation: 'FleetPreview', startRead: 'ReadResult', getJob: 'Job', listJobs: 'JobList', cancelJob: 'Job', readAudit: 'AuditPage', listFleets: 'FleetList', listFleetDevices: 'InventoryPage', getConfiguration: 'Configuration', subscribeLogTail: 'LogTailSubscription', renewLogTail: 'LogTailSubscription', endLogTail: 'LogTailSubscription', readLogTail: 'LogTailBatch', sendConsoleLine: 'ConsoleResult', getEnrolment: 'EnrolmentState', listEnrolments: 'EnrolmentList', listFleetAccounts: 'AccountList', listDeviceAssignmentOffers: 'DeviceAssignmentOfferList', listContests: 'ContestList', resolveContest: 'ResolveContestResult', subscribeDebugTail: 'DebugTailSubscription', renewDebugTail: 'DebugTailSubscription', endDebugTail: 'DebugTailSubscription', readDebugTail: 'DebugBatch', readDebugRing: 'DebugRingPage', readWifiScan: 'WifiScanPage' };
const REQUEST_SCHEMA = { createEnrolment: 'CreateEnrolmentRequest', bindEnrolment: 'BindRequest', confirmEnrolment: 'ConfirmRequest', previewOperation: 'PreviewRequest', applyPreview: 'ApplyRequest', startRead: 'StartReadRequest', sendConsoleLine: 'ConsoleRequest', resolveContest: 'ResolveContestRequest', previewFleetOperation: 'FleetPreviewRequest', readDebugRing: 'DebugRingRequest', readWifiScan: 'WifiScanRequest' };
const WORLD_ACTIONS = new Set(['tick', 'world', 'deliver', 'event', 'hello', 'sweep', 'sync', 'peek']);

const HOST_OK = /(^|\.)(example\.org|example|test|invalid)$/;
// The private names are written in pieces so that this file carries none of them; a name here would be a leak of its own.
const j = (...parts) => parts.join('');
const PRIVATE_NAMES = new RegExp([j('dei', 'mos'), j('net', 'cup'), j('mecon', '\\.cloud'), j('hoe', 'jriis'), j('v3', 'test'), j('v4', 'test'), j('wio', 'test'), j('bil', 'bo'), j('\\be', 'dc\\b'), j('no', 'madic'), j('\\bos', 'lo\\b'), j('aar', 'hus'), j('\\/Us', 'ers\\/'), j('\\bF', '[12]\\b')].join('|'), 'i');
const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  if (PRIVATE_NAMES.test(text)) fail(`${name}: contains a private name`);
  for (const m of text.matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi)) {
    const h = m[0].toLowerCase();
    if (/^\d+(\.\d+)+$/.test(h) || /^[a-z0-9-]+\.(json|mjs|md|yaml|yml)$/.test(h)) continue;
    if (/\.(com|cloud|dk|net|org|io|lan|local|app|dev|eu|me|info|biz|co)$/.test(h) && !HOST_OK.test(h)) fail(`${name}: contains a host name that is not reserved: ${h}`);
  }
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
};

/** Whether a Backend that declares `membership` (`parameters.membership`) meets what a case `requires`: a case that requires nothing runs for every kind. */
export function meetsRequires(c, membership = MEMBERSHIP) {
  return c.requires?.membership === undefined || c.requires.membership === membership;
}

/** Replays one case against a fresh reference; returns the mismatch messages. `seen` collects what the case asserted. The reference is run as the kind of Backend `ctx.membership` names (`recorded` when absent). */
export function replayCase(c, ctx) {
  const { baseWorld, check, seen, planted } = ctx;
  const errors = [];
  const merged = mergeWorld(baseWorld, c.setup ?? {});
  const peers = Object.fromEntries((merged.peers ?? ['peer-a']).map((n) => [n, new Backend({ ...merged, instance: n, membership: ctx.membership ?? MEMBERSHIP, version: ctx.doc.info.version })]));
  let d;
  const vars = {};
  const bodies = [];
  const at = (i, s) => `${c.id} step ${i + 1} (${s.do})`;
  const val = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.id : v);
  const token = (v) => (typeof v === 'string' && v.startsWith('$') ? vars[v.slice(1)]?.token : v);
  const noteJob = (job) => {
    if (!job) return;
    seen.states.add(job.state);
    if (job.outcome) seen.reasons.add(job.outcome.reason);
    if (job.update) seen.phases.add(job.update.phase);
    if (job.progress) seen.phases.add(job.progress.phase);
    for (const ch of job.config?.changes ?? []) seen.outcomes.add(ch.outcome);
    if (job.reboot) seen.reboot.add(job.reboot.phase);
    if (job.console) seen.console.add(job.console.outcome);
  };
  c.steps.forEach((st, i) => {
    const where = at(i, st);
    let r;
    let op;
    d = peers[st.peer ?? 'peer-a'];
    if (!d) { errors.push(`${where}: peer ${st.peer} is not in the case`); return; }
    switch (st.do) {
      case 'capabilities': op = 'getCapabilities'; r = d.capabilities(st.actor, { device_id: st.device }); break;
      case 'device': op = 'getDevice'; r = d.getDevice(st.actor, st.device); break;
      case 'releases': op = 'listReleases'; r = d.listReleases(st.actor, { device_id: st.device }); break;
      case 'enrol': op = 'createEnrolment'; r = d.createEnrolment(st.actor, st.fleet, st.body, { idempotency_key: st.idem }); break;
      case 'enrolments': op = 'listEnrolments'; r = d.listEnrolments(st.actor); break;
      case 'enrolment': op = 'getEnrolment'; r = d.getEnrolment(st.actor, st.enrolment); break;
      case 'accounts': op = 'listFleetAccounts'; r = d.listFleetAccounts(st.actor, st.fleet); break;
      case 'contests': op = 'listContests'; r = d.listContests(st.actor); break;
      case 'resolve': op = 'resolveContest'; r = d.resolveContest(st.actor, st.contest, st.body, { idempotency_key: st.idem }); break;
      case 'offers': op = 'listDeviceAssignmentOffers'; r = d.listDeviceAssignmentOffers(st.actor, st.device); break;
      case 'bind': op = 'bindEnrolment'; r = d.bindEnrolment(st.actor, st.enrolment, st.body); break;
      case 'confirm': op = 'confirmEnrolment'; r = d.confirmEnrolment(st.actor, st.enrolment, st.body); break;
      case 'preview': op = 'previewOperation'; r = d.previewOperation(st.actor, st.device, st.body); if (st.as && r.body) vars[st.as] = { id: r.body.preview_id, token: r.body.confirm_token }; break;
      case 'fleet_preview': op = 'previewFleetOperation'; r = d.previewFleetOperation(st.actor, st.fleet, st.body); if (st.as && r.body) vars[st.as] = { id: r.body.preview_id, token: r.body.confirm_token }; break;
      case 'apply': op = 'applyPreview'; r = d.applyPreview(st.actor, val(st.preview), { idempotency_key: st.idem, confirm_token: token(st.confirm) }); break;
      case 'read': op = 'startRead'; r = d.startRead(st.actor, st.device, st.body, { idempotency_key: st.idem }); break;
      case 'job': op = 'getJob'; r = d.getJob(st.actor, st.job); break;
      case 'jobs': op = 'listJobs'; r = d.listJobs(st.actor, { device_id: st.device }); break;
      case 'cancel': op = 'cancelJob'; r = d.cancelJob(st.actor, st.job); break;
      case 'audit': op = 'readAudit'; r = d.readAudit(st.actor, { device_id: st.device, fleet_id: st.fleet, after: st.after }); break;
      case 'fleets': op = 'listFleets'; r = d.listFleets(st.actor); break;
      case 'configuration': op = 'getConfiguration'; r = d.getConfiguration(st.actor, st.device); break;
      case 'console': op = 'sendConsoleLine'; r = d.runConsole(st.actor, st.device, st.body, { idempotency_key: st.idem }); break;
      case 'subscribe': op = 'subscribeLogTail'; r = d.subscribeLogTail(st.actor, st.device); break;
      case 'renew': op = 'renewLogTail'; r = d.renewLogTail(st.actor, st.subscription); break;
      case 'unsubscribe': op = 'endLogTail'; r = d.endLogTail(st.actor, st.subscription); break;
      case 'tail': op = 'readLogTail'; r = d.readLogTail(st.actor, st.subscription, { after: st.after }); break;
      case 'debug_subscribe': op = 'subscribeDebugTail'; r = d.subscribeDebugTail(st.actor, st.device); break;
      case 'debug_renew': op = 'renewDebugTail'; r = d.renewDebugTail(st.actor, st.subscription); break;
      case 'debug_end': op = 'endDebugTail'; r = d.endDebugTail(st.actor, st.subscription); break;
      case 'debug_tail': op = 'readDebugTail'; r = d.readDebugTail(st.actor, st.subscription, { after: st.after }); break;
      case 'debug_ring': op = 'readDebugRing'; r = d.readDebugRing(st.actor, st.device, st.body); break;
      case 'wifi_scan': op = 'readWifiScan'; r = d.readWifiScan(st.actor, st.device, st.body); break;
      case 'inventory': op = 'listFleetDevices'; r = d.listFleetDevices(st.actor, st.fleet, { cursor: val(st.cursor), limit: st.limit }); if (st.as && r.body) vars[st.as] = { id: r.body.next_cursor ?? undefined }; break;
      case 'tick': for (const p of Object.values(peers)) p.now += st.seconds; break;
      case 'sweep': { const got = d.sweepJobs(); if (!st.expect) errors.push(`${where}: a sweep that asserts nothing`); else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`); break; }
      case 'sync': {
        const from = peers[st.from];
        const to = peers[st.to];
        if (!from || !to) { errors.push(`${where}: unknown peer`); break; }
        const got = from.events.map((ev) => to.receive(ev));
        const sync = { delivered: got.filter((x) => x.received).length, applied: got.filter((x) => x.applied).length };
        if (st.expect && !subset(st.expect, sync)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(sync)}`);
        break;
      }
      case 'deliver': {
        const got = d.deliver(st.job);
        if (!st.expect) errors.push(`${where}: a delivery that asserts nothing`);
        else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
        else if (got.reason) seen.deliveries.add(got.reason);
        break;
      }
      case 'event': {
        const got = d.deviceEvent(st.job, st.ev);
        if (!st.expect) errors.push(`${where}: an event that asserts nothing`);
        else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
        else { if (got.reason) seen.ignored.add(got.reason); seen.events.add(st.ev.kind); }
        break;
      }
      case 'hello': d.deviceHello(st.device, { firmware_version: st.version, boot: st.boot }); break;
      case 'world': {
        if (st.op === 'fleet') Object.assign(d.fleets[st.fleet], st.set);
        else if (st.op === 'device') { Object.assign(d.devices[st.device], st.set); d.bump(st.device); } else if (st.op === 'user') Object.assign(d.users[st.user], st.set);
        else if (st.op === 'route') Object.assign(d.devices[st.device], st.set); else if (st.op === 'release') Object.assign(d.releases[st.release], st.set); else if (st.op === 'audit') d.auditDown = st.down === true;
        else if (st.op === 'catalogue') d.catalogueDown = st.down === true;
        else if (st.op === 'report') d.deviceReport(st.device, st.config);
        else if (st.op === 'presence' || st.op === 'health') {
          // the device's own word about its connection, or a health check received on the fleet management channel
          const got = st.op === 'presence' ? d.devicePresence(st.device, st.set) : d.healthReceived(st.device, st.set);
          if (!st.expect) errors.push(`${where}: a word of a device (${st.op}) that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
        }
        else if (st.op === 'log') {
          const got = d.deviceLog(st.device, st.ev, st.stream);
          if (!st.expect) errors.push(`${where}: a log line that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
          else if (got.withheld) seen.logWithheld.add(got.withheld);
        }
        else if (st.op === 'debug') {
          const got = d.deviceDebug(st.device, st.ev);
          if (!st.expect) errors.push(`${where}: a debug entry that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
          else if (got.withheld) seen.debugWithheld.add(got.withheld);
        }
        else if (st.op === 'account-disabled') {
          const got = d.accountDisabled(st.user, { revocation_id: st.revocation });
          if (!st.expect) errors.push(`${where}: an account disabled that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
          else seen.triggers.add('account_disabled');
        } else if (st.op === 'member-removed') {
          // the settings and fleet scopes contract removed the account from the fleet: its pending offers of the fleet's devices are withdrawn
          const got = d.memberRemoved(st.user, st.fleet);
          if (!st.expect) errors.push(`${where}: a removal from a fleet that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: a removal from a fleet expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
          else seen.triggers.add('member_removed');
        } else if (st.op === 'offer-answered') {
          // the answer of the account offered the device, made on the Reader API: an accept or a decline, and what it was refused with
          const got = d.answerOffer(st.offer, st.user, st.answer);
          if (!st.expect) errors.push(`${where}: an answer to an offer that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
          else { seen.answers.add(`${st.answer}:${got.refused ?? 'ok'}`); if (got.refused) seen.acceptRefusals.add(got.refused); }
        } else if (st.op === 'invitation-activated') {
          // the identity module's: the person opened the invitation an offer to an address was made with, and its account is made
          const got = d.activateInvitation(st.address, st.user);
          if (!st.expect) errors.push(`${where}: an invitation activated that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
          else seen.triggers.add(got.activated ? 'invitation_activated' : `invitation_refused:${got.refused}`);
        } else if (st.op === 'retire-pending' || st.op === 'assign-pending' || st.op === 'connect') {
          const got = st.op === 'connect' ? d.deviceConnected(st.device) : st.op === 'assign-pending' ? d.assignPending() : d.retirePending();
          if (!st.expect) errors.push(`${where}: a ${st.op} that asserts nothing`);
          else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);
        } else errors.push(`${where}: unknown world action ${st.op}`);
        break;
      }
      case 'peek': {
        const list = { events: d.events, jobs: d.jobs, audit: d.audit, previews: [...d.previews.values()], invitations: d.invitationLog }[st.what];
        if (!list) { errors.push(`${where}: unknown peek ${st.what}`); break; }
        const e = st.expect ?? {};
        if (e.count !== undefined && list.length !== e.count) errors.push(`${where}: ${list.length} ${st.what}, expected ${e.count}`);
        (e.items ?? []).forEach((want, k) => { if (!subset(want, list[k])) errors.push(`${where}: ${st.what}[${k}] is ${JSON.stringify(list[k])}, expected ${JSON.stringify(want)}`); });
        seen.peeks.add(st.what);
        break;
      }
      default: errors.push(`${where}: unknown step`);
    }
    if (WORLD_ACTIONS.has(st.do)) {
      if (st.do === 'peek' && !st.expect) errors.push(`${where}: a peek that asserts nothing`);
    } else {
      const e = st.expect;
      if (!e) { errors.push(`${where}: a request with no expectation`); return; }
      if (!ctx.ops[op]) { errors.push(`${where}: operation ${op} is not in the document`); return; }
      seen.ops.add(op);
      if (!ctx.ops[op].statuses.includes(r.status)) errors.push(`${where}: status ${r.status} is not declared for ${op}`);
      else seen.statuses.add(`${op}:${r.status}`);
      if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);
      if (r.error) {
        if (!check.Error(r.error)) errors.push(`${where}: error body: ${JSON.stringify(check.Error.errors)}`);
        if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);
        else seen.codes.add(e.code);
        if (r.error.code === 'device_refused') seen.debugRefused.add(r.error.message);
        if (e.retryable !== undefined && e.retryable !== r.error.retryable) errors.push(`${where}: retryable ${r.error.retryable}`);
        if (e.message !== undefined && e.message !== r.error.message) errors.push(`${where}: message ${JSON.stringify(r.error.message)}, expected ${JSON.stringify(e.message)}`);
      } else {
        if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);
        const schema = check[OK_SCHEMA[op]];
        if (!schema(r.body)) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}: ${JSON.stringify(schema.errors)}`);
        if (e.body && !subset(e.body, r.body)) errors.push(`${where}: expected ${JSON.stringify(e.body)}, got ${JSON.stringify(r.body)}`);
        if (e.device_ids && JSON.stringify([...e.device_ids].sort()) !== JSON.stringify(r.body.devices.map((x) => x.device_id).sort())) errors.push(`${where}: devices ${JSON.stringify(r.body.devices.map((x) => x.device_id))}, expected ${JSON.stringify(e.device_ids)}`);
        for (const [k, want] of Object.entries(e.devices ?? {})) { const got = r.body.devices.find((x) => x.device_id === k); if (!got || !subset(want, got)) errors.push(`${where}: device ${k} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); }
        for (const [k, want] of Object.entries(e.features ?? {})) { const got = r.body.features.find((x) => x.name === k); if (!got || !subset(want, got)) errors.push(`${where}: feature ${k} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); }
        if (op === 'getCapabilities') for (const f of r.body.features) seen.featureStates.add(f.state);
        if (op === 'getCapabilities') for (const x of r.body.devices) for (const o of x.operations) seen.availability.add(o.availability);
        if (op === 'readAudit') for (const x of r.body.entries) { if (!check.AuditStandalone(x)) errors.push(`${where}: audit entry does not match schemas/audit-entry.schema.json`); seen.actions.add(x.action); }
        for (const job of [r.body.job, r.body.state && r.body.operation ? r.body : null, ...(r.body.jobs ?? [])]) noteJob(job);
        if (op === 'previewOperation') for (const ch of r.body.change?.changes ?? []) seen.validity.add(ch.validity);
        // what the device views showed of presence and of the last health check; and each interval a fleet was shown with
        for (const v of [op === 'getDevice' ? r.body : null, ...(op === 'listFleetDevices' ? r.body.items : [])]) if (v) { seen.presence.add(v.presence.state); seen.health.add(v.health === null ? 'null' : v.health.overdue ? 'overdue' : 'fresh'); }
        if (op === 'listFleets') for (const f of r.body.items) seen.policies.add(f.health_policy?.every_s);
        for (const v of [op === 'getDevice' ? r.body : null, ...(op === 'listFleetDevices' ? r.body.items : [])]) if (v) seen.lifecycle.add(v.lifecycle);
        // a version that was not reported is null and is not said to be reported
        for (const v of [op === 'getDevice' ? r.body : null, ...(op === 'listFleetDevices' ? r.body.items : [])]) if (v) { if (v.firmware_version === null && v.reported.includes('firmware_version')) errors.push(`${where}: ${v.device_id} reports no version and lists firmware_version as reported`); if (v.firmware_version === null) seen.noVersion = true; }
        if (op === 'readLogTail') for (const ev of r.body.events) { if (!check.LogTailEvent(ev)) errors.push(`${where}: a stream event does not match LogTailEvent: ${JSON.stringify(ev)}`); if (ev.kind === 'ended') seen.tailEnds.add(ev.reason); if (ev.line?.redacted) seen.logRedacted = true; }
        if (op === 'readDebugTail') for (const ev of r.body.events) { if (!check.DebugEvent(ev)) errors.push(`${where}: a stream event does not match DebugEvent: ${JSON.stringify(ev)}`); if (ev.kind === 'ended') seen.debugEnds.add(ev.reason); }
        for (const x of [r.body.offer, ...(op === 'listDeviceAssignmentOffers' ? r.body.items : [])]) if (x) seen.offerStates.add(x.state);
        if (op === 'applyPreview' && LIFECYCLE_OPERATIONS.includes(d.previews.get(r.body.preview_id)?.operation)) seen.lifecycleApplied.add(d.previews.get(r.body.preview_id).operation);
      }
      if (op === 'getCapabilities' && !r.error && r.body.contract !== `mecon-device-management/${ctx.doc.info.version}`) errors.push(`${where}: the answer names ${r.body.contract}, the document is ${ctx.doc.info.version}`);
      if (e.fixture) ctx.fixtures[e.fixture] = undrafted(r.error ?? r.body);
      bodies[i] = r.body;
      // the same answer but for the ids, the confirmation token and the address that were asked about: the answer for an address with an account and for one with none
      if (e.same_shape_as !== undefined && JSON.stringify(maskIds(r.body)) !== JSON.stringify(maskIds(bodies[e.same_shape_as - 1]))) errors.push(`${where}: the answer is not the answer of step ${e.same_shape_as} but for its ids and its address`);
      if (e.same_body_as !== undefined && JSON.stringify(r.body) !== JSON.stringify(bodies[e.same_body_as - 1])) errors.push(`${where}: the answer is not byte for byte the answer of step ${e.same_body_as}`);
      // Every provisioning a bind hands out is the exact text of its object, names the node key the device presented, and fits the device.
      if (op === 'bindEnrolment' && r.status === 200) {
        const p = r.body.provisioning;
        let parsed = null;
        try { parsed = JSON.parse(p.deployment_text); } catch { /* reported below */ }
        if (JSON.stringify(parsed) !== JSON.stringify(p.deployment) || p.deployment_text !== JSON.stringify(p.deployment)) errors.push(`${where}: deployment_text is not the exact text of deployment`);
        if (p.deployment.node_public_key !== st.body.device.node_key) errors.push(`${where}: the provisioning names another node key than the device presented`);
        if (Buffer.byteLength(p.deployment_text, 'utf8') > PROVISION_MAX_BYTES) errors.push(`${where}: the provisioning is larger than ${PROVISION_MAX_BYTES} bytes`);
        // The steps are the firmware's typed requests in order, the Backend issues no Wi-Fi step, and broker_roles name only profiles the steps wrote.
        for (const m of provisioningProblems(p, st.body.device.capabilities)) errors.push(`${where}: ${m}`);
        for (const sx of p.before) seen.stepKinds.add(sx.kind);
      }
      // A read of an enrolment carries no binding nonce but its own, to its enrolee while it is open; a list of a fleet's accounts carries an id and a display name only.
      if (op === 'getEnrolment' && r.status === 200) for (const m of d.enrolmentReadProblems(st.actor, r.body)) errors.push(`${where}: ${m}`);
      // A list of enrolments carries no nonce at all, and is what a read of each enrolment answers the same caller, no more and no less.
      if (op === 'listEnrolments' && r.status === 200) for (const m of d.enrolmentListProblems(st.actor, r.body)) errors.push(`${where}: ${m}`);
      if (op === 'listFleetAccounts' && r.status === 200) for (const m of d.accountsProblems(st.fleet, r.body)) errors.push(`${where}: ${m}`);
      // A replay of a create is 200 and no first answer is; a replay names the first enrolment.
      if (op === 'createEnrolment' && r.status === 200 && !r.body.enrolment_id) errors.push(`${where}: a replay that names no enrolment`);
      // No list of fleets or inventory ever carries a key, a secret, a location or a message text of the world, a fleet the caller does not own, or a device of another fleet.
      if (op === 'listFleets' && r.status === 200) for (const m of d.fleetListProblems(st.actor, r.body)) errors.push(`${where}: ${m}`);
      if (op === 'listFleetDevices' && r.status === 200) for (const m of d.inventoryProblems(st.fleet, r.body)) errors.push(`${where}: ${m}`);
      // No configuration answer carries a secret or a Companion's position, a key of another role or one twice.
      if (op === 'getConfiguration' && r.status === 200) for (const m of d.configurationProblems(st.device, r.body)) errors.push(`${where}: ${m}`);
      // No job, apply, console answer or live log carries a secret, a key, a message text, a packet or a position the Backend holds.
      if (['getJob', 'listJobs', 'applyPreview', 'previewOperation', 'sendConsoleLine', 'subscribeLogTail', 'renewLogTail', 'endLogTail', 'readLogTail', 'subscribeDebugTail', 'renewDebugTail', 'endDebugTail', 'readDebugTail', 'readDebugRing', 'readWifiScan', 'listDeviceAssignmentOffers', 'getEnrolment', 'listEnrolments', 'confirmEnrolment'].includes(op) && r.body) for (const m of d.answerProblems(op, r.body)) errors.push(`${where}: ${m}`);
      if ((op === 'readAudit' || r.error) && planted.some((s) => JSON.stringify(r).includes(s))) errors.push(`${where}: something a device reported is in an audit page or an error`);
      // The request body is checked against the schema of the operation.
      const bodyOf = { enrol: st.body, bind: st.body, confirm: st.body, preview: st.body, fleet_preview: st.body, read: st.body, console: st.body, resolve: st.body, debug_ring: st.body, wifi_scan: st.body, apply: st.confirm ? { confirm_token: token(st.confirm) } : {} }[st.do];
      if (bodyOf !== undefined && REQUEST_SCHEMA[op]) {
        const valid = check[REQUEST_SCHEMA[op]](bodyOf);
        if (st.schema_invalid && valid) errors.push(`${where}: marked schema_invalid, and the schema accepts it`);
        else if (!st.schema_invalid && !valid) errors.push(`${where}: request body does not match ${REQUEST_SCHEMA[op]}: ${JSON.stringify(check[REQUEST_SCHEMA[op]].errors)}`);
      } else if (st.schema_invalid) errors.push(`${where}: schema_invalid on a step with no request body`);
    }
    for (const p of Object.values(peers)) for (const m of p.invariants(planted)) errors.push(`${where}: ${m}`);
  });
  const last = c.steps[c.steps.length - 1];
  if (!last.expect) errors.push(`${c.id}: the case does not end on an assertion`);
  const all = Object.values(peers);
  for (const ev of all.flatMap((p) => p.events)) if (check.FederationAssignment && !check.FederationAssignment(ev.data)) errors.push(`${c.id}: a federated event does not match the assignment entity of the federation contract: ${JSON.stringify(ev)}`);
  for (const a of all.flatMap((p) => p.audit)) { if (!check.AuditEntry(a)) errors.push(`${c.id}: an audit entry does not match AuditEntry in the document: ${JSON.stringify(a)}`); seen.actions.add(a.action); }
  for (const job of all.flatMap((p) => p.jobs)) { seen.states.add(job.state); for (const ch of job.config?.changes ?? []) seen.outcomes.add(ch.outcome); if (job.reboot) seen.reboot.add(job.reboot.phase); if (job.console) seen.console.add(job.console.outcome); }
  for (const t of all.flatMap((p) => [...p.tails.values()])) if (t.ended_reason) seen.tailEnds.add(t.ended_reason);
  for (const t of all.flatMap((p) => [...p.dtails.values()])) if (t.ended_reason) seen.debugEnds.add(t.ended_reason);
  return errors;
}

/** The widest each operation may be, read from the roles and permissions, access model and fleet owner documents, never from the table it checks. */
export const CEILING = {
  'enrolment.create': ['fleet_owner'], 'enrolment.complete': ['enrolee'], 'enrolment.read': ['enrolee', 'fleet_owner'], 'device.read': ['assigned_user', 'fleet_owner'], 'releases.list': ['fleet_owner'], 'audit.read': ['fleet_owner'],
  'health.read': ['assigned_user', 'fleet_owner'], 'diagnostics.read': ['fleet_owner'], 'logs.read': ['fleet_owner'], 'firmware.update': ['fleet_owner'], 'device.assign': ['fleet_owner'], 'device.unassign': ['fleet_owner'],
  'fleets.list': ['fleet_owner'], 'fleet.inventory': ['fleet_owner'], 'fleet.accounts': ['fleet_owner'],
  'device.move': ['fleet_owner'], 'device.remove': ['fleet_owner'], 'device.revoke': ['fleet_owner'], 'device.report_lost': ['fleet_owner'],
  'config.read': ['fleet_owner'], 'config.apply': ['fleet_owner'], 'region.set': ['fleet_owner'], 'power.saving': ['fleet_owner'], 'device.reboot': ['fleet_owner'],
  'console.run': ['fleet_owner'], 'logtail.subscribe': ['fleet_owner'],
  'device.offer': ['fleet_owner'], 'device.offer_withdraw': ['fleet_owner'], 'offers.list': ['fleet_owner'],
  'fleet.health_policy': ['fleet_owner'],
};
/** Rules about the allowlist that keep a permission from widening, checked on the data and not through the cases. */
export function allowlistProblems(ops = OPERATIONS) {
  const bad = [];
  for (const [name, o] of Object.entries(ops)) {
    if (!(name in CEILING)) bad.push(`${name}: not an operation of the contract`);
    for (const p of o.allow) {
      if (!PRINCIPALS.includes(p)) bad.push(`${name}: ${p} is not a principal`);
      if (p === 'instance_admin') bad.push(`${name}: an Instance Admin who does not own the fleet operates no device`);
      if (!(CEILING[name] ?? []).includes(p)) bad.push(`${name}: ${p} is wider than the documents allow`);
      if (p === 'enrolee' && !['enrolment.complete', 'enrolment.read'].includes(name)) bad.push(`${name}: the enrolee completes and reads their enrolment and does nothing else`);
      if (p === 'assigned_user' && ['change', 'enrol', 'run'].includes(o.kind)) bad.push(`${name}: an assigned user changes nothing of the device`);
    }
    if (o.allow.length === 0) bad.push(`${name}: nobody may ask for it`);
    if (new Set(o.allow).size !== o.allow.length) bad.push(`${name}: a principal is listed twice`);
    if (['read', 'stream'].includes(o.kind) && !o.capability) bad.push(`${name}: a read or a stream names the capability the device must advertise`);
    if (!['read', 'stream'].includes(o.kind) && o.capability) bad.push(`${name}: only a read or a stream names a capability here`);
    if (['change', 'stream', 'run'].includes(o.kind) && o.allow.some((p) => p !== 'fleet_owner')) bad.push(`${name}: a change, a console line or a live stream is the Fleet Owner's alone`);
    if (!['enrol', 'direct', 'read', 'change', 'stream', 'run'].includes(o.kind)) bad.push(`${name}: kind ${o.kind}`);
    if (FLEET_OPERATIONS.includes(name) && o.kind !== 'direct') bad.push(`${name}: a read of a fleet is a direct read of the Backend's records`);
  }
  for (const name of Object.keys(CEILING)) if (!(name in ops)) bad.push(`${name}: missing from the table`);
  return bad;
}

/** What a system operation may not be: an operation of the allowlist, a value of the document's operation enum, a word of its paths, or callable by anyone; and what it must name: a job operation and an audit action of the contract. */
export function systemOperationProblems(sys, ops, document) {
  const bad = [];
  for (const [name, o] of Object.entries(sys)) {
    if (name in ops) bad.push(`system operation ${name} is in the allowlist, a principal may ask for it`);
    if ((document.components.schemas.Operation.enum ?? []).includes(name)) bad.push(`system operation ${name} is offered to a principal: it is a value of the operation enum of the document`);
    if (JSON.stringify(document.paths).includes(name)) bad.push(`system operation ${name} is offered to a principal: the document's paths name it`);
    if (o.callable_by.length !== 0) bad.push(`system operation ${name} is offered to a principal: it is callable by ${o.callable_by.join(', ')}`);
    if (o.actor !== 'system' || o.needs_preview !== false) bad.push(`system operation ${name} is not the system's, or asks for a preview`);
    if ((o.job_operation !== null && !JOB_OPERATIONS.includes(o.job_operation)) || !AUDIT_ACTIONS.includes(o.audit_action)) bad.push(`system operation ${name} names a job operation or an audit action the contract does not have`);
    // only an offer's withdrawal makes no job: an offer is not a change of the device
    if ((o.job_operation === null) !== OFFER_ACTIONS.includes(o.audit_action)) bad.push(`system operation ${name} makes no job without being an offer's, or makes one for an offer`);
  }
  return bad;
}

/** What the cases must show, as a list of what they do not: every rule, error code, operation, declared status, job state, update phase, outcome reason, audit action, feature state, delivery refusal, ignored answer and device event. */
export function coverageGaps({ seen, ruleIds, cited, ops, planted }) {
  const gaps = [];
  for (const r of ruleIds) if (!cited.has(r)) gaps.push(`no case exercises the rule ${r}`);
  for (const code of Object.keys(ERRORS)) if (!seen.codes.has(code)) gaps.push(`no case asserts the error code ${code}`);
  for (const op of Object.keys(ops)) {
    if (!seen.ops.has(op)) gaps.push(`no case calls ${op}`);
    for (const s of ops[op].statuses) if (!seen.statuses.has(`${op}:${s}`)) gaps.push(`${op} declares ${s} and no case produces it`);
  }
  for (const s of JOB_STATES) if (!seen.states.has(s)) gaps.push(`no case shows a job in the state ${s}`);
  for (const s of [...UPDATE_PHASES, ...UPDATE_FINAL_PHASES]) if (!seen.phases.has(s)) gaps.push(`no case shows an update in the phase ${s}`);
  for (const s of new Set(Object.values(OUTCOME_REASONS).flat())) if (!seen.reasons.has(s)) gaps.push(`no case shows a job ended for the reason ${s}`);
  for (const s of AUDIT_ACTIONS) if (!seen.actions.has(s)) gaps.push(`no case writes the audit action ${s}`);
  for (const s of ['available', 'not_enabled']) if (!seen.featureStates.has(s)) gaps.push(`no case shows a feature as ${s}`);
  for (const s of ['available', 'unsupported']) if (!seen.availability.has(s)) gaps.push(`no case shows an operation as ${s}`);
  for (const r of ['not_owner', 'no_connection', 'no_route', 'already_sent', 'expired', 'terminal', 'authority', 'superseded']) if (!seen.deliveries.has(r)) gaps.push(`no case asserts the delivery refusal ${r}`);
  for (const r of ['terminal', 'not_dispatched', 'wrong_result', 'out_of_order', 'unknown_event', 'not_requested', 'not_owner', 'unsigned', 'no_boot_evidence']) if (!seen.ignored.has(r)) gaps.push(`no case asserts the ignored answer ${r}`);
  if (!seen.ignored.has('revoked')) gaps.push('no case asserts the ignored answer revoked');
  if (!seen.noVersion) gaps.push('no case shows a device that never reported its version');
  for (const k of ISSUED_STEP_KINDS) if (!seen.stepKinds.has(k)) gaps.push(`no case shows a bind that issues a ${k} step`);
  for (const s of LIFECYCLE_STATES) if (!seen.lifecycle.has(s)) gaps.push(`no case shows a device ${s}`);
  for (const o of LIFECYCLE_OPERATIONS) if (!seen.lifecycleApplied.has(o)) gaps.push(`no case applies ${o}`);
  for (const v of CONFIG_VALIDITY) if (!seen.validity.has(v)) gaps.push(`no case previews a change that is ${v}`);
  for (const o of CONFIG_OUTCOMES) if (!seen.outcomes.has(o)) gaps.push(`no case shows a change ${o}`);
  for (const p of REBOOT_PHASES) if (!seen.reboot.has(p)) gaps.push(`no case shows a reboot ${p}`);
  for (const k of ['open', 'result', 'failed', 'refused', 'unknown', 'cancelled', 'phase', 'hello', 'needs_recovery']) if (!seen.events.has(k)) gaps.push(`no case reports a device event of the kind ${k}`);
  for (const w of ['events', 'jobs', 'audit', 'previews']) if (!seen.peeks.has(w)) gaps.push(`no case reads the ${w}`);
  for (const o of CONSOLE_OUTCOMES) if (!seen.console.has(o)) gaps.push(`no case shows a console line ${o}`);
  for (const r of LOGTAIL_END_REASONS) if (!seen.tailEnds.has(r)) gaps.push(`no case shows a live log ended for the reason ${r}`);
  for (const w of ['revoked', 'not_logs', 'not_a_log_line']) if (!seen.logWithheld.has(w)) gaps.push(`no case shows a log line withheld as ${w}`);
  if (!seen.logRedacted) gaps.push('no case shows a log line with something removed');
  for (const r of DEBUG_END_REASONS) if (!seen.debugEnds.has(r)) gaps.push(`no case shows a debug tail ended for the reason ${r}`);
  for (const r of DEBUG_REFUSALS) if (!seen.debugRefused.has(r)) gaps.push(`no case shows a device refusing a debug request with ${r}`);
  for (const w of ['revoked', 'not_a_debug_entry']) if (!seen.debugWithheld.has(w)) gaps.push(`no case shows a debug entry withheld as ${w}`);
  for (const s of OFFER_STATES) if (!seen.offerStates.has(s)) gaps.push(`no case shows an offer ${s}`);
  for (const r of ACCEPT_REFUSALS) if (!seen.acceptRefusals.has(r)) gaps.push(`no case shows an answer to an offer refused with ${r}`);
  for (const t of ['invitation_activated', 'invitation_refused:invitation_expired']) if (!seen.triggers.has(t)) gaps.push(`no case shows ${t.replace(/_/g, ' ')}`);
  for (const a of ['accept:ok', 'decline:ok']) if (!seen.answers.has(a)) gaps.push(`no case shows an offer answered ${a.split(':')[0]}`);
  for (const o of Object.values(SYSTEM_OPERATIONS)) if (!seen.triggers.has(o.trigger)) gaps.push(`no case shows the system operation triggered by ${o.trigger}`);
  for (const s of PRESENCE_STATES) if (!seen.presence.has(s)) gaps.push(`no case shows a device ${s}`);
  for (const s of ['null', 'fresh', 'overdue']) if (!seen.health.has(s)) gaps.push(`no case shows a device with a ${s} health check`);
  if (!seen.policies.has(HEALTH_EVERY_DEFAULT_S) || ![...seen.policies].some((n) => n !== HEALTH_EVERY_DEFAULT_S)) gaps.push('no case shows a fleet with the default health policy and one with another');
  if (new Set(planted).size < 1) gaps.push('no literal a device reported is planted');
  return gaps;
}

/** Compiles the document and its schemas and reads the world; shared by the validation and by the fixture generator. */
export function buildContext(dir = DIR) {
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const fixRef = (s) => JSON.parse(JSON.stringify(s).replaceAll('"#/components/', '"openapi#/components/'));
  const check = {};
  for (const name of Object.keys(doc.components.schemas)) check[name] = ajv.compile(fixRef({ $ref: `#/components/schemas/${name}` }));
  check.AuditStandalone = ajv.compile(readJson('schemas/audit-entry.schema.json'));
  // The federation contract's own schema of an `assignment` entity, when the contract is beside this one: every event the reference makes must fit it.
  const federationPath = join(dir, '../../federation/v1/schemas/entities.schema.json');
  if (existsSync(federationPath)) {
    const fed = JSON.parse(readFileSync(federationPath, 'utf8'));
    check.FederationAssignment = ajv.compile({ $schema: fed.$schema, $defs: fed.$defs, $ref: '#/$defs/assignment' });
  }
  const ops = {};
  for (const item of Object.values(doc.paths)) for (const o of Object.values(item)) ops[o.operationId] = { statuses: Object.keys(o.responses).map(Number), op: o };
  const worldFile = readJson('cases/world.json');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && !['cases.schema.json', 'world.json'].includes(f)).sort();
  const files = Object.fromEntries(caseFiles.map((f) => [f, readJson(`cases/${f}`)]));
  const planted = [];
  for (const f of Object.values(files)) for (const c of f.cases) for (const st of c.steps) if (st.do === 'event') for (const line of st.ev?.data?.lines ?? []) if (typeof line === 'string' && line.includes('PLANTED')) planted.push(line);
  const seen = { ops: new Set(), statuses: new Set(), codes: new Set(), featureStates: new Set(), availability: new Set(), peeks: new Set(), deliveries: new Set(), ignored: new Set(), events: new Set(), states: new Set(), reasons: new Set(), phases: new Set(), actions: new Set(), validity: new Set(), outcomes: new Set(), reboot: new Set(), lifecycle: new Set(), lifecycleApplied: new Set(), noVersion: false, stepKinds: new Set(), console: new Set(), tailEnds: new Set(), logWithheld: new Set(), logRedacted: false, debugEnds: new Set(), debugRefused: new Set(), debugWithheld: new Set(), offerStates: new Set(), acceptRefusals: new Set(), answers: new Set(), triggers: new Set(), presence: new Set(), health: new Set(), policies: new Set() };
  const fixtures = {};
  return { ajv, doc, fixRef, check, ops, worldFile, baseWorld: worldFile.world, caseFiles, files, planted, seen, fixtures, readJson };
}

// A fixture's contract stamp is written without the draft suffix (still a valid wire value), so that a draft bump
// leaves the fixtures as they are.
const undrafted = (body) => (typeof body?.contract === 'string' ? { ...body, contract: body.contract.replace(/-draft\.\d+$/, '') } : body);

/** Replays every case and returns the bodies the cases mark as fixtures. */
export function produceFixtures(dir = DIR) {
  const ctx = buildContext(dir);
  const errors = [];
  for (const f of Object.values(ctx.files)) for (const c of f.cases) if (meetsRequires(c)) errors.push(...replayCase(c, ctx));
  return { fixtures: ctx.fixtures, errors };
}

export function validateDeviceManagement(dir = DIR, { write = false, membership = MEMBERSHIP, otherKind = true } = {}) {
  if (!MEMBERSHIPS.includes(membership)) throw new Error(`membership ${membership} is not one of ${MEMBERSHIPS.join(', ')}`);
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `device-management/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `device-management/v1/${m}`); };
  const context = buildContext(dir);
  context.membership = membership;
  // a Backend declares one kind of membership in its profile; the contract's own profile declares the reference's, and a run as the other kind replays the cases that kind meets
  const asReference = membership === MEMBERSHIP;
  const skipped = [];
  const { ajv, doc, fixRef, check, ops, readJson, files, caseFiles, planted, seen, fixtures } = context;
  const contract = `mecon-device-management/${pinnedVersion('mecon-device-management', doc.info.version)}`;
  if (majorOf(doc.info.version) !== CONTRACT_VERSION) fail(`openapi.yaml version ${doc.info.version} is not of the reference's major ${CONTRACT_VERSION}`);

  // the document against the reference
  const S = doc.components.schemas;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const sameSet = (a, b) => same([...a].sort(), [...b].sort());
  if (!same(S.Error.properties.code.enum, Object.keys(ERRORS))) fail('openapi.yaml Error codes differ from the reference');
  if (!same(S.AuditEntry.properties.action.enum, AUDIT_ACTIONS)) fail('openapi.yaml audit actions differ from the reference');
  if (!same(S.Feature.properties.name.enum, FEATURES)) fail('openapi.yaml features differ from the reference');
  if (!same(S.Feature.properties.state.enum, FEATURE_STATES)) fail('openapi.yaml feature states differ from the reference');
  if (!same(S.JobState.enum, JOB_STATES)) fail('openapi.yaml job states differ from the reference');
  if (!same(S.JobOperation.enum, JOB_OPERATIONS)) fail('openapi.yaml job operations differ from the reference');
  if (!same(S.Principal.enum, PRINCIPALS)) fail('openapi.yaml principals differ from the reference');
  if (!same(S.Operation.enum, Object.keys(OPERATIONS))) fail('openapi.yaml operations differ from the reference');
  if (!same(S.UpdateMethod.enum, UPDATE_METHODS)) fail('openapi.yaml update methods differ from the reference');
  if (!same(S.UpdateView.properties.phase.enum, [...UPDATE_PHASES, ...UPDATE_FINAL_PHASES])) fail('openapi.yaml update phases differ from the reference');
  if (!sameSet(S.Outcome.properties.reason.enum, [...new Set(Object.values(OUTCOME_REASONS).flat())])) fail('openapi.yaml outcome reasons differ from the reference');
  if (!same(S.ResolveContestRequest?.properties?.outcome?.enum, CONTEST_OUTCOMES)) fail('openapi.yaml: the outcomes of a contest differ from the reference');
  if (!same(S.EnrolmentView.properties.state.enum, ENROLMENT_STATES)) fail('openapi.yaml enrolment states differ from the reference');
  if (S.CreateEnrolmentRequest.properties.ttl_s.maximum !== ENROLMENT_TTL_S) fail('openapi.yaml: an enrolment may live longer than its default lifetime');
  if (S.StartReadRequest.properties.lines.maximum !== LOG_LINES_MAX) fail('openapi.yaml: the log bound differs from the reference');
  const lim = (doc.components.parameters.InventoryLimit ?? {}).schema ?? {};
  if (lim.minimum !== 1 || lim.maximum !== INVENTORY_LIMIT_MAX || lim.default !== INVENTORY_LIMIT_DEFAULT) fail('openapi.yaml: the page bounds of an inventory differ from the reference');
  // an inventory item is the device view, member for member, and the facts the device reported
  const item = S.InventoryItem ?? { properties: {}, required: [] };
  for (const [k, v] of Object.entries(S.DeviceView.properties)) if (!same(item.properties[k], v) || (S.DeviceView.required.includes(k) && !item.required.includes(k))) fail(`openapi.yaml: an inventory item's ${k} is not the device view's`);
  // the key catalogue, the bound on the changes of one preview and the kinds that write them
  if (!same(S.ConfigKey?.enum, Object.keys(CONFIG_KEYS))) fail('openapi.yaml configuration keys differ from the reference');
  if (S.BindRequest?.properties?.device?.properties?.capabilities?.maxItems !== CAPABILITIES_MAX) fail('openapi.yaml: the bound on the capabilities of a bind differs from the reference');
  if (S.ConfigChanges?.minItems !== 1 || S.ConfigChanges?.maxItems !== CONFIG_CHANGES_MAX) fail('openapi.yaml: the bounds on the changes of a preview differ from the reference');
  if (!same(S.ConfigChangePreview?.properties?.validity?.enum, CONFIG_VALIDITY)) fail('openapi.yaml: the validity of a change differs from the reference');
  if (!same(S.ConfigJobChange?.properties?.outcome?.enum, CONFIG_OUTCOMES)) fail('openapi.yaml: the outcome of a change differs from the reference');
  if (!same(S.RebootView?.properties?.phase?.enum, REBOOT_PHASES)) fail('openapi.yaml: the phases of a reboot differ from the reference');
  if (!same(S.Preview.properties.operation.enum, PREVIEW_OPERATIONS)) fail('openapi.yaml: the operations a preview shows differ from the reference');
  // an offer: its states are the reference's (and the Reader API's), and its lifetime has the reference's bounds and default
  const offerReq = (S.PreviewRequest?.oneOf ?? []).find((x) => x.properties?.operation?.const === 'device.offer');
  const ttl = offerReq?.properties?.expires_in_s ?? {};
  if (!same(S.AssignmentOfferState?.enum, OFFER_STATES) || S.DeviceAssignmentOffer?.properties?.state?.$ref !== '#/components/schemas/AssignmentOfferState') fail('openapi.yaml: the states of an offer differ from the reference');
  if (ttl.type !== 'integer' || ttl.minimum !== OFFER_TTL_MIN_S || ttl.maximum !== OFFER_TTL_MAX_S || ttl.default !== OFFER_TTL_DEFAULT_S) fail('openapi.yaml: the lifetime of an offer differs from the reference');
  if (S.DeviceAssignmentOffer?.additionalProperties !== false) fail('openapi.yaml: an offer may carry more than its ids, state and times');
  // the Console and the live log: their bounds, outcomes and names are the reference's (and the firmware's)
  const consoleReq = S.ConsoleRequest;
  if (consoleReq?.properties?.line?.maxLength !== CONSOLE_LINE_MAX_BYTES) fail('openapi.yaml: the bound on a console line differs from the reference');
  if (!same(S.ConsoleJobView?.properties?.outcome?.enum, CONSOLE_OUTCOMES) || !same(S.ConsoleJobView?.properties?.class?.enum, CONSOLE_CLASSES) || S.ConsoleJobView?.properties?.lines?.maxItems !== CONSOLE_OUTPUT_LINES_MAX) fail('openapi.yaml: a console job differs from the reference');
  if (!same(S.LogLine?.properties?.event?.enum, LOG_EVENTS) || !same(S.LogLine?.properties?.caller?.enum, LOG_CALLERS)) fail('openapi.yaml: a log line differs from the reference');
  if (!same(S.LogTailEndReason?.enum, LOGTAIL_END_REASONS) || S.LogTailSubscription?.properties?.lease_s?.const !== LOGTAIL_LEASE_S) fail('openapi.yaml: a live log subscription differs from the reference');
  // the debug tail, the ring and the Wi-Fi scan: their bounds and names are the reference's (and the firmware's)
  if (S.DebugTailSubscription?.properties?.lease_s?.const !== DEBUG_LEASE_S || S.DebugBatch?.properties?.lease_s?.const !== DEBUG_LEASE_S) fail('openapi.yaml: a debug tail differs from the reference');
  if (!same(S.DebugRingRequest?.properties?.boot?.enum, DEBUG_BOOTS) || !same(S.DebugRingPage?.properties?.boot?.enum, DEBUG_BOOTS)) fail('openapi.yaml: the boots of the debug ring differ from the reference');
  if (!same(S.WifiNetwork?.properties?.auth?.enum, WIFI_AUTH) || S.WifiScanPage?.properties?.networks?.maxItems !== WIFI_SCAN_PAGE) fail('openapi.yaml: the Wi-Fi scan differs from the reference');
  // the steps of an enrolment: the kinds, the keys of a broker profile, the members of each step and the secrets are the reference's (and the firmware's)
  const stepSchemas = { broker_profile: S.BrokerProfileStep, ca_anchor: S.CaAnchorStep, wifi_profile: S.WifiProfileStep };
  if (!same((S.ProvisioningStep?.oneOf ?? []).map((x) => x.$ref), ['BrokerProfileStep', 'CaAnchorStep', 'WifiProfileStep'].map((n) => `#/components/schemas/${n}`)) || !same(STEP_KINDS.map((k) => stepSchemas[k]?.properties?.kind?.const), STEP_KINDS)) fail('openapi.yaml: the kinds of an enrolment step differ from the reference');
  for (const k of STEP_KINDS) if (!sameSet(Object.keys(stepSchemas[k]?.properties ?? {}), STEP_MEMBERS[k]) || stepSchemas[k]?.additionalProperties !== false) fail(`openapi.yaml: the members of a ${k} step differ from the reference, or the step takes others`);
  if (!sameSet(Object.keys(S.BrokerProfileKeys?.properties ?? {}), Object.keys(BROKER_PROFILE_KEYS)) || S.BrokerProfileKeys?.additionalProperties !== false) fail('openapi.yaml: the keys of a broker profile step differ from the firmware\'s, or it takes others');
  if (S.CaAnchorStep?.properties?.ca?.maxLength !== CA_MAX_CHARS || !same(S.CaAnchorStep?.oneOf, [{ required: ['ca'] }, { required: ['fingerprint'] }])) fail('openapi.yaml: an anchor does not carry exactly one of ca and fingerprint, or its CA bound differs from the reference');
  // every secret of a step is marked as one in the schema, and nothing else is
  const marked = (schema, key) => schema?.properties?.[key]?.['x-secret'] === true;
  for (const [kind, fields] of Object.entries(SECRET_STEP_FIELDS)) for (const f of fields) if (!marked(kind === 'broker_profile' ? S.BrokerProfileKeys : stepSchemas[kind], f)) fail(`openapi.yaml: the secret ${f} of a ${kind} step is not marked x-secret`);
  for (const [name, schema] of Object.entries({ BrokerProfileKeys: S.BrokerProfileKeys, ...Object.fromEntries(Object.entries(stepSchemas).map(([k, v]) => [k, v])) })) for (const [f, def] of Object.entries(schema?.properties ?? {})) if ((def['x-secret'] === true) !== (SECRET_STEP_FIELDS[name === 'BrokerProfileKeys' ? 'broker_profile' : name] ?? []).includes(f)) fail(`openapi.yaml: ${name}.${f} is marked secret, or not, against the reference`);
  // health checks and presence: the floor and the grace are the reference's, the states are its states, and a device view and its inventory item both carry them
  if (S.HealthPolicy?.properties?.every_s?.minimum !== HEALTH_EVERY_MIN_S || S.HealthCheck?.properties?.every_s?.minimum !== HEALTH_EVERY_MIN_S || S.FleetPreview?.properties?.change?.properties?.every_s_after?.minimum !== HEALTH_EVERY_MIN_S) fail('openapi.yaml: the floor of the health policy differs from the reference');
  if (!String(S.HealthCheck?.properties?.overdue?.description ?? '').includes(`a grace of ${HEALTH_GRACE_S} seconds`)) fail('openapi.yaml: the grace of an overdue health check differs from the reference');
  if (!same(S.Presence?.properties?.state?.enum, PRESENCE_STATES) || S.Presence?.then?.properties?.reason?.type !== 'null' || S.Presence?.else?.then?.properties?.reason?.const !== PRESENCE_BLUETOOTH.reason || S.Presence?.else?.then?.properties?.mode?.const !== PRESENCE_BLUETOOTH.mode) fail('openapi.yaml: the presence states or the Bluetooth rule differ from the reference');
  if (!same(S.Presence?.required, ['state', 'reason', 'mode', 'since']) || S.Presence?.additionalProperties !== false || S.HealthCheck?.additionalProperties !== false || !same(S.HealthCheck?.required, ['at', 'every_s', 'overdue'])) fail('openapi.yaml: a presence or a health check may carry more than the contract names');
  for (const [n, sch] of [['DeviceView', S.DeviceView], ['InventoryItem', S.InventoryItem]]) if (!sch.required.includes('health') || !sch.required.includes('presence')) fail(`openapi.yaml: ${n} does not require health and presence`);
  if (!same(S.FleetPreviewRequest?.properties?.operation?.const, FLEET_CHANGES[0]) || !S.FleetSummary.required.includes('health_policy')) fail('openapi.yaml: the fleet change or the fleet\'s policy differs from the reference');
  // the lifecycle: the states a device view shows and a preview names, and the operations that change it
  if (!same(S.DeviceView.properties.lifecycle?.enum, LIFECYCLE_STATES)) fail('openapi.yaml: the lifecycle states of a device differ from the reference');
  if (!same(S.Preview.properties.change.properties.lifecycle_after?.enum, LIFECYCLE_STATES) || !same(S.Preview.properties.change.properties.lifecycle_before?.enum, LIFECYCLE_STATES)) fail('openapi.yaml: the lifecycle states a preview names differ from the reference');
  if (!same(S.StartReadRequest.properties.operation.enum, Object.entries(OPERATIONS).filter(([, o]) => o.kind === 'read').map(([n]) => n))) fail('openapi.yaml reads differ from the reference');
  for (const [name, o] of Object.entries(ops)) if (!o.op.responses['401'] && name !== 'x') fail(`${name}: no 401 declared`);
  ok(`openapi.yaml (${Object.keys(ops).length} operations; error codes, job states, operations, principals, phases, reasons, audit actions and features equal the reference's)`);

  // the profile
  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) { fail('profile.json does not match profile.schema.json'); return { checked, failures, cases: 0 }; }
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  const pairs = [['principals', PRINCIPALS], ['job_operations', JOB_OPERATIONS], ['job_states', JOB_STATES], ['terminal_states', TERMINAL], ['transitions', TRANSITIONS], ['outcome_reasons', OUTCOME_REASONS], ['update_methods', UPDATE_METHODS], ['update_phases', UPDATE_PHASES], ['update_final_phases', UPDATE_FINAL_PHASES], ['cancellable_phases', CANCELLABLE_PHASES], ['enrolment_states', ENROLMENT_STATES], ['features', FEATURES], ['feature_states', FEATURE_STATES], ['audit_actions', AUDIT_ACTIONS], ['errors', ERRORS]];
  for (const [k, v] of pairs) if (!same(profile[k], v)) fail(`profile.json ${k} differ from the reference`);
  if (!same(profile.parameters, { membership: MEMBERSHIP, preview_ttl_s: PREVIEW_TTL_S, job_ttl_s: JOB_TTL_S, enrolment_ttl_s: ENROLMENT_TTL_S, read_ttl_s: READ_TTL_S, abandon_s: ABANDON_S, max_devices_per_user: MAX_DEVICES_PER_USER, capabilities_max: CAPABILITIES_MAX, max_open_reads: MAX_OPEN_READS, log_lines_default: LOG_LINES_DEFAULT, log_lines_max: LOG_LINES_MAX, inventory_limit_default: INVENTORY_LIMIT_DEFAULT, inventory_limit_max: INVENTORY_LIMIT_MAX, config_changes_max: CONFIG_CHANGES_MAX, console_line_max_bytes: CONSOLE_LINE_MAX_BYTES, console_reply_max_bytes: CONSOLE_REPLY_MAX_BYTES, console_output_lines_max: CONSOLE_OUTPUT_LINES_MAX, console_ttl_s: CONSOLE_TTL_S, logtail_lease_s: LOGTAIL_LEASE_S, logtail_max_per_device: LOGTAIL_MAX_PER_DEVICE, logtail_max_per_caller: LOGTAIL_MAX_PER_CALLER, logtail_buffer: LOGTAIL_BUFFER, offer_ttl_default_s: OFFER_TTL_DEFAULT_S, offer_ttl_min_s: OFFER_TTL_MIN_S, offer_ttl_max_s: OFFER_TTL_MAX_S })) fail('profile.json parameters differ from the reference');
  if (!same(profile.contests, { operations: Object.keys(CONTEST_OPERATIONS), allow: Object.fromEntries(Object.entries(CONTEST_OPERATIONS).map(([k, v]) => [k, v.allow])), outcomes: CONTEST_OUTCOMES })) fail('profile.json contests differ from the reference');
  if (!same(profile.offers, { states: OFFER_STATES, operations: OFFER_OPERATIONS, audit_actions: OFFER_ACTIONS, closed: OFFER_CLOSED, accept_refusals: ACCEPT_REFUSALS })) fail('profile.json offers differ from the reference');
  if (!same(profile.steps, { kinds: STEP_KINDS, issued: ISSUED_STEP_KINDS, members: STEP_MEMBERS, broker_profile_keys: BROKER_PROFILE_KEYS, secret_fields: SECRET_STEP_FIELDS, ca_max_chars: CA_MAX_CHARS })) fail('profile.json steps differ from the reference');
  if (!same(profile.console, { capability: CONSOLE_CAPABILITY, classes: CONSOLE_CLASSES, statuses: CONSOLE_STATUSES, outcomes: CONSOLE_OUTCOMES })) fail('profile.json console differs from the reference');
  if (!same(profile.logtail, { capability: LOGTAIL_CAPABILITY, events: LOG_EVENTS, callers: LOG_CALLERS, end_reasons: LOGTAIL_END_REASONS })) fail('profile.json logtail differs from the reference');
  if (!same(profile.debug, { capability: DEBUG_CAPABILITY, wifi_capability: WIFI_SCAN_CAPABILITY, operations: Object.entries(DEBUG_OPERATIONS).map(([operation, o]) => ({ operation, allow: o.allow, kind: o.kind, capability: o.capability, class: o.class })), lease_s: DEBUG_LEASE_S, max_per_device: DEBUG_MAX_PER_DEVICE, max_per_caller: DEBUG_MAX_PER_CALLER, buffer: DEBUG_BUFFER, end_reasons: DEBUG_END_REASONS, boots: DEBUG_BOOTS, ring_page: DEBUG_RING_PAGE, scan_page: WIFI_SCAN_PAGE, scan_max: WIFI_SCAN_MAX, wifi_auth: WIFI_AUTH, refusals: DEBUG_REFUSALS, audit_actions: [...DEBUG_TAIL_ACTIONS, ...DEBUG_READ_ACTIONS] })) fail('profile.json debug differs from the reference');
  for (const [name, o] of Object.entries(DEBUG_OPERATIONS)) if (!same(o.allow, ['fleet_owner']) || o.kind !== 'stream' || !o.capability) fail(`debug operation ${name}: a live debug stream and a scan are the Fleet Owner's alone and name the capability the device must advertise`);
  const cfg = profile.configuration ?? {};
  if (!same(cfg.keys, Object.entries(CONFIG_KEYS).map(([key, d]) => ({ key, ...d })))) fail('profile.json configuration keys differ from the reference');
  if (!same(cfg.kinds, Object.entries(CONFIG_KINDS).map(([kind, d]) => ({ kind, ...d })))) fail('profile.json configuration kinds differ from the reference');
  if (!same(profile.health, { every_min_s: HEALTH_EVERY_MIN_S, every_default_s: HEALTH_EVERY_DEFAULT_S, grace_s: HEALTH_GRACE_S, presence_states: PRESENCE_STATES, presence_bluetooth: PRESENCE_BLUETOOTH, fleet_changes: FLEET_CHANGES })) fail('profile.json health differs from the reference');
  if (!same(profile.lifecycle, { states: LIFECYCLE_STATES, operations: LIFECYCLE_OPERATIONS, audit_actions: LIFECYCLE_ACTIONS })) fail('profile.json lifecycle differs from the reference');
  if (cfg.reboot_capability !== REBOOT_CAPABILITY || !same(cfg.reboot_phases, REBOOT_PHASES) || !same(cfg.validity, CONFIG_VALIDITY) || !same(cfg.outcomes, CONFIG_OUTCOMES)) fail('profile.json configuration states differ from the reference');
  if (!same(profile.system_operations, Object.entries(SYSTEM_OPERATIONS).map(([operation, o]) => ({ operation, ...o })))) fail('profile.json system_operations differ from the reference');
  for (const m of systemOperationProblems(SYSTEM_OPERATIONS, OPERATIONS, doc)) fail(m);
  if (profile.operations.length !== Object.keys(OPERATIONS).length) fail('profile.json has another number of operations than the reference');
  for (const [name, o] of Object.entries(OPERATIONS)) {
    const p = profile.operations.find((x) => x.operation === name);
    if (!p) { fail(`profile.json lacks the operation ${name}`); continue; }
    if (!same(p.allow, o.allow) || p.kind !== o.kind || p.capability !== o.capability) fail(`profile.json operation ${name} differs from the reference`);
  }
  for (const m of allowlistProblems(Object.fromEntries(profile.operations.map((o) => [o.operation, o])))) fail(`allowlist: profile.json: ${m}`);
  for (const [k, v] of Object.entries(profile.builds_on)) if (!existsSync(v)) fail(`builds_on.${k}: ${v} is not a contract directory`);
  const ruleIds = new Set();
  for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }
  for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(`decision ${dc.id} cites a rule that does not exist: ${r}`);
  ok('profile.json (equal to the reference; the allowlist widens no permission)');

  // the standalone schema and its examples
  const ex = readJson('fixtures/examples.json');
  for (const n of ['audit_entry', 'audit_entry_assignment', 'audit_entry_config']) if (!check.AuditStandalone(ex[n]) || !check.AuditEntry(ex[n])) fail(`${n} does not match both audit schemas`);
  if (!check.AuditStandalone(ex.audit_entry_move) || !check.AuditEntry(ex.audit_entry_move)) fail('audit_entry_move does not match both audit schemas');
  for (const n of ['audit_entry_console', 'audit_entry_logtail']) if (!check.AuditStandalone(ex[n]) || !check.AuditEntry(ex[n])) fail(`${n} does not match both audit schemas`);
  if (!check.AuditStandalone(ex.audit_entry_offer) || !check.AuditEntry(ex.audit_entry_offer)) fail('audit_entry_offer does not match both audit schemas');
  for (const [name, bad] of Object.entries(ex.invalid)) {
    if (check.AuditStandalone(bad)) fail(`the schema must refuse ${name}`);
    if (check.AuditEntry(bad)) fail(`the document's AuditEntry must refuse ${name}`);
  }
  ok(`schemas/audit-entry.schema.json and fixtures/examples.json (${Object.keys(ex.invalid).length} documents refused)`);

  // the world and the README
  const { worldFile } = context;
  if (worldFile.contract !== contract) fail(`cases/world.json names ${worldFile.contract}, the document is ${contract}`);
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const fixtureFiles = readdirSync(join(dir, 'fixtures')).filter((f) => f.endsWith('.json')).sort();
  const schemaFiles = readdirSync(join(dir, 'schemas')).filter((f) => f.endsWith('.json')).sort();
  const allFiles = ['openapi.yaml', 'profile.json', 'profile.schema.json', ...schemaFiles.map((f) => `schemas/${f}`), ...fixtureFiles.map((f) => `fixtures/${f}`), 'cases/cases.schema.json', 'cases/world.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of allFiles) if (!readme.includes(`\`${f}\``)) fail(`README.md does not reference ${f}`);
  for (const r of profile.rules) if (!readme.includes(`\`${r.id}\``)) fail(`README.md does not state the rule ${r.id}`);
  for (const key of Object.keys(CONFIG_KEYS)) if (!readme.includes(`| \`${key}\` |`)) fail(`README.md does not list the configuration key ${key}`);
  for (const dc of profile.decisions) if (!readme.includes(`\`${dc.id}\``)) fail(`README.md does not state the decision ${dc.id}`);
  for (const o of profile.open_choices) if (!readme.includes(o.question) || !o.options.every((x) => readme.includes(x)) || !readme.includes(o.recommendation)) fail(`README.md does not state the open choice ${o.id} with its options and its recommendation`);
  for (const d of profile.decided) if (!readme.includes(d.question) || !readme.includes(`"${d.answer}"`)) fail(`README.md does not state the decision ${d.id} with its answer`);
  if (!/## Open choices for the owner\n\n(None|[^|\n]*\n\n\|)/.test(readme)) fail('README.md has no "Open choices for the owner" section');
  for (const [name, text] of [['README.md', readme], ['profile.json', JSON.stringify(profile)], ['openapi.yaml', readFileSync(join(dir, 'openapi.yaml'), 'utf8')], ['cases/world.json', JSON.stringify(worldFile)], ['fixtures/examples.json', JSON.stringify(ex)]]) scan(name, text, fail);
  ok('README.md references every file, rule, decision and open choice; no unreserved host name, issue number, private name or token');

  // the cases
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const ctx = context;
  const ids = new Set();
  const cited = new Set();
  let caseCount = 0;
  for (const f of caseFiles) {
    const cf = files[f];
    const before = failures;
    scan(`cases/${f}`, JSON.stringify(cf), fail);
    if (!caseSchema(cf)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (cf.contract !== contract) fail(`cases/${f} names ${cf.contract}, the document is ${contract}`);
    for (const c of cf.cases) {
      caseCount++;
      if (ids.has(c.id)) fail(`${c.id}: id repeats`);
      ids.add(c.id);
      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }
      if (!meetsRequires(c, membership)) { skipped.push(c.id); console.log('skip', `device-management/v1/${c.id}: requires ${JSON.stringify(c.requires)}, the declared profile has membership ${membership}`); continue; }
      let replayed;
      try { replayed = replayCase(c, ctx); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.stack}`]; }
      for (const m of replayed) fail(m);
    }
    if (failures === before) ok(`cases/${f} (${cf.cases.length} cases)`);
  }
  if (asReference) {
    for (const m of coverageGaps({ seen, ruleIds, cited, ops, planted })) fail(m);
    ok(`every rule is cited; every error code, operation, declared status, job state, update phase, outcome reason and audit action is asserted (${caseCount} cases)`);
  } else {
    // a Backend of the other kind skips cases, so what the replay asserted is a part of what the contract asserts: the coverage is the reference's run
    ok(`membership ${membership}: ${caseCount - skipped.length} of ${caseCount} cases replayed, ${skipped.length} skipped by the declared profile (${skipped.join(', ') || 'none'}); coverage and the fixtures are checked by the run as ${MEMBERSHIP}`);
    return { checked, failures, cases: caseCount, replayed: caseCount - skipped.length, skipped, fixtures };
  }

  // the fixtures: each is referenced by the document, validates against the answer it illustrates, and is the body a case produces
  const refs = new Map();
  const collect = (node) => {
    for (const media of Object.values(node?.content ?? {})) for (const e of Object.values(media.examples ?? {})) if (e.externalValue) refs.set(e.externalValue.replace(/^fixtures\//, ''), media.schema);
  };
  for (const item of Object.values(doc.paths)) for (const o of Object.values(item)) { collect(o.requestBody); for (const r of Object.values(o.responses)) collect(r.$ref ? doc.components.responses[r.$ref.split('/').pop()] : r); }
  for (const r of Object.values(doc.components.responses)) collect(r);
  for (const f of fixtureFiles) if (f !== 'examples.json' && !refs.has(f)) fail(`fixture not referenced by any operation: ${f}`);
  for (const [f, schema] of refs) {
    const path = join(dir, 'fixtures', f);
    if (!existsSync(path) && !write) { fail(`the document references fixtures/${f}, which does not exist`); continue; }
    const name = f.replace(/\.json$/, '');
    if (!(name in fixtures)) { fail(`no case produces the fixture ${name}`); continue; }
    if (write) { writeFileSync(path, `${JSON.stringify(fixtures[name], null, 1)}\n`); continue; }
    const body = readJson(`fixtures/${f}`);
    if (!ajv.compile(fixRef(schema))(body)) fail(`fixtures/${f} does not match the schema of the answer it illustrates`);
    if (JSON.stringify(body) !== JSON.stringify(fixtures[name])) fail(`fixtures/${f} is not the body the case produces`);
  }
  for (const name of Object.keys(fixtures)) if (!refs.has(`${name}.json`)) fail(`a case produces the fixture ${name}, which the document does not reference`);
  ok(`fixtures (${refs.size} referenced by the document, each equal to the body a case produces)`);
  if (!otherKind) return { checked, failures, cases: caseCount, replayed: caseCount - skipped.length, skipped, fixtures };
  // the other kind of Backend: the reference run as one that keeps no membership apart from assignment replays every case that kind meets
  const other = MEMBERSHIPS.find((m) => m !== membership);
  const otherCtx = buildContext(dir);
  otherCtx.membership = other;
  let otherReplayed = 0;
  const otherSkipped = [];
  const otherBefore = failures;
  for (const f of caseFiles) for (const c of files[f].cases) {
    if (!meetsRequires(c, other)) { otherSkipped.push(c.id); continue; }
    otherReplayed++;
    let replayed;
    try { replayed = replayCase(c, otherCtx); } catch (err) { replayed = [`${c.id}: the replay crashed: ${err.stack}`]; }
    for (const m of replayed) fail(`as membership ${other}: ${m}`);
  }
  if (failures === otherBefore) ok(`the reference run as membership ${other}: ${otherReplayed} of ${caseCount} cases replayed, ${otherSkipped.length} skipped by the declared profile (${otherSkipped.join(', ')})`);
  return { checked, failures, cases: caseCount, replayed: caseCount - skipped.length, skipped, fixtures };
}

if (process.argv[1]?.endsWith('validate-device-management.mjs')) {
  const arg = process.argv.find((a) => a.startsWith('--membership='));
  const r = validateDeviceManagement(DIR, { membership: arg ? arg.slice('--membership='.length) : MEMBERSHIP });
  console.log(`${r.checked} checks, ${r.failures} failures, ${r.cases} cases: ${r.replayed} replayed, ${r.skipped.length} skipped`);
  process.exit(r.failures ? 1 : 0);
}
