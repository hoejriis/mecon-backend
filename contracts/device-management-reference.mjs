// Reference model of the Device Management API contract (contracts/device-management/v1): the caller-facing operations on a
// device (enrolment and first pairing, assignment and unassignment, a firmware update, health, diagnostics and log reads,
// capability discovery, a move to another fleet, a removal, a revocation of credentials and a report of loss, a console line sent as
// the firmware's signed cli.run, and a live tail of the device's own log), the per-role allowlist of those operations, the preview and apply with a confirmation token, every
// operation as a job in the states of the job lifecycle contract, owned by the peer that accepted it and expiring after the
// job lifetime of the settings and fleet scopes contract, the audit with ids only, and the one federated fact (an assignment).
// The validator replays every case against it; a future implementation replays the same case files through its own adapter.
// Synthetic: no network, no database, no device, no real clock (the world has a counter of seconds that a case advances).
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';
import { cmpStamp } from './federation-reference.mjs';

// The major version only: the draft number is stated in device-management/v1/openapi.yaml (info.version) and nowhere else.
export const CONTRACT_VERSION = '1';
/** The version an answer of the reference carries on the wire, read from the document. */
const DOCUMENT_VERSION = parse(readFileSync(new URL('./device-management/v1/openapi.yaml', import.meta.url), 'utf8')).info.version;
/** What a caller can be to a device. A role is never a principal by itself: an Instance Admin holds `instance_admin` and no device operation. */
export const PRINCIPALS = ['assigned_user', 'enrolee', 'fleet_owner', 'instance_admin'];
/** How long a preview may be applied, in seconds. A draft value. */
export const PREVIEW_TTL_S = 300;
/** How long a job may stay queued before it expires, in seconds: 7 days, the job lifetime of the settings and fleet scopes contract. A request may ask for less and never for more. */
export const JOB_TTL_S = 604800;
/** The default lifetime of an enrolment, in seconds. A draft value. */
export const ENROLMENT_TTL_S = 900;
/** The default lifetime of a read job, in seconds (the job lifecycle default). */
export const READ_TTL_S = 600;
/** How long a dispatched job may stay unsettled, counted from the last thing the device reported about it (its dispatch when it reported nothing), before it ends `unknown` (the job lifecycle's abandon deadline). An enrolment has the window of its provisioning instead: ENROLMENT_TTL_S from the bind. */
export const ABANDON_S = 3600;
export const MAX_DEVICES_PER_USER = 5;
/** How a Backend keeps the members of a fleet (`parameters.membership`, `dm-members`): `recorded` keeps them as its own records, `assignment` keeps none apart from assignment. The reference declares `recorded`; its option `membership: 'assignment'` runs it as the other kind. */
export const MEMBERSHIPS = ['recorded', 'assignment'];
export const MEMBERSHIP = 'recorded';
/** The most capabilities a bind may carry: the device's whole list, every page of its `hello` joined in order (about 90 on real firmware today); a longer one is `invalid_value`. */
export const CAPABILITIES_MAX = 256;
/** The most read jobs that may be open on one device at once. */
export const MAX_OPEN_READS = 3;
export const LOG_LINES_DEFAULT = 50;
export const LOG_LINES_MAX = 200;
/** The page of a fleet's inventory: `limit` is 1 to 200, 50 when it is not named (the Reader API's list bounds). */
export const INVENTORY_LIMIT_DEFAULT = 50;
export const INVENTORY_LIMIT_MAX = 200;
/** The operations that are about a fleet and not about one device: they are in the allowlist, and the capabilities of a device do not list them. */
export const FLEET_OPERATIONS = ['fleets.list', 'fleet.inventory', 'fleet.accounts'];
// ---- health checks and presence: what a Backend shows of when a device last checked in and whether it is reachable
/** The change a Fleet Owner makes to a fleet and not to a device: the interval of the fleet's health checks, previewed and applied like any change, and listed in no device's capabilities. */
export const FLEET_CHANGES = ['fleet.health_policy'];
/** The shortest interval of a fleet's health policy, in seconds (24 hours): a lower one is `invalid_value`. The Backend enforces it; the firmware's own floor is lower. */
export const HEALTH_EVERY_MIN_S = 86400;
/** The interval of a fleet that has never set one: from its enrolment, 24 hours. */
export const HEALTH_EVERY_DEFAULT_S = 86400;
/** How long after `every_s` a check may still be awaited before it is overdue, in seconds: a draft value, so that a check that is late by the time one report takes to arrive is not an alert. */
export const HEALTH_GRACE_S = 3600;
/** What a device is shown as: reachable now, not, or not but reachable over Bluetooth because it switched its connectivity mode. */
export const PRESENCE_STATES = ['online', 'offline', 'on_bluetooth'];
/** The one reason and mode that are `on_bluetooth`: a Companion that left the network on purpose and is held over Bluetooth. */
export const PRESENCE_BLUETOOTH = { reason: 'connectivity-mode', mode: 'ble' };
/** A reason or a mode as the device stated it, bounded: 1 to 64 printable ASCII characters. Anything else is not kept (null). */
const PRESENCE_TEXT = /^[\x20-\x7e]{1,64}$/;
export const JOB_STATES = ['accepted', 'dispatched', 'running', 'succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown'];
export const TERMINAL = ['succeeded', 'failed', 'refused', 'cancelled', 'expired', 'unknown'];
/** The moves of the job lifecycle contract. A terminal state never changes. */
export const TRANSITIONS = {
  accepted: ['dispatched', 'cancelled', 'expired', 'refused'],
  dispatched: ['running', 'succeeded', 'failed', 'refused', 'cancelled', 'unknown'],
  running: ['succeeded', 'failed', 'cancelled', 'unknown'],
};
/** Which reasons fit which terminal state: the job lifecycle's, less the two it has for a device that lost a job, plus `agent_reported`, which this contract adds for an end that an agent and not the device reports. */
export const OUTCOME_REASONS = {
  succeeded: ['device_final'], failed: ['device_final', 'agent_reported'], refused: ['authority', 'nothing_ran'],
  cancelled: ['caller_before_dispatch', 'device_confirmed'], expired: ['expiry'], unknown: ['abandon_deadline', 'device_reported_unknown'],
};
export const JOB_OPERATIONS = ['device.enrol', 'device.assign', 'device.unassign', 'firmware.update', 'health.read', 'diagnostics.read', 'logs.read', 'config.apply', 'region.set', 'power.saving', 'device.reboot', 'console.run'];
export const UPDATE_METHODS = ['ota', 'serial_dfu'];
/** The phases of an update as the device (or the agent that holds it) reports them, in order. A phase never moves back. */
export const UPDATE_PHASES = ['queued', 'offered', 'fetching', 'ready', 'transferring', 'rebooting', 'installed_pending_hello'];
export const UPDATE_FINAL_PHASES = ['confirmed', 'reverted', 'failed', 'needs_recovery', 'cancelled', 'unknown'];
/** The phases in which an update can still be cancelled: nothing has been written to the device yet. */
export const CANCELLABLE_PHASES = ['queued', 'offered', 'fetching', 'ready'];
export const ENROLMENT_STATES = ['open', 'bound', 'completed', 'failed', 'cancelled', 'expired'];
export const FEATURE_STATES = ['available', 'not_enabled', 'unsupported'];
export const FEATURES = ['enrolment', 'assignment', 'firmware_update', 'health_read', 'diagnostics_read', 'log_read', 'downgrade'];
export const AUDIT_ACTIONS = ['enrolment_created', 'enrolment_bound', 'enrolment_completed', 'enrolment_failed', 'enrolment_refused', 'device_assigned', 'device_unassigned', 'update_started', 'update_finished', 'job_requested', 'job_cancelled', 'job_expired', 'job_refused', 'recovery_flagged', 'recovery_cleared', 'config_requested', 'reboot_requested', 'device_moved', 'device_removed', 'credentials_revoked', 'device_reported_lost', 'console_requested', 'logtail_started', 'logtail_renewed', 'logtail_ended', 'logtail_expired', 'offer_made', 'offer_withdrawn', 'offer_accepted', 'offer_declined', 'device_id_contested', 'device_contest_kept', 'device_contest_retired', 'health_policy_changed', 'debug_started', 'debug_renewed', 'debug_ended', 'debug_expired', 'debug_ring_read', 'wifi_scan_read'];
export const ERRORS = {
  bad_request: 400, unauthenticated: 401, forbidden: 403, not_found: 404, preview_not_found: 404,
  already_enrolled: 409, wrong_fleet: 409, enrolment_state: 409, device_assigned: 409, not_assigned: 409, assignment_limit: 409,
  device_busy: 409, needs_recovery: 409, not_reachable: 409, not_cancellable: 409, device_revoked: 409, device_contested: 409, subscription_limit: 409, subscription_ended: 409, device_refused: 409,
  offer_answered: 409, offer_withdrawn: 409, offer_expired: 409,
  stale_preview: 409, preview_expired: 409, preview_consumed: 409, confirmation_invalid: 409, idempotency_conflict: 409,
  invalid_value: 422, user_not_in_fleet: 422, role_mismatch: 422, proof_invalid: 422, binding_invalid: 422, cable_required: 422, release_not_published: 422, release_incompatible: 422,
  confirmation_required: 428, unsupported: 501, not_enabled: 501, unavailable: 503,
};
export const REASONS = {
  downgrade: 'Installing an older release is not enabled in this version.',
  no_capability: 'The device does not advertise that it can do this.',
  role: 'This operation does not apply to a device of this role.',
  console: 'USB console only: the device takes this setting over its cable console and offers no remote form of it.',
  no_version: 'The device has not reported the version it runs, so no release can be shown to be newer.',
  contested: 'Another node key claimed this device\'s id, and an Instance Admin has not yet decided whose it is: nothing is sent to the device and nothing is done through it until then.',
  revoked: 'The device\'s credentials are revoked: nothing is sent to it. It comes back only as a new device, after a factory reset by cable and a new enrolment.',
  no_cli_run: 'The device does not list cli.run: the Console is unsupported until its firmware has the signed cli.run.',
  no_log_stream: 'The device does not list stream.logs: it has no live log to tail.',
  no_debug_stream: 'The device does not list stream.debug: it has no debug output to tail or to read.',
  no_wifi_scan: 'The device does not list diag.wifi.scan: it cannot scan for Wi-Fi networks.',
};
/** The actor of a change the contract makes by itself. It is not an account and holds no session: no request is ever made as `system`. */
export const SYSTEM = 'system';
/** The Instance Admin's own operations on contested device ids (the firmware's authority contract, section 3.5, rule 1): the list of open contests and their resolution. They are no device operation and are not in the allowlist of `OPERATIONS`, which an Instance Admin who does not own the fleet is in none of. */
export const CONTEST_OPERATIONS = { 'contests.list': { allow: ['instance_admin'] }, 'contest.resolve': { allow: ['instance_admin'] } };
/** How an Instance Admin resolves a contest: `keep` clears it, the holder works again and the claimant stays refused; `retire` removes the holder as a Fleet Owner's removal would. */
/** The operations that stay open to the Fleet Owner of a contested device: they cut a device off and never send to it as live. */
export const OWNER_ESCAPES = ['device.remove', 'device.revoke', 'device.report_lost'];
export const CONTEST_OUTCOMES = ['keep', 'retire'];
/** What the system does by itself, each triggered by an event on the accepting peer and never asked for by any principal: `callable_by` is empty for every row. */
export const SYSTEM_OPERATIONS = {
  'system.device.unassign': { actor: SYSTEM, trigger: 'account_disabled', job_operation: 'device.unassign', audit_action: 'device_unassigned', needs_preview: false, callable_by: [] },
  // an offer is not a change of the device: its withdrawal makes no job
  'system.offer.withdraw': { actor: SYSTEM, trigger: 'member_removed', job_operation: null, audit_action: 'offer_withdrawn', needs_preview: false, callable_by: [] },
};
const READ_OPS = { 'health.read': 'health.read', 'diagnostics.read': 'diagnostics.read', 'logs.read': 'logs.read' };

/**
 * The per-role allowlist: for each caller-facing operation, the principals that may ask for it. An Instance Admin who does not
 * own the fleet is in none of them, and no row grants more than the roles and permissions document does.
 */
export const OPERATIONS = {
  'enrolment.create': { allow: ['fleet_owner'], kind: 'enrol' },
  'enrolment.complete': { allow: ['enrolee'], kind: 'enrol' },
  'enrolment.read': { allow: ['enrolee', 'fleet_owner'], kind: 'enrol' },
  'device.read': { allow: ['assigned_user', 'fleet_owner'], kind: 'direct' },
  'releases.list': { allow: ['fleet_owner'], kind: 'direct' },
  'audit.read': { allow: ['fleet_owner'], kind: 'direct' },
  'health.read': { allow: ['assigned_user', 'fleet_owner'], kind: 'read', capability: 'health.read' },
  'diagnostics.read': { allow: ['fleet_owner'], kind: 'read', capability: 'diagnostics.read' },
  'logs.read': { allow: ['fleet_owner'], kind: 'read', capability: 'logs.read' },
  'firmware.update': { allow: ['fleet_owner'], kind: 'change' },
  'device.assign': { allow: ['fleet_owner'], kind: 'change' },
  'device.unassign': { allow: ['fleet_owner'], kind: 'change' },
  'fleets.list': { allow: ['fleet_owner'], kind: 'direct' },
  'fleet.inventory': { allow: ['fleet_owner'], kind: 'direct' },
  'fleet.accounts': { allow: ['fleet_owner'], kind: 'direct' },
  'config.read': { allow: ['fleet_owner'], kind: 'direct' },
  'config.apply': { allow: ['fleet_owner'], kind: 'change' },
  'region.set': { allow: ['fleet_owner'], kind: 'change' },
  'power.saving': { allow: ['fleet_owner'], kind: 'change' },
  'device.reboot': { allow: ['fleet_owner'], kind: 'change' },
  'device.move': { allow: ['fleet_owner'], kind: 'change' },
  'device.remove': { allow: ['fleet_owner'], kind: 'change' },
  'device.revoke': { allow: ['fleet_owner'], kind: 'change' },
  'device.report_lost': { allow: ['fleet_owner'], kind: 'change' },
  'console.run': { allow: ['fleet_owner'], kind: 'run' },
  'logtail.subscribe': { allow: ['fleet_owner'], kind: 'stream', capability: 'stream.logs' },
  'device.offer': { allow: ['fleet_owner'], kind: 'change' },
  'device.offer_withdraw': { allow: ['fleet_owner'], kind: 'change' },
  'offers.list': { allow: ['fleet_owner'], kind: 'direct' },
  'fleet.health_policy': { allow: ['fleet_owner'], kind: 'change' },
};

// ---- device assignment offers, the offering half: the receiving half (list, accept, decline) is the Reader API's
/** The changes of an offer: making one and withdrawing one. Each is a Fleet Owner's, previewed, confirmed and audited, and makes no job: an offer is not a change of the device and does not move its revision. */
export const OFFER_OPERATIONS = ['device.offer', 'device.offer_withdraw'];
/** The states of an offer, shared with the Reader API: every state but `pending` is final. `expired` is the clock's: a pending offer is expired once now >= expires_at, with no sweep. */
export const OFFER_STATES = ['pending', 'accepted', 'declined', 'withdrawn', 'expired'];
/** The lifetime of an offer, in seconds: the default, and the least and the most a Fleet Owner may ask for. */
export const OFFER_TTL_DEFAULT_S = 604800;
export const OFFER_TTL_MIN_S = 300;
export const OFFER_TTL_MAX_S = 604800;
/** The lifetime of the invitation an offer to an address with no account carries, in seconds from its issue: the identity module's mailed invitation (7 days). An offer never outlives the invitation it was made with. */
export const INVITATION_TTL_S = 604800;
/** A login address as the identity module normalises it: trimmed and lower-cased, `name@domain`, at most 254 characters; anything else is null. */
export function normalizeAddress(a) {
  if (typeof a !== 'string') return null;
  const n = a.trim().toLowerCase();
  return n.length >= 1 && n.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(n) ? n : null;
}
/** The members that carry an address a Fleet Owner typed in an offer: the one place an address may be, and only for the owners of the fleet. */
const OFFER_ADDRESS_KEYS = new Set(['offered_to', 'offer_address', 'address']);
const withoutOfferAddresses = (value) => JSON.stringify(value, (k, v) => (OFFER_ADDRESS_KEYS.has(k) ? undefined : v));
/** The audit actions of an offer. Its expiry writes none: it is the clock. */
export const OFFER_ACTIONS = ['offer_made', 'offer_withdrawn', 'offer_accepted', 'offer_declined'];
/** The refusal for an offer that is no longer pending, by its state: the Reader API's codes for the same states. */
export const OFFER_CLOSED = { expired: 'offer_expired', accepted: 'offer_answered', declined: 'offer_answered', withdrawn: 'offer_withdrawn' };
/**
 * What an answer to an offer, made on the Reader API, is refused with here, in the order it is checked; a refusal changes nothing.
 * A decline is checked up to and including `offer_withdrawn`, and then for the audit only. The last four are this contract's
 * rules of an assignment (`dm-assign`, `dm-enrol-limit`, `dc-one-update`) applied again at the accept.
 */
export const ACCEPT_REFUSALS = ['not_found', 'offer_expired', 'offer_answered', 'offer_withdrawn', 'offer_authority_lost', 'device_assigned', 'user_not_in_fleet', 'assignment_limit', 'device_busy', 'unavailable'];

// ---- the lifecycle of a device: moved to another fleet, removed from its fleet, its credentials revoked, reported lost
/** The operations that change where a device belongs or whether its credentials are accepted. Each is a change of a Fleet Owner of its fleet, previewed, confirmed and audited, in force at the apply, and makes no job: a move that ends an assignment makes the unassignment's identity job. */
export const LIFECYCLE_OPERATIONS = ['device.move', 'device.remove', 'device.revoke', 'device.report_lost'];
/** Whether a device's credentials are accepted: `active`, `revoked` (by a revocation or a removal) or `lost` (reported lost, which revokes them). A removed device is in no fleet and no caller is told of it. */
export const LIFECYCLE_STATES = ['active', 'revoked', 'lost'];
/** The audit action of each lifecycle operation. */
export const LIFECYCLE_ACTIONS = { 'device.move': 'device_moved', 'device.remove': 'device_removed', 'device.revoke': 'credentials_revoked', 'device.report_lost': 'device_reported_lost' };

// ---- the Console: one console line, sent as the firmware's signed cli.run and decided by the firmware's own privilege table
/** What a Console line needs the device to list: the firmware's signed `cli.run`, on its `main` and in no public release yet. */
export const CONSOLE_CAPABILITY = 'cli.run';
/** The longest line, in bytes: the firmware's console line buffer (a longer one is the firmware's `invalid`). */
export const CONSOLE_LINE_MAX_BYTES = 159;
/** The longest reply the firmware gives, in bytes: a longer one is cut by the device and ends in " [cut]". */
export const CONSOLE_REPLY_MAX_BYTES = 512;
/** The most lines of output the Backend shows of one reply; any more and the output is truncated. */
export const CONSOLE_OUTPUT_LINES_MAX = 64;
/** How long a console line may wait to be delivered, in seconds: a line is typed to be answered now, never days later. */
export const CONSOLE_TTL_S = 600;
/** The classes of the firmware's CLI privilege table, as its signed result names them. */
export const CONSOLE_CLASSES = ['read', 'write', 'secret', 'posture', 'destructive', 'reboot', 'private', 'update'];
/** What the firmware says of a line that ran: it ran, or the console did not know it and nothing changed. */
export const CONSOLE_STATUSES = ['ran', 'unknown-command'];
/** What a console job shows: `pending` until it ends; `ran` or `unknown_command` on the device's signed result; `refused` with the firmware's reason (or `not_delivered` when it never left); `unknown` when it may have reached the device and nothing said. */
export const CONSOLE_OUTCOMES = ['pending', 'ran', 'unknown_command', 'refused', 'unknown'];
/** A console line as the Backend bounds it, and no further: a string of 1 to 159 bytes of UTF-8, one line, no control character, no line or paragraph separator (U+2028, U+2029) and no format character (Unicode category Cf: zero-width spaces and joiners, bidi controls), not only spaces (which also refuses an empty one). Which lines may run is the firmware's privilege table. */
export function consoleLineOk(v) {
  if (typeof v !== 'string') return false;
  const n = Buffer.byteLength(v, 'utf8');
  return n <= CONSOLE_LINE_MAX_BYTES && !/[\u0000-\u001f\u007f-\u009f]/.test(v) && !/[\u2028\u2029\p{Cf}]/u.test(v) && /\S/.test(v);
}

// ---- the live log tail: the device's own log lines, to a Fleet Owner, for a lease of at most 15 minutes at a time
/** What a live log needs the device to list: the firmware's `logs` stream. */
export const LOGTAIL_CAPABILITY = 'stream.logs';
/** The lease of a subscription, in seconds: it ends this long after it was made or last renewed, unless renewed. Never longer. */
export const LOGTAIL_LEASE_S = 900;
/** The most subscriptions open at once on one device, and by one caller. */
export const LOGTAIL_MAX_PER_DEVICE = 2;
export const LOGTAIL_MAX_PER_CALLER = 4;
/** The most lines a subscription keeps for its reader; an older one is dropped and counted. */
export const LOGTAIL_BUFFER = 200;
/** The names of the firmware's `logs` events, and of who caused them: anything else is not a log line and is never passed. */
export const LOG_EVENTS = ['posture', 'refused', 'login-fail', 'reset', 'mode', 'low-mem', 'unlock', 'clock-back', 'cli-run'];
export const LOG_CALLERS = ['cable', 'ble', 'net', 'remote-admin', 'remote-cli', 'button', 'mqtt', 'system'];
/** The `what` of a log line the Backend passes: a short name (a command class, a posture, a mode), never free text. */
export const LOG_WHAT = /^[a-z0-9._-]{1,32}$/;
/** Why a subscription ended: its caller ended it (left the page), its lease ran out, the caller lost the right, the device's credentials ended (a revocation, a report of loss or a removal), or the device moved to another fleet. */
export const LOGTAIL_END_REASONS = ['client', 'expired', 'authority', 'revoked', 'moved'];

// ---- the debug tail, the debug ring and the Wi-Fi scan: the device's own debug output and scan, to a Fleet Owner, asked as the live log is
/** What the debug tail and the read of the ring need the device to list: the firmware's `debug` stream (the ring is its `debug.list`). The scan needs its `diag.wifi.scan`. */
export const DEBUG_CAPABILITY = 'stream.debug';
export const WIFI_SCAN_CAPABILITY = 'diag.wifi.scan';
/** The lease of a debug tail, the most open at once on one device and by one caller, and the entries a tail keeps for its reader: those of the live log. */
export const DEBUG_LEASE_S = 900;
export const DEBUG_MAX_PER_DEVICE = 2;
export const DEBUG_MAX_PER_CALLER = 4;
export const DEBUG_BUFFER = 200;
/** Why a debug tail ended: as a live log's. */
export const DEBUG_END_REASONS = ['client', 'expired', 'authority', 'revoked', 'moved'];
/** The audit entries of a debug tail (each names its subscription), and of a read of the ring and of a scan (each names the device and its fleet). */
export const DEBUG_TAIL_ACTIONS = ['debug_started', 'debug_renewed', 'debug_ended', 'debug_expired'];
export const DEBUG_READ_ACTIONS = ['debug_ring_read', 'wifi_scan_read'];
/** The boots of the device's ring: the one running and the one before it. */
export const DEBUG_BOOTS = ['this', 'previous'];
/** The entries a page of the ring holds, the networks a page of a scan holds, and the most networks a scan lists: as the firmware pages them. */
export const DEBUG_RING_PAGE = 16;
export const WIFI_SCAN_PAGE = 16;
export const WIFI_SCAN_MAX = 48;
/** The authentication of a scanned network, as the firmware names it. */
export const WIFI_AUTH = ['open', 'wep', 'wpa', 'wpa2', 'wpa3', 'wpa2-wpa3', 'enterprise'];
/** What the device itself refuses a debug request with: the firmware's reasons. Any other reason it gives is passed as `refused`. */
export const DEBUG_REFUSALS = ['enrolled-unsigned', 'untrusted-transport', 'bad_channel_nonce', 'refused'];
/** The names of a ring entry's subsystem and event, and of the fields it carries: anything else is not a debug entry (or the field is removed). */
export const DEBUG_NAME = /^[a-z][a-z0-9._-]{0,31}$/;
export const DEBUG_FIELD = /^[a-z][a-z0-9_]{0,31}$/;
/** The members of a ring entry the firmware's debug contract names; every other member of an entry is one of its own fields. `history` is the stream's mark, not the entry's. */
export const DEBUG_MEMBERS = ['seq', 'up_ms', 'ts', 'sub', 'ev', 'code', 'history', 'dropped', 'cut'];
/** A field's text: printable, at most 64 characters, so that an SSID, a BSSID, a host name or an address passes (the firmware's DEBUG contract lets them appear); a secret never does, by the leak check. */
export const DEBUG_TEXT = /^[^\u0000-\u001f\u007f-\u009f]{1,64}$/;
/**
 * The debug capabilities, kept apart from the allowlist `OPERATIONS`: they are not listed in a device's capabilities (the listing is the
 * allowlist's) and no job is made for them. Each is a Fleet Owner's alone and needs the device to list what it names. `class` is what
 * the capability is as a right: `wifi.scan` is a write-class right because of what a scan reveals (the networks around the device).
 */
export const DEBUG_OPERATIONS = {
  'debug.read': { allow: ['fleet_owner'], kind: 'stream', capability: DEBUG_CAPABILITY, class: 'read', reason: REASONS.no_debug_stream },
  'wifi.scan': { allow: ['fleet_owner'], kind: 'stream', capability: WIFI_SCAN_CAPABILITY, class: 'write', reason: REASONS.no_wifi_scan },
};

// ---- device configuration: the key catalogue, read from the public firmware's own tables and handlers
/** The most changes one configuration preview may carry: the firmware's `config.apply` takes at most 16 keys in one request (`GET_MAX_KEYS`). */
export const CONFIG_CHANGES_MAX = 16;
/** The change kinds that write keys of the catalogue: each is one kind of device request, needs the device to advertise its capability and applies to these roles only. */
export const CONFIG_KINDS = {
  'config.apply': { capability: 'config.apply', roles: ['companion', 'repeater'], device_op: 'config.apply' },
  'region.set': { capability: 'region.set', roles: ['repeater'], device_op: 'region.put, region.flood, region.default' },
  'power.saving': { capability: 'power.saving', roles: ['repeater'], device_op: 'power.saving.set' },
};
/** What a reboot needs the device to advertise. */
export const REBOOT_CAPABILITY = 'reboot';
/** The phases of a reboot job: it is `confirmed` only when the device returns and says hello, and `not_confirmed` when it ended any other way. */
export const REBOOT_PHASES = ['requested', 'rebooting', 'confirmed', 'not_confirmed'];
/** What a preview says of each change. */
export const CONFIG_VALIDITY = ['valid', 'unchanged', 'invalid', 'unsupported'];
/** What a job says of each change: `pending` until the job ends, then `applied` only on the device's signed word, `refused`, or `unknown`. */
export const CONFIG_OUTCOMES = ['pending', 'applied', 'refused', 'unknown'];
/** The keys that hold a position: never in an answer about a Companion, whose position is its user's and consent-controlled elsewhere. */
export const LOCATION_KEYS = ['lat', 'lon'];
/** The operations a preview shows and an apply does. */
export const PREVIEW_OPERATIONS = ['firmware.update', 'device.assign', 'device.unassign', ...Object.keys(CONFIG_KINDS), 'device.reboot', ...OFFER_OPERATIONS, ...LIFECYCLE_OPERATIONS];
const BOTH = ['companion', 'repeater'];
const REP = ['repeater'];
const FW = 'the public firmware, ';
const k = (kind, type, roles, range, o, source) => ({ kind, type, roles, range, remote: true, confirm: false, reboot: false, ...o, source: FW + source });
/**
 * The key catalogue: every setting this contract reads and writes, with its type and range as the public firmware checks them,
 * the roles that have it and the change kind that writes it. `confirm` marks a key the firmware applies tentatively and reverts
 * unless its caller confirms it (it can cut the caller's path); `reboot` one that takes effect after a reboot. A key the firmware
 * sets over the USB console only (`remote: false`) is in the catalogue and no change kind writes it. A secret (a Wi-Fi password,
 * broker credentials, a channel key) is never a key here.
 */
export const CONFIG_KEYS = {
  radio: k('config.apply', 'string', BOTH, 'freq,bw,sf,cr: frequency 100 to 1000 MHz, bandwidth 7 to 500 kHz, spreading factor 5 to 12, coding rate 5 to 8, each a plain decimal; 7 to 40 characters', { format: 'radio', min: 7, max: 40, confirm: true, reboot: true }, 'src/helpers/iface/IfaceConfig.cpp, KEYS and SERVER_KEYS (radio) and checkFormat (freq,bw,sf,cr)'),
  tx: k('config.apply', 'integer', BOTH, '-9 to 30 (dBm)', { min: -9, max: 30, confirm: true }, 'src/helpers/iface/IfaceConfig.cpp, KEYS and SERVER_KEYS (tx)'),
  af: k('config.apply', 'decimal', BOTH, '0 to 9, a plain decimal of at most 12 characters (the airtime factor: a duty cycle of 10 per cent is 9)', { min: 0, max: 9, confirm: true }, 'src/helpers/iface/IfaceRadioKeys.inc (af) and IfaceConfig.cpp, checkFormat (airtime-factor)'),
  'agc.reset.interval': k('config.apply', 'integer', BOTH, '0 to 1020', { min: 0, max: 1020 }, 'src/helpers/iface/IfaceRadioKeys.inc (agc.reset.interval)'),
  txdelay: k('config.apply', 'decimal', BOTH, '0 to 2, a plain decimal of at most 12 characters', { min: 0, max: 2, confirm: true }, 'src/helpers/iface/IfaceRadioKeys.inc (txdelay) and IfaceConfig.cpp, checkFormat (tx-delay)'),
  'direct.txdelay': k('config.apply', 'decimal', BOTH, '0 to 2, a plain decimal of at most 12 characters', { min: 0, max: 2, confirm: true }, 'src/helpers/iface/IfaceRadioKeys.inc (direct.txdelay) and IfaceConfig.cpp, checkFormat (tx-delay)'),
  rxdelay: k('config.apply', 'decimal', BOTH, '0 to 20, a plain decimal of at most 12 characters', { min: 0, max: 20, confirm: true }, 'src/helpers/iface/IfaceRadioKeys.inc (rxdelay) and IfaceConfig.cpp, checkFormat (rx-delay)'),
  'path.hash.mode': k('config.apply', 'integer', BOTH, '0 to 2', { min: 0, max: 2, confirm: true }, 'src/helpers/iface/IfaceRadioKeys.inc (path.hash.mode)'),
  'multi.acks': k('config.apply', 'integer', BOTH, '0 to 1', { min: 0, max: 1 }, 'src/helpers/iface/IfaceRadioKeys.inc (multi.acks)'),
  'loop.detect': k('config.apply', 'enum', REP, 'off, minimal, moderate or strict', { choices: ['off', 'minimal', 'moderate', 'strict'] }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (loop.detect)'),
  'flood.max': k('config.apply', 'integer', REP, '0 to 64', { min: 0, max: 64 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (flood.max) and src/helpers/CommonCLI.cpp, the set handler'),
  'flood.max.advert': k('config.apply', 'integer', REP, '0 to 64', { min: 0, max: 64 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (flood.max.advert)'),
  'flood.max.unscoped': k('config.apply', 'integer', REP, '0 to 64', { min: 0, max: 64 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (flood.max.unscoped)'),
  'advert.interval': k('config.apply', 'integer', REP, '0 (off) or 60 to 240 minutes; kept in 2-minute steps, so an odd value reads back one lower', { min: 60, max: 240, off: 0 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (advert.interval) and src/helpers/CommonCLI.cpp, the set handler (MIN_LOCAL_ADVERT_INTERVAL)'),
  'flood.advert.interval': k('config.apply', 'integer', REP, '0 (off) or 3 to 168 hours', { min: 3, max: 168, off: 0 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (flood.advert.interval) and src/helpers/CommonCLI.cpp, the set handler'),
  name: k('config.apply', 'string', BOTH, '1 to 31 bytes (UTF-8)', { min: 1, max: 31 }, 'src/helpers/iface/IfaceConfig.cpp, KEYS and SERVER_KEYS (name)'),
  lat: k('config.apply', 'decimal', REP, '-90 to 90, a plain decimal of at most 12 characters', { min: -90, max: 90 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (lat) and checkFormat (latitude); the Companion table has no lat'),
  lon: k('config.apply', 'decimal', REP, '-180 to 180, a plain decimal of at most 12 characters', { min: -180, max: 180 }, 'src/helpers/iface/IfaceConfig.cpp, SERVER_KEYS (lon) and checkFormat (longitude); the Companion table has no lon'),
  'region.default': k('region.set', 'region_ref', REP, 'a region name (1 to 30 bytes of the firmware\'s name characters) or null for none; a name the device does not have is its refusal', {}, 'src/helpers/iface/RegionOps.cpp, setRef and nameArg; src/helpers/RegionMap.cpp, is_name_char'),
  'region.flood': k('region.set', 'region_flood', REP, '{name, flood}: name a region name or "*", flood allow or deny', {}, 'src/helpers/iface/RegionOps.cpp, opRegionFlood and nameArg'),
  'region.put': k('region.set', 'region_put', REP, '{name, parent, flood}: name a region name, parent a region name or "*" (default "*"), flood allow or deny (default allow)', {}, 'src/helpers/iface/RegionOps.cpp, opRegionPut and nameArg'),
  'power.saving.set': k('power.saving', 'boolean', REP, 'true or false; the firmware gives a type and no range', {}, 'src/helpers/iface/ConsoleIface.cpp, opPowerSavingSet'),
  'radio.fem.rxgain': k('config.apply', 'boolean', BOTH, 'true or false (the console line takes on or off), on the boards that have the front-end gain; set over the USB console only', { remote: false }, 'variants/heltec_v4_r8/HeltecV4R8Board.cpp, the console line get/set radio.fem.rxgain; no device-interface key'),
};
/** A region name as the firmware takes it: 1 to 30 bytes, each `-`, `$`, `#`, a digit or a character from `A` up. */
const regionName = (v, wildcard) => typeof v === 'string' && ((wildcard && v === '*') || (Buffer.byteLength(v, 'utf8') >= 1 && Buffer.byteLength(v, 'utf8') <= 30 && [...v].every((ch) => '-$#0123456789'.includes(ch) || ch.codePointAt(0) >= 65)));
/** A plain decimal as the firmware parses one: digits, an optional fraction, a sign only where negative values are allowed, at most 12 characters. */
const plainDecimal = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && /^-?[0-9]+(\.[0-9]+)?$/.test(String(v)) && String(v).length <= 12 && v >= min && v <= max;
/** Whether a value is of a key's type and within its range, as the firmware checks it. */
export function configValueOk(key, v) {
  const d = CONFIG_KEYS[key];
  switch (d.type) {
    case 'integer': return Number.isInteger(v) && ((v >= d.min && v <= d.max) || (d.off !== undefined && v === d.off));
    case 'decimal': return plainDecimal(v, d.min, d.max);
    case 'boolean': return typeof v === 'boolean';
    case 'enum': return d.choices.includes(v);
    case 'string': {
      if (typeof v !== 'string') return false;
      const n = Buffer.byteLength(v, 'utf8');
      if (n < d.min || n > d.max) return false;
      if (d.format !== 'radio') return true;
      const parts = v.split(',');
      const lo = [100, 7, 5, 5];
      const hi = [1000, 500, 12, 8];
      return parts.length === 4 && parts.every((x, i) => /^[0-9]+(\.[0-9]+)?$/.test(x) && Number(x) >= lo[i] && Number(x) <= hi[i]);
    }
    case 'region_ref': return v === null || regionName(v, false);
    case 'region_flood': return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((x) => ['name', 'flood'].includes(x)) && regionName(v.name, true) && ['allow', 'deny'].includes(v.flood);
    case 'region_put': return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((x) => ['name', 'parent', 'flood'].includes(x)) && regionName(v.name, false) && (v.parent === undefined || regionName(v.parent, true)) && (v.flood === undefined || ['allow', 'deny'].includes(v.flood));
    default: return false;
  }
}

const sha = (text) => createHash('sha256').update(text).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
/** A stamp is the federation stamp of the event that carries the put: `<lamport>@<origin>:<origin_seq>`, ordered by the federation contract's own function. */
export const stampOf = (s) => { const m = /^(\d+)@([A-Za-z0-9_-]+):(\d+)$/.exec(s); return { lamport: Number(m[1]), origin: m[2], origin_seq: Number(m[3]) }; };
export const compareStamps = (a, b) => cmpStamp(stampOf(a), stampOf(b));
/** An assignment put as the federation contract's event. */
export const toFederationEvent = (ev, deploymentId) => { const st = stampOf(ev.stamp); return { contract: 'mecon-federation/1.0.0-draft.1', deployment_id: deploymentId, origin: st.origin, origin_seq: st.origin_seq, id: `${st.origin}:${st.origin_seq}`, kind: 'assignment', entity_id: ev.entity, op: 'put', lamport: st.lamport, data: ev.data }; };
/** Compares two dotted versions of three numbers. */
export const cmpVersion = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
/** The deep merge a case's `setup` is applied with: objects merge, anything else (arrays included) replaces. */
export function mergeWorld(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
  const out = clone(base ?? {});
  for (const [k, v] of Object.entries(patch)) out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);
  return out;
}
// ---- device identity, from the firmware's authority contract (sections 3.4, 3.5 and 6.1). Real Ed25519 throughout: a signature
// is verified, never compared as a string. The keys here are synthetic, derived from labels so that cases are reproducible.
/** The domain of the signature that binds a device's id to its node key for one nonce (section 3.5). */
export const DEVID_DOMAIN = 'MECON-DEVID-v1';
/** The domain of a device's signed result (section 3.4), and the kind it signs. */
export const UPLINK_DOMAIN = 'MECON-UPLINK-v1';
/** The most bytes the `deployment` object of a `deployment.provision` may take, as the firmware bounds the whole message. */
export const PROVISION_MAX_BYTES = 4096;
/** The most bytes a reported read-back may take: a signed result fits 1,536 bytes on the device; this leaves room and no more. */
export const READ_BACK_MAX_BYTES = 4096;
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
/**
 * The test keys and the device id of the firmware's public vectors (its authority contract, sections 3.4 and 3.5), under the labels
 * `fw-device-node` and `fw-instance-a`. The firmware publishes these seeds as test keys, "never valid anywhere"; a case that uses
 * them runs the vectors' identities through this reference. Every other label is derived and synthetic.
 */
export const FIRMWARE_VECTOR_SEEDS = {
  'fw-device-node': 'dfcf5dd8bea5eb69a6c9f3b6aec86e0b28cb8b7af326d7384808cc32f9d30c58',
  'fw-instance-a': '6c6d7282822217ba84348f7f2bfb32c03d51049ec02746c6fe5408a9b0c0e435',
};
const FIRMWARE_VECTOR_UID = '00112233445566778899aabbccddeeff';
/** A synthetic Ed25519 key, derived from a label. Never a real device's key. */
export function syntheticKey(label) {
  const seed = FIRMWARE_VECTOR_SEEDS[label] ? Buffer.from(FIRMWARE_VECTOR_SEEDS[label], 'hex') : createHash('sha256').update(`synthetic-ed25519|${label}`).digest();
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const pub = createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { priv, public_hex: pub.toString('hex') };
}
/** A synthetic 16-byte device id, hex, derived from a label. */
export const syntheticUid = (label) => (label === 'fw-device-node' ? FIRMWARE_VECTOR_UID : sha(`synthetic-uid|${label}`).slice(0, 32));
function edVerifyHex(nodeKey, message, sigB64) {
  try {
    const pub = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(nodeKey, 'hex')]), format: 'der', type: 'spki' });
    return edVerify(null, message, pub, Buffer.from(sigB64, 'base64'));
  } catch {
    return false;
  }
}
/** The raw bytes a device signs in `device_id_sig_nonce`: the domain, 0x00, the device id (16 bytes), the node key (32 bytes), the nonce's ASCII bytes. No other separator. */
export const deviceIdMessage = (uid, nodeKey, nonce) => Buffer.concat([Buffer.from(DEVID_DOMAIN, 'ascii'), Buffer.from([0]), Buffer.from(uid, 'hex'), Buffer.from(nodeKey, 'hex'), Buffer.from(nonce, 'ascii')]);
/** What a (synthetic) device puts in `device_id_sig_nonce` for `hello` with this nonce: standard base64, padded, 88 characters. */
export const signDeviceId = (key, uid, nonce) => edSign(null, deviceIdMessage(uid, key.public_hex, nonce), key.priv).toString('base64');
/** Whether `sig` is the node key's binding of this device id for this nonce. */
export const verifyDeviceId = (uid, nodeKey, nonce, sig) => edVerifyHex(nodeKey, deviceIdMessage(uid, nodeKey, nonce), sig);
/** The bytes a device signs for a result: the domain, 0x00, `result`, 0x00, then the object's text without its `usig` member. */
export const resultMessage = (text) => Buffer.concat([Buffer.from(UPLINK_DOMAIN, 'ascii'), Buffer.from([0]), Buffer.from('result', 'ascii'), Buffer.from([0]), Buffer.from(text, 'utf8')]);
const USIG_TAIL = /,"usig":"([A-Za-z0-9+/]{86}==)"\}$/;
/** A (synthetic) device's signed result: `op` first, `usig_boot` and `usig_seq` last, then the signature appended as the very last member. */
export function signResult(key, op, members, boot = 1, seq = 1) {
  const text = JSON.stringify({ op, ...members, usig_boot: boot, usig_seq: seq });
  const sig = edSign(null, resultMessage(text), key.priv).toString('base64');
  return `${text.slice(0, -1)},"usig":"${sig}"}`;
}
/**
 * A (synthetic) device's signed result as the firmware sends it (its device interface, section 3, and the authority contract, section 3.4):
 * the envelope `{"v":1,"id":...,"status":...,"result":{...}}`, then `op`, then `usig_boot` and `usig_seq`, and the signature as the very last
 * member. A status other than `ok` may carry no `result`; `extra` adds members such as `error` before `op`, and `after` adds members such as `job_id` after it.
 */
export function signEnvelope(key, op, result, { v = 1, status = 'ok', id = 'r-1', boot = 1, seq = 1, extra = {}, after = {}, withResult = true } = {}) {
  const text = JSON.stringify({ v, id, status, ...(withResult ? { result } : {}), ...extra, op, ...after, usig_boot: boot, usig_seq: seq });
  const sig = edSign(null, resultMessage(text), key.priv).toString('base64');
  return `${text.slice(0, -1)},"usig":"${sig}"}`;
}
/** The signed result's object if `raw` is one the node key signed, else null. Exactly the trailing `usig` member is stripped and the bytes are verified as received: no canonicalisation. */
export function openSignedResult(raw, nodeKey) {
  const m = USIG_TAIL.exec(raw);
  if (!m) return null;
  const text = `${raw.slice(0, raw.length - m[0].length)}}`;
  if (!edVerifyHex(nodeKey, resultMessage(text), m[1])) return null;
  try {
    const obj = JSON.parse(text);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}
/**
 * The nonce a Backend issues with an enrolment, for the device to sign at the bind: 128 bits as 32 lowercase hex characters,
 * within the firmware's `[0-9A-Za-z._-]{1,32}`. Synthetic: derived here so that cases can sign it. A real Backend must not
 * derive it: it draws 128 bits from a CSPRNG for each enrolment, uses them once and for that enrolment only. A predictable
 * nonce lets someone with brief cable access get a signed `hello` for a future enrolment and bind later without the device.
 */
export const nonceFor = (instance, enrolmentId) => sha(`binding-nonce|${instance}|${enrolmentId}`).slice(0, 32);
/**
 * The local unlock secret an enrolment's bind answer carries when the Deployment issues them: 32 bytes as 64 lowercase hex characters, which is how
 * the firmware reads it. Synthetic: derived here so that cases are reproducible. A real Backend draws 32 bytes from a CSPRNG for each device, hands
 * them over in the bind answer once and stores them as a secret.
 */
export const unlockSecretFor = (deployment, enrolmentId) => sha(`unlock-secret|${deployment}|${enrolmentId}`);
/** The display fingerprint of a device identity: a hash of its node key. */
export const fingerprintOf = (nodeKey) => `fp-${sha(`node-key|${nodeKey}`).slice(0, 16)}`;

const FP = /^fp-[a-z0-9-]{4,32}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SIG64 = /^[A-Za-z0-9+/]{86}==$/;
const NONCE = /^[0-9a-f]{32}$/;
/** The members of a device that hold what the device claimed in an unsigned `hello`, as it reported them. */
export const REPORTED = ['hardware', 'firmware_version', 'capabilities'];
/** A device's refusal code, as the firmware names it; `wrong_device` ends the enrolment, any other is reported and the enrolment stays bound. */
const DEVICE_REFUSAL = /^[a-z][a-z0-9_]{0,47}$/;
/** A device's reason for refusing a key of a configuration job, as the firmware names it (`remote-limited`, `not-found`). */
const CONFIG_REFUSAL = /^[a-z][a-z0-9_-]{0,47}$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
/** A board's display name: printable ASCII, 1 to 64 characters; never parsed, never an identifier, not stable per board. */
const HARDWARE = /^[\x20-\x7e]{1,64}$/;

// ---- the steps of an enrolment: ordered, typed requests the device takes over the cable before `deployment.provision`
/** The kinds of step, as the firmware's step-by-step enrolment lists its requests: Wi-Fi where the board has it, then a broker profile and its anchor. */
export const STEP_KINDS = ['broker_profile', 'ca_anchor', 'wifi_profile'];
/** The kinds the Backend issues in `before`. The person's own Wi-Fi comes first and is never the Backend's: it has no such step to give. */
/** The capability the device's `hello` lists if and only if its build has MQTT (the firmware's device interface rule): the signal the provisioning follows. */
export const MQTT_CAPABILITY = 'mqtt.profile.anchor';
export const ISSUED_STEP_KINDS = ['broker_profile', 'ca_anchor'];
/** The keys of `mqtt.profile.<n>.*` the firmware documents, with the kind of value each takes here; no other key is a step's. */
export const BROKER_PROFILE_KEYS = { type: 'string', host: 'string', port: 'integer', tls: 'boolean', transport: 'string', path: 'string', site: 'string', user: 'string', pwd: 'string', priority: 'integer' };
/** The members a step may carry, by kind. `keys` of a broker profile are the firmware's; the anchor carries exactly one of `ca` and `fingerprint`. */
export const STEP_MEMBERS = { broker_profile: ['step', 'kind', 'profile', 'keys'], ca_anchor: ['step', 'kind', 'profile', 'ca', 'fingerprint'], wifi_profile: ['step', 'kind', 'profile', 'ssid', 'pwd', 'priority'] };
/** What the firmware keeps write-only, by kind of step: marked secret in the schema, for a client never to render, log or store. */
export const SECRET_STEP_FIELDS = { broker_profile: ['user', 'pwd'], wifi_profile: ['pwd'] };
/** The longest CA the device takes as one request, in characters of base64 DER (`ca_begin`, `ca_add` and `ca_end` carry a longer one in pieces, which this contract does not model). */
export const CA_MAX_CHARS = 1920;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The (synthetic) CA anchor a Deployment gives: not a certificate, only text that is base64 as a DER would be, derived from the Deployment's id so that cases can name it. */
export const syntheticCa = (deploymentId) => Buffer.from(`SYNTHETIC-CA-ANCHOR-${sha(`ca|${deploymentId}`).slice(0, 32)}`, 'utf8').toString('base64');
const byteLen = (v) => Buffer.byteLength(v, 'utf8');
/** What is wrong with one step, as a list of sentences (empty when it is right): a kind that is not one, a member the firmware does not document, a key outside the firmware's ten or of the wrong kind of value, an anchor with both or neither of `ca` and `fingerprint`, a value out of its bound. */
export function stepProblems(step) {
  if (step === null || typeof step !== 'object' || Array.isArray(step)) return ['a step is not an object'];
  if (!STEP_KINDS.includes(step.kind)) return [`a step of the kind ${step.kind}, which is not one of ${STEP_KINDS.join(', ')}`];
  const bad = [];
  for (const k of Object.keys(step)) if (!STEP_MEMBERS[step.kind].includes(k)) bad.push(`a ${step.kind} step carries ${k}, which the firmware does not document`);
  if (!Number.isInteger(step.profile) || step.profile < 0) bad.push('the profile is not a number from 0');
  if (step.kind === 'broker_profile') {
    const keys = step.keys;
    if (keys === null || typeof keys !== 'object' || Array.isArray(keys) || Object.keys(keys).length === 0) bad.push('a broker profile has no keys');
    else {
      for (const [k, v] of Object.entries(keys)) {
        if (!Object.hasOwn(BROKER_PROFILE_KEYS, k)) bad.push(`the broker profile key ${k} is not one the firmware documents`);
        else if (BROKER_PROFILE_KEYS[k] === 'integer' ? !Number.isInteger(v) || v < 0 : typeof v !== BROKER_PROFILE_KEYS[k]) bad.push(`the broker profile key ${k} is not a ${BROKER_PROFILE_KEYS[k]}`);
      }
      if (Number.isInteger(keys.port) && (keys.port < 1 || keys.port > 65535)) bad.push('the port is outside 1 to 65535');
    }
  } else if (step.kind === 'ca_anchor') {
    const hasCa = step.ca !== undefined;
    const hasFp = step.fingerprint !== undefined;
    if (hasCa === hasFp) bad.push('an anchor carries exactly one of ca and fingerprint');
    if (hasCa && (typeof step.ca !== 'string' || !BASE64.test(step.ca) || step.ca.length > CA_MAX_CHARS)) bad.push(`the CA is not base64 of at most ${CA_MAX_CHARS} characters`);
    if (hasFp && (typeof step.fingerprint !== 'string' || step.fingerprint.length < 1 || step.fingerprint.length > 128)) bad.push('the fingerprint is not 1 to 128 characters');
  } else {
    if (typeof step.ssid !== 'string' || step.ssid.length < 1 || byteLen(step.ssid) > 32) bad.push('the ssid is not 1 to 32 bytes');
    if (typeof step.pwd !== 'string' || step.pwd.length > 128) bad.push('the Wi-Fi secret is not a string of at most 128 characters');
    if (step.priority !== undefined && (!Number.isInteger(step.priority) || step.priority < 0)) bad.push('the priority is not a number from 0');
  }
  return bad;
}
/**
 * What is wrong with the provisioning a bind hands out, as a list of sentences: its steps are numbered from 1 in order, are all
 * of a kind the Backend issues (the person's own Wi-Fi is not among them), each broker profile is written once, each anchor
 * names a broker profile written before it, and every profile that `broker_roles` names exists among the steps, because the
 * device refuses `deployment.provision` with `bad_broker_roles` for one it does not hold. A device whose `hello` does not list
 * `mqtt.profile.anchor` (no MQTT in its build) is given no step and no `broker_roles` at all: `capabilities` are the ones its
 * `hello` listed, and the rules of the broker apply only to a device that lists it.
 */
export function provisioningProblems(p, capabilities = [MQTT_CAPABILITY]) {
  const bad = [];
  if (!capabilities.includes(MQTT_CAPABILITY)) {
    if (p.before.length > 0) bad.push(`the device lists no ${MQTT_CAPABILITY}, so it is given no step before deployment.provision`);
    if (Object.hasOwn(p.deployment, 'broker_roles')) bad.push(`the device lists no ${MQTT_CAPABILITY}, so its deployment has no broker_roles`);
    return bad;
  }
  const profiles = new Set();
  p.before.forEach((s, i) => {
    for (const m of stepProblems(s)) bad.push(`step ${i + 1}: ${m}`);
    if (s.step !== i + 1) bad.push(`step ${i + 1} is numbered ${s.step}`);
    if (!ISSUED_STEP_KINDS.includes(s.kind)) bad.push(`step ${i + 1} is a ${s.kind}, which the Backend does not issue`);
    if (s.kind === 'broker_profile') {
      if (profiles.has(s.profile)) bad.push(`step ${i + 1} writes profile ${s.profile} again`);
      profiles.add(s.profile);
    }
    if (s.kind === 'ca_anchor' && !profiles.has(s.profile)) bad.push(`step ${i + 1} anchors profile ${s.profile}, which no step before it writes`);
  });
  const roles = p.deployment.broker_roles;
  if (!Array.isArray(roles)) bad.push(`the device lists ${MQTT_CAPABILITY}, so its deployment has broker_roles`);
  const named = new Set();
  for (const r of Array.isArray(roles) ? roles : []) {
    if (!profiles.has(r.profile)) bad.push(`broker_roles names profile ${r.profile}, which no step writes: the device refuses it (bad_broker_roles)`);
    if (named.has(r.profile)) bad.push(`broker_roles names profile ${r.profile} twice`);
    named.add(r.profile);
  }
  return bad;
}

export class Backend {
  constructor(setup) {
    this.id = setup.deployment_id;
    this.version = setup.version ?? DOCUMENT_VERSION;
    /** This peer's instance id. A Deployment of several peers is several of these over the same world. */
    this.instance = setup.instance ?? 'peer-a';
    this.lamport = 0;
    this.seq = 0;
    this.applied = new Map();
    this.seenStamps = new Set();
    this.now = setup.now ?? 1000000;
    this.users = clone(setup.users);
    this.fleets = clone(setup.fleets);
    /** How this Backend keeps membership (`parameters.membership`): `recorded` keeps each fleet's members as its own records; `assignment` keeps none apart from assignment, and a member is exactly an account assigned a device of the fleet (`dm-members`). */
    this.membership = setup.membership ?? MEMBERSHIP;
    this.devices = clone(setup.devices ?? {});
    this.releases = clone(setup.releases ?? {});
    this.features = { downgrade: false, ...(setup.features ?? {}) };
    this.revs = new Map();
    this.previews = new Map();
    this.enrolments = new Map();
    this.idem = new Map();
    this.jobs = [];
    this.audit = [];
    this.events = [];
    this.counters = { req: 0, aud: 0, prv: 0, job: 0, enr: 0, dev: 0, tail: 0, tev: 0, aoff: 0, cst: 0, inv: 0 };
    /** The device assignment offers made at this peer, by id, each with every state it has been in. */
    this.offers = new Map();
    /** Each accept that assigned a device: the offer, the account, and whether its offerer held `device.assign` then. */
    this.accepts = [];
    this.auditDown = false;
    /** The contests of device ids: opened by a refused claim on a bound id, closed by an Instance Admin. */
    this.contests = new Map();
    this.invitations = new Map();
    this.invitationLog = [];
    this.refusedClaims = new Set();
    /** Whether this Deployment hands each device it provisions a local unlock secret (the firmware's authority contract, sections 6.1 and 10). */
    this.unlockSecrets = setup.unlock_secret === true;
    // the life of an invitation, and so of an offer made to an address: the identity module's seven days, or the less a Deployment sets
    this.invitationTtl = setup.invitation_ttl_s ?? INVITATION_TTL_S;
    /** Whether the release catalogue cannot be read: the releases of a device are not listed and the release of an update is not resolved, each `unavailable`. */
    this.catalogueDown = false;
    /** The line of each console job, kept apart from it and only until it is sent: it is the caller's own text. */
    this.consoleLines = new Map();
    /** The live log subscriptions this peer serves. */
    this.tails = new Map();
    /** The debug tails this peer serves (their ids share the numbering of the live log subscriptions). */
    this.dtails = new Map();
    /** Audit entries owed by an end of a subscription made while the audit was down: written as soon as it is back. */
    this.owedAudit = [];
    this.ignored = 0;
  }

  // ---- helpers shared by the operations
  next(kind) { return `${kind}-${++this.counters[kind]}`; }
  fail(code, message) {
    return { status: ERRORS[code], error: { code, message: message ?? code.replaceAll('_', ' '), request_id: `req-${++this.counters.req}`, retryable: code === 'unavailable' } };
  }
  ok(status, body) { return { status, body }; }
  revOf(device) { return this.revs.get(device) ?? 0; }
  bump(device) { this.revs.set(device, this.revOf(device) + 1); }
  isAdmin(u) { return this.users[u]?.admin === true; }
  owns(u, fleet) { return this.fleets[fleet]?.owners.includes(u) === true; }
  /** The members of a fleet as this Backend counts them: its recorded members, or, for a Backend that keeps none, the accounts assigned a device of the fleet. */
  membersOf(fleet) {
    if (this.membership === 'recorded') return this.fleets[fleet]?.members ?? [];
    return [...new Set(Object.values(this.devices).filter((d) => d.fleet === fleet && d.removed !== true && d.assigned).map((d) => d.assigned))];
  }
  isMember(u, fleet) { return this.fleets[fleet] !== undefined && this.membersOf(fleet).includes(u); }
  ownedFleets(u) { return Object.keys(this.fleets).filter((f) => this.owns(u, f)); }
  enabled(u) { return u !== SYSTEM && this.users[u] !== undefined && this.users[u].disabled !== true; }
  /** Who is asking. A session of a disabled or unknown user is not a session. */
  session(actor) { return this.enabled(actor) ? actor : null; }
  assignedCount(user) { return Object.values(this.devices).filter((d) => d.assigned === user).length; }
  allowed(operation, held) { return OPERATIONS[operation].allow.some((p) => held.has(p)); }
  /** The lifecycle state of a device: `active` unless its credentials were revoked or it was reported lost. */
  lifecycleOf(dev) { return dev.lifecycle ?? 'active'; }
  /** Whether a device's credentials are accepted: it is not revoked, not lost and not removed. */
  live(dev) { return this.lifecycleOf(dev) === 'active' && dev.removed !== true; }
  /** Whether an operation may still be asked of a device whose credentials are revoked: a read of the Backend's own records, its removal, and a report that a revoked device is lost. Anything that would send to it, or treat it as live, may not. */
  stillAllowed(operation, dev) {
    // a device whose id is contested is read, and nothing is sent to it or done through it until an Instance Admin has decided
    // (the owner of the fleet may still cut it off: removing, revoking and reporting it lost de-escalate, and are never blocked)
    if (dev.contested === true && OPERATIONS[operation].kind !== 'direct' && !OWNER_ESCAPES.includes(operation)) return false;
    if (this.live(dev)) return true;
    return OPERATIONS[operation].kind === 'direct' || operation === 'device.remove' || (operation === 'device.report_lost' && this.lifecycleOf(dev) === 'revoked');
  }
  /** The refusal of an operation that may not be asked of a device: `device_contested` while it is live and its id is contested, else `device_revoked`. */
  denyCode(dev) { return dev.contested === true && this.live(dev) ? 'device_contested' : 'device_revoked'; }
  /** Whether an account may hold a device of this fleet: an enabled owner or member of it. */
  inFleet(u, fleetId) { return this.enabled(u) && (this.owns(u, fleetId) || this.isMember(u, fleetId)); }
  /** The destination of a move, looked up as any fleet is: no relation is `not_found`, a relation without owning it is `forbidden`. */
  destination(actor, fleetId) {
    const o = this.openFleet(actor, fleetId);
    if (o.err) return o.err;
    if (!this.owns(actor, fleetId)) return this.fail('forbidden');
    return null;
  }
  /** Whether a device is busy for a move: an update is open on it, or a job that has not ended, other than the device-side step of an assignment, waits or runs. */
  busyForMove(deviceId, dev) {
    return Boolean(dev.update) || this.jobs.some((j) => j.device_id === deviceId && !TERMINAL.includes(j.state) && j.operation !== 'device.assign' && j.operation !== 'device.unassign');
  }

  /** Whether the device exists, whether the caller has any relation to it, and which principals the caller holds toward it. */
  standing(actor, deviceId) {
    const dev = this.devices[deviceId];
    const held = new Set();
    // a removed device is in no fleet: no caller, an Instance Admin included, is told it exists
    if (!dev || dev.removed === true) return { exists: false, related: false, held };
    // a device whose credentials are revoked has no assignee: nothing, a federated put included, gives one back
    if (dev.assigned === actor && this.live(dev)) held.add('assigned_user');
    if (this.owns(actor, dev.fleet)) held.add('fleet_owner');
    if (this.isAdmin(actor)) held.add('instance_admin');
    const related = held.size > 0 || this.isMember(actor, dev.fleet);
    return { exists: true, related, held, dev };
  }
  /** The common start of every operation on a device: a session, then a device the caller may know of. */
  open(actor, deviceId) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    const s = this.standing(actor, deviceId);
    if (!s.exists || !s.related) return { err: this.fail('not_found') };
    return { s, dev: s.dev };
  }
  /** The same for a fleet: its owners, its members and an Instance Admin know it exists. */
  openFleet(actor, fleetId) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    const f = this.fleets[fleetId];
    if (!f || !(this.owns(actor, fleetId) || this.isMember(actor, fleetId) || this.isAdmin(actor))) return { err: this.fail('not_found') };
    return { fleet: f };
  }
  /** The principals a caller holds toward a fleet: `fleet_owner` when they own it, `instance_admin` when they are one. Being a member holds none. */
  fleetHeld(actor, fleetId) {
    const held = new Set();
    if (this.owns(actor, fleetId)) held.add('fleet_owner');
    if (this.isAdmin(actor)) held.add('instance_admin');
    return held;
  }
  availability(operation, dev) {
    if (!this.stillAllowed(operation, dev)) return { availability: 'unsupported', reason: this.live(dev) ? REASONS.contested : REASONS.revoked };
    if (READ_OPS[operation]) return dev.capabilities.includes(READ_OPS[operation]) ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_capability };
    if (operation === 'firmware.update') {
      // with no version reported, no release can be shown to be newer than the one it runs: no update is offered
      if (this.versionOf(dev) === null) return { availability: 'unsupported', reason: REASONS.no_version };
      return dev.capabilities.some((c) => c === 'update.ota' || c === 'update.serial_dfu') ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_capability };
    }
    if (operation === 'device.assign' || operation === 'device.unassign' || OFFER_OPERATIONS.includes(operation)) return dev.role === 'companion' ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.role };
    if (CONFIG_KINDS[operation]) {
      if (!CONFIG_KINDS[operation].roles.includes(dev.role)) return { availability: 'unsupported', reason: REASONS.role };
      return dev.capabilities.includes(CONFIG_KINDS[operation].capability) ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_capability };
    }
    if (operation === 'device.reboot') return dev.capabilities.includes(REBOOT_CAPABILITY) ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_capability };
    // the Console is unsupported until the device lists the firmware's signed cli.run, and the live log until it lists its logs stream
    if (operation === 'console.run') return dev.capabilities.includes(CONSOLE_CAPABILITY) ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_cli_run };
    if (operation === 'logtail.subscribe') return dev.capabilities.includes(LOGTAIL_CAPABILITY) ? { availability: 'available' } : { availability: 'unsupported', reason: REASONS.no_log_stream };
    return { availability: 'available' };
  }
  writeAudit(actor, action, ids = {}, at = this.now) {
    const entry = { id: `aud-${++this.counters.aud}`, at, actor_id: actor, action, ...Object.fromEntries(Object.entries(ids).filter(([, v]) => v !== undefined && v !== null)), request_id: `req-${++this.counters.req}` };
    this.audit.push(entry);
    return entry.id;
  }
  /** One federated assignment put: the device's one assignee, stamped by this peer. */
  emitAssignment(deviceId, userId) {
    const dev = this.devices[deviceId];
    const stamp = `${++this.lamport}@${this.instance}:${++this.seq}`;
    this.events.push({ kind: 'assignment', entity: deviceId, stamp, data: { device_id: deviceId, fleet_id: dev.fleet, user_id: userId } });
    this.applied.set(deviceId, stamp);
  }
  /** Whether this peer holds the connection to the device: the only peer that can deliver the device-side step. */
  holds(dev) { return dev.connection_peer === this.instance; }
  /**
   * The system-initiated unassignment: an account of this Deployment was disabled on this peer (the Admin API's confirmed disable, whose
   * federated revocation is `revocation_id`). Every device assigned to the account is unassigned at once, with the same job, states, lifetime
   * and audit entry as an owner's unassignment, made by `system` and with no preview or confirmation token: the disable was already
   * confirmed. Nothing waits for the device. It is not an operation of the API: no request reaches it. A device being updated is
   * unassigned all the same. The identity-retirement job is made here only when this peer holds the device's connection; otherwise the
   * assignment put carries the unassignment and the peer that holds the connection (now or later) makes the job (`retirePending`).
   * The Admin API refuses a disable with 503 while the audit is down, so this is never reached then; a call anyway changes nothing
   * (`deferred` names the devices) and the disable is made again by the Admin API when it can.
   */
  accountDisabled(userId, { revocation_id: revocationId } = {}) {
    const unassigned = [];
    const deferred = [];
    if (this.users[userId] === undefined || typeof revocationId !== 'string') return { unassigned, deferred };
    this.users[userId].disabled = true;
    for (const [deviceId, dev] of Object.entries(this.devices)) {
      if (dev.assigned !== userId) continue;
      if (this.auditDown) { deferred.push(deviceId); continue; }
      dev.assigned = null;
      dev.identity_sync = 'pending';
      this.emitAssignment(deviceId, null);
      const stamp = this.applied.get(deviceId);
      const ids = { device_id: deviceId, fleet_id: dev.fleet, target_user_id: userId, revocation_id: revocationId };
      if (this.holds(dev)) {
        const job = this.makeJob('device.unassign', SYSTEM, dev, deviceId, { user_id: userId }, JOB_TTL_S);
        job.assignment_stamp = stamp;
        ids.job_id = job.id;
      }
      // the debt stays until a job for this put has left `accepted`: one that expires undelivered does not pay it
      dev.retire = { stamp, was: userId };
      this.bump(deviceId);
      this.writeAudit(SYSTEM, 'device_unassigned', ids);
      unassigned.push(deviceId);
    }
    return { unassigned, deferred };
  }
  /**
   * The system withdrawal of a removed account's offers: the settings and fleet scopes contract removed an account (a member or a
   * co-owner) from a fleet on this peer. The account leaves the fleet's members and owners, and every pending offer to it of a device
   * in that fleet is withdrawn at once, by `system`, each with one `offer_withdrawn` entry that names the device, the fleet, the offer
   * and the account, and no preview: the removal was that contract's to confirm, and an offer the account can no longer accept must
   * not stay in its list until it expires. Its offers of devices in other fleets and the offers to other accounts are untouched. It is
   * not an operation of the API: no request reaches it. With the audit down no offer is withdrawn (`deferred` names them) and the
   * removal is reported again when the audit is back; the trigger made again with nothing pending does nothing.
   */
  memberRemoved(userId, fleetId) {
    const withdrawn = [];
    const deferred = [];
    const fleet = this.fleets[fleetId];
    if (this.users[userId] === undefined || fleet === undefined) return { withdrawn, deferred };
    fleet.members = fleet.members.filter((u) => u !== userId);
    fleet.owners = fleet.owners.filter((u) => u !== userId);
    for (const o of this.offers.values()) {
      if (o.account_id !== userId || this.offerState(o) !== 'pending') continue;
      if (this.devices[o.device_id]?.fleet !== fleetId) continue;
      if (this.auditDown) { deferred.push(o.id); continue; }
      this.closeOffer(o, 'withdrawn');
      this.writeAudit(SYSTEM, 'offer_withdrawn', { device_id: o.device_id, fleet_id: fleetId, offer_id: o.id, target_user_id: userId });
      withdrawn.push(o.id);
    }
    return { withdrawn, deferred };
  }
  /**
   * The identity-retirement jobs this peer owes: for each device it holds the connection to, whose unassignment put is still the current
   * assignment and for which no job was made for that put (at this peer, by an owner's apply or earlier), one `device.unassign` job by
   * `system`, audited as a job requested. A put that is no longer current (the device was assigned again) is dropped. With the audit
   * down nothing is made and the debt stays: the peer runs this again when the audit is back and whenever a device connects.
   */
  retirePending(deviceId) {
    const retired = [];
    for (const id of deviceId === undefined ? Object.keys(this.devices) : [deviceId]) {
      const dev = this.devices[id];
      if (!dev?.retire) continue;
      if (dev.retire.stamp !== this.applied.get(id)) { dev.retire = null; continue; }
      if (!this.holds(dev)) continue;
      const prior = this.identityJob(id, 'device.unassign', dev.retire.stamp);
      if (prior) { if (prior.state !== 'accepted') dev.retire = null; continue; }
      if (this.auditDown) continue;
      const job = this.makeJob('device.unassign', SYSTEM, dev, id, { user_id: dev.retire.was }, JOB_TTL_S);
      job.assignment_stamp = dev.retire.stamp;
      this.writeAudit(SYSTEM, 'job_requested', { device_id: id, fleet_id: dev.fleet, job_id: job.id, target_user_id: dev.retire.was });
      retired.push(id);
    }
    return { retired };
  }
  /**
   * The identity jobs of assignments this peer owes: for each device it holds the connection to, whose assignment put is still the
   * current assignment and for which no `device.assign` job names that put at this peer (an owner's apply here, or an earlier one), one
   * `device.assign` job by `system` that gives the device the assignee's identity, audited as a job requested. A put that is no longer
   * current is dropped. With the audit down nothing is made and the debt stays, as for a retirement.
   */
  assignPending(deviceId) {
    const assigned = [];
    for (const id of deviceId === undefined ? Object.keys(this.devices) : [deviceId]) {
      const dev = this.devices[id];
      if (!dev?.grant) continue;
      if (dev.grant.stamp !== this.applied.get(id)) { dev.grant = null; continue; }
      if (!this.holds(dev)) continue;
      const prior = this.identityJob(id, 'device.assign', dev.grant.stamp);
      if (prior) { if (prior.state !== 'accepted') dev.grant = null; continue; }
      if (this.auditDown) continue;
      const job = this.makeJob('device.assign', SYSTEM, dev, id, { user_id: dev.grant.user }, JOB_TTL_S);
      job.assignment_stamp = dev.grant.stamp;
      this.writeAudit(SYSTEM, 'job_requested', { device_id: id, fleet_id: dev.fleet, job_id: job.id, target_user_id: dev.grant.user });
      assigned.push(id);
    }
    return { assigned };
  }
  /**
   * This peer's identity job for one assignment put, unless it expired: a job that expired was never delivered (only an `accepted`
   * job expires), so it paid nothing and the debt is still owed. Any other job for the put, waiting or settled, is the one job.
   */
  identityJob(deviceId, operation, stamp) {
    return this.jobs.find((j) => j.device_id === deviceId && j.operation === operation && j.assignment_stamp === stamp && j.state !== 'expired');
  }
  /** The device is now connected to this peer. It may owe the identity job of an assignment or an unassignment made while no peer held the connection. */
  deviceConnected(deviceId) {
    const dev = this.devices[deviceId];
    // a device whose credentials are revoked is not taken as connected, as its hello is not
    if (!dev || !this.live(dev)) return { retired: [], assigned: [] };
    dev.connection_peer = this.instance;
    this.markOnline(dev);
    return { ...this.retirePending(deviceId), ...this.assignPending(deviceId) };
  }
  /** An assignment received through federation changes the state of its device like a local change: the later stamp wins and a preview made before it is stale. */
  receive(ev) {
    if (this.seenStamps.has(ev.stamp) || stampOf(ev.stamp).origin === this.instance) return { received: false };
    this.seenStamps.add(ev.stamp);
    this.lamport = Math.max(this.lamport, stampOf(ev.stamp).lamport);
    const dev = this.devices[ev.entity];
    if (!dev) return { received: true, applied: false, reason: 'unknown_device' };
    // a device removed at this peer is no device here any more: a put for it changes nothing
    if (dev.removed === true) return { received: true, applied: false, reason: 'removed' };
    const held = this.applied.get(ev.entity);
    const wins = held === undefined || compareStamps(ev.stamp, held) > 0;
    if (wins) {
      const was = dev.assigned;
      // the stamp is kept, so that the peers converge on it; a device whose credentials are revoked here takes no assignee from it, and owes no identity job
      dev.assigned = this.live(dev) ? ev.data.user_id : null;
      this.applied.set(ev.entity, ev.stamp);
      this.bump(ev.entity);
      if (!this.live(dev)) return { received: true, applied: true };
      // an unassignment owes the device a retirement of its identity; the peer that holds the connection makes the job, now or when it gets it
      if (ev.data.user_id === null && was) { dev.identity_sync = 'pending'; dev.retire = { stamp: ev.stamp, was }; this.retirePending(ev.entity); }
      // an assignment owes the device the assignee's identity, made by the peer that holds the connection in the same way
      if (ev.data.user_id !== null) { dev.identity_sync = 'pending'; dev.grant = { stamp: ev.stamp, user: ev.data.user_id }; this.assignPending(ev.entity); }
    }
    return { received: true, applied: wins };
  }

  // ---- jobs, in the states of the job lifecycle contract
  makeJob(operation, actor, dev, deviceId, args, ttl) {
    const job = {
      id: this.next('job'), operation, device_id: deviceId, fleet_id: dev.fleet, caller: actor, state: 'accepted', created_at: this.now, updated_at: this.now,
      expires_at: this.now + ttl, peer_id: this.instance, outcome: null, cancel_requested_at: null, args, deliveries: 0, dispatched_at: null, last_event_at: null, result: null, history: ['accepted'], progress: null, update: null,
    };
    this.jobs.push(job);
    return job;
  }
  move(job, to, reason) {
    job.state = to;
    job.updated_at = this.now;
    job.history.push(to);
    if (TERMINAL.includes(to)) job.outcome = { reason, device_status: null, at: this.now };
    // a change the device never gave its word on is unknown when the job may have reached it, and refused when it never left
    if (TERMINAL.includes(to) && job.config) for (const ch of job.config.changes) if (ch.outcome === 'pending') { if (to === 'unknown' || to === 'failed') ch.outcome = 'unknown'; else { ch.outcome = 'refused'; ch.reason = 'not_delivered'; } }
    if (TERMINAL.includes(to) && job.reboot && to !== 'succeeded') job.reboot.phase = 'not_confirmed';
    if (TERMINAL.includes(to) && job.console) {
      // a line is kept only until it is sent; a job that ended without the device's word may have run it (unknown) or never left (refused)
      this.consoleLines.delete(job.id);
      if (job.console.outcome === 'pending') { if (to === 'unknown' || to === 'failed') job.console.outcome = 'unknown'; else { job.console.outcome = 'refused'; job.console.refusal = 'not_delivered'; } }
    }
  }
  /** The job as its creator reads it. The result is the creator's while they still hold the right to the device; after that it is withheld. */
  jobView(job) {
    const dev = this.devices[job.device_id];
    const still = dev ? this.standing(job.caller, job.device_id).held : new Set();
    const mayRead = OPERATIONS[job.operation]?.allow.some((p) => still.has(p)) === true;
    const v = {
      id: job.id, operation: job.operation, device_id: job.device_id, fleet_id: job.fleet_id, state: job.state, created_at: job.created_at, updated_at: job.updated_at, expires_at: job.expires_at,
      peer_id: job.peer_id, caller_id: job.caller, outcome: job.outcome ? { ...job.outcome } : null, cancel_requested_at: job.cancel_requested_at, args: clone(job.args),
    };
    if (job.progress) v.progress = clone(job.progress);
    if (job.update) v.update = clone(job.update);
    // the outcome of each change and of a reboot is the creator's while they still hold the right to the device, as a result is; after that it is withheld
    if (job.config && mayRead) v.config = clone(job.config);
    if (job.reboot && mayRead) v.reboot = clone(job.reboot);
    if (job.console && mayRead) v.console = clone(job.console);
    if ((job.config || job.reboot || job.console) && !mayRead) v.result_withheld = true;
    if (job.enrolment_id) v.enrolment_id = job.enrolment_id;
    if (job.result !== null) { v.result = mayRead ? clone(job.result) : null; if (!mayRead) v.result_withheld = true; }
    return v;
  }
  /** An owned job that has stayed queued for the job lifetime becomes expired, and one that was dispatched and never settled becomes unknown at the abandon deadline. */
  sweepJobs() {
    this.sweepTails();
    let expired = 0;
    let abandoned = 0;
    for (const job of this.jobs) {
      if (job.state === 'accepted' && this.now >= job.expires_at) {
        this.move(job, 'expired', 'expiry');
        if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'expired';
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');
        this.writeAudit(this.instance, 'job_expired', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
        expired++;
      } else if ((job.state === 'dispatched' || job.state === 'running') && this.now >= (job.last_event_at ?? job.dispatched_at) + (job.enrolment_id ? ENROLMENT_TTL_S : ABANDON_S)) {
        this.move(job, 'unknown', 'abandon_deadline');
        if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'failed';
        // the Backend does not know what the device did, so the device stays busy until it says hello or its agent reports
        if (job.operation === 'firmware.update') { job.update.phase = 'unknown'; this.devices[job.device_id].update.phase = 'unknown'; this.bump(job.device_id); }
        abandoned++;
      }
    }
    return { expired, abandoned };
  }
  closeUpdate(job, phase) {
    if (job.update) job.update.phase = phase;
    const dev = this.devices[job.device_id];
    if (dev?.update?.job_id === job.id) { dev.update = null; this.bump(job.device_id); }
  }
  /** The peer that accepted a job owns it and is the only one that delivers it, and only while it holds a connection to the device and a route to it. The authority of the caller is checked again first. */
  deliver(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { delivered: false, reason: 'not_owner' };
    this.sweepJobs();
    if (job.state === 'expired') return { delivered: false, reason: 'expired' };
    if (job.operation === 'device.enrol') return { delivered: false, reason: 'not_deliverable' };
    if (job.state !== 'accepted') return { delivered: false, reason: TERMINAL.includes(job.state) ? 'terminal' : 'already_sent' };
    const dev = this.devices[job.device_id];
    // nothing is ever sent to a device whose credentials are revoked (none of its jobs waits, but this holds whatever the queue)
    if (dev && !this.live(dev)) return { delivered: false, reason: 'revoked' };
    const identityJob = job.operation === 'device.assign' || job.operation === 'device.unassign';
    if (!identityJob) {
      const held = this.standing(job.caller, job.device_id).held;
      if (!this.session(job.caller) || !dev || dev.fleet !== job.fleet_id || !this.allowed(job.operation, held)) {
        this.move(job, 'refused', 'authority');
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');
        this.writeAudit(this.instance, 'job_refused', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
        return { delivered: false, reason: 'authority' };
      }
    }
    if (dev.connection_peer !== this.instance || dev.online !== true) return { delivered: false, reason: 'no_connection' };
    if (identityJob && job.assignment_stamp !== this.applied.get(job.device_id)) {
      // the put this job carries is no longer the device's assignment: delivering it would give the device an identity it must not hold
      this.move(job, 'refused', 'nothing_ran');
      this.writeAudit(this.instance, 'job_refused', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
      return { delivered: false, reason: 'superseded' };
    }
    if (job.operation === 'firmware.update' && job.args.method === 'serial_dfu' && dev.hold?.serial_dfu !== true) return { delivered: false, reason: 'no_route' };
    job.deliveries++;
    job.dispatched_at = this.now;
    // a reboot is proven by a boot counter higher than the one the device had when the request left
    if (job.reboot) job.boot_at_dispatch = Number.isInteger(dev.boot) ? dev.boot : null;
    this.move(job, 'dispatched');
    if (job.console) {
      // the line leaves as typed, as the firmware's signed cli.run, and the Backend keeps it no longer
      const line = this.consoleLines.get(job.id);
      this.consoleLines.delete(job.id);
      return { delivered: true, request: { op: 'cli.run', line } };
    }
    return { delivered: true };
  }
  /**
   * What the device (or the agent that holds it) reports about a job: `open`, `result`, `failed`, `refused`, `unknown`, `cancelled`,
   * an update `phase`, the `hello` that attests the version it now runs, and `needs_recovery`. A result for a job that is already terminal is ignored and counted.
   */
  deviceEvent(jobId, ev) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { applied: false, reason: 'not_owner' };
    const ignore = (reason) => { this.ignored++; return { applied: false, reason }; };
    const dev = this.devices[job.device_id];
    // nothing a device whose credentials are revoked says is accepted, nor what its agent reports of it
    if (dev && !this.live(dev)) return ignore('revoked');
    if (job.state === 'unknown' && job.operation === 'firmware.update' && dev.update?.job_id === job.id && ev.kind === 'needs_recovery') {
      // an agent's report that the transfer was cut after the erase: the job stays unknown, the device is marked and is no longer waited for
      job.update.recovery = { required: true, method: 'uf2_copy' };
      dev.update = null;
      dev.needs_recovery = true;
      this.bump(job.device_id);
      this.writeAudit(this.instance, 'recovery_flagged', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
      return { applied: true, state: job.state };
    }
    if (TERMINAL.includes(job.state)) return ignore('terminal');
    if (job.state === 'accepted') return ignore('not_dispatched');
    const settle = (to, reason) => { this.move(job, to, reason); if (job.outcome) job.outcome.device_status = ev.kind; };
    switch (ev.kind) {
      case 'open':
        job.last_event_at = this.now;
        if (job.state === 'dispatched') this.move(job, 'running');
        if (job.reboot) job.reboot.phase = 'rebooting';
        return { applied: true, state: job.state };
      case 'result': {
        if (CONFIG_KINDS[job.operation]) return this.configResult(job, dev, ev);
        if (job.console) return this.consoleResult(job, dev, ev);
        if (!READ_OPS[job.operation] && job.operation !== 'device.assign' && job.operation !== 'device.unassign') return ignore('wrong_result');
        if (READ_OPS[job.operation]) { if (ev.data?.kind !== job.operation.split('.')[0]) return ignore('wrong_result'); job.result = clone(ev.data); }
        if (job.operation === 'device.assign' || job.operation === 'device.unassign') { dev.identity_sync = 'done'; this.bump(job.device_id); }
        settle('succeeded', 'device_final');
        return { applied: true, state: job.state };
      }
      case 'failed':
        settle('failed', 'device_final');
        if (job.operation === 'firmware.update') { this.closeUpdate(job, 'failed'); this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id }); }
        if (job.operation === 'device.assign' || job.operation === 'device.unassign') { dev.identity_sync = 'failed'; this.bump(job.device_id); }
        return { applied: true, state: job.state };
      case 'refused':
        // a console line is refused only in the device's signed result, which names the firmware's reason
        if (job.console) return ignore('unsigned');
        // a refusal is the device's word that nothing ran: once it reported the job running, it can no longer say so
        if (job.state === 'running') return ignore('out_of_order');
        if (job.config) this.closeConfig(job, 'refused', typeof ev.code === 'string' && CONFIG_REFUSAL.test(ev.code) ? ev.code : 'refused');
        settle('refused', 'nothing_ran');
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');
        return { applied: true, state: job.state };
      case 'unknown':
        settle('unknown', 'device_reported_unknown');
        if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');
        return { applied: true, state: job.state };
      case 'cancelled':
        if (job.cancel_requested_at === null) return ignore('not_requested');
        settle('cancelled', 'device_confirmed');
        if (job.operation === 'firmware.update') { this.closeUpdate(job, 'cancelled'); this.writeAudit(this.instance, 'job_cancelled', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id }); }
        return { applied: true, state: job.state };
      case 'phase': {
        if (job.operation !== 'firmware.update') return ignore('wrong_result');
        const at = UPDATE_PHASES.indexOf(job.update.phase);
        const to = UPDATE_PHASES.indexOf(ev.phase);
        const progress = ev.phase === 'transferring' && at === to && Number.isInteger(ev.percent) && ev.percent > (job.update.percent ?? -1) && ev.percent <= 100;
        if (to < 0 || (to <= at && !progress)) return ignore('out_of_order');
        if (job.args.method === 'ota' && (ev.phase === 'fetching' || ev.phase === 'ready')) return ignore('out_of_order');
        if (job.state === 'dispatched') this.move(job, 'running');
        job.last_event_at = this.now;
        job.update.phase = ev.phase;
        job.update.percent = Number.isInteger(ev.percent) ? ev.percent : null;
        job.progress = { phase: ev.phase, percent: job.update.percent };
        job.updated_at = this.now;
        return { applied: true, state: job.state };
      }
      case 'hello': {
        if (job.operation === 'device.reboot') {
          // before the device acknowledged the request a hello says nothing about it: a reconnect after a blip is not a reboot
          if (job.reboot.phase !== 'rebooting') return ignore('out_of_order');
          // after it, only a hello whose boot counter is higher than at dispatch proves the device started again
          if (!Number.isInteger(ev.boot) || !Number.isInteger(job.boot_at_dispatch) || ev.boot <= job.boot_at_dispatch) return ignore('no_boot_evidence');
          settle('succeeded', 'device_final');
          job.reboot.phase = 'confirmed';
          dev.boot = ev.boot;
          this.markOnline(dev);
          this.bump(job.device_id);
          return { applied: true, state: job.state };
        }
        if (job.operation !== 'firmware.update') return ignore('wrong_result');
        if (!['rebooting', 'installed_pending_hello'].includes(job.update.phase)) return ignore('out_of_order');
        if (ev.firmware_version === job.update.to_version) {
          dev.firmware = job.update.to_version;
          settle('succeeded', 'device_final');
          job.update.phase = 'confirmed';
          dev.update = null;
          this.bump(job.device_id);
          this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });
        } else {
          settle('failed', 'device_final');
          job.update.phase = ev.firmware_version === job.update.from_version ? 'reverted' : 'failed';
          dev.update = null;
          if (ev.firmware_version !== job.update.from_version) dev.firmware = ev.firmware_version;
          this.bump(job.device_id);
          this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });
        }
        return { applied: true, state: job.state };
      }
      case 'needs_recovery': {
        if (job.operation !== 'firmware.update' || job.args.method !== 'serial_dfu') return ignore('wrong_result');
        settle('failed', 'agent_reported');
        job.update.phase = 'needs_recovery';
        job.update.recovery = { required: true, method: 'uf2_copy' };
        dev.update = null;
        dev.needs_recovery = true;
        this.bump(job.device_id);
        this.writeAudit(this.instance, 'recovery_flagged', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
        this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });
        return { applied: true, state: job.state };
      }
      default: return ignore('unknown_event');
    }
  }
  /** A device says hello outside any job, with the version it runs and its boot counter. A device that needed a recovery and says hello is recovered. */
  deviceHello(deviceId, { firmware_version: version, boot }) {
    const dev = this.devices[deviceId];
    if (!dev || !this.live(dev)) return { recorded: false };
    if (dev.needs_recovery) { dev.needs_recovery = false; this.writeAudit(this.instance, 'recovery_cleared', { device_id: deviceId, fleet_id: dev.fleet }); }
    if (dev.update && this.jobs.find((j) => j.id === dev.update.job_id)?.state === 'unknown') dev.update = null;
    dev.firmware = version;
    if (Number.isInteger(boot)) dev.boot = boot;
    this.markOnline(dev);
    this.bump(deviceId);
    return { recorded: true };
  }

  /** Whether a change of settings or a reboot is still open on the device: one at a time, so that an older job's answer never overwrites a newer one and a reboot never cuts a change that waits for its confirmation. */
  changeOpen(deviceId) { return this.jobs.some((j) => j.device_id === deviceId && (j.config || j.reboot || j.console) && !TERMINAL.includes(j.state)); }
  /** Every change of a config job that is still pending takes this outcome. */
  closeConfig(job, outcome, reason) {
    for (const ch of job.config.changes) if (ch.outcome === 'pending') { ch.outcome = outcome; if (reason !== undefined) ch.reason = reason; }
  }
  /**
   * The device's answer to a config job: its signed result, verified by the node key the device was enrolled with, naming this
   * job, with a word for each key. A key it says it applied is applied and becomes the acknowledged value; a key it refused is
   * refused with its reason; a key it says nothing of is unknown. An answer that is not signed by the device, or that names
   * another job, is ignored and counted, and changes nothing.
   */
  configResult(job, dev, ev) {
    const r = typeof ev.signed === 'string' ? openSignedResult(ev.signed, dev.node_key) : null;
    if (!r || r.op !== job.operation || r.job_id !== job.id || r.results === null || typeof r.results !== 'object') { this.ignored++; return { applied: false, reason: 'unsigned' }; }
    for (const ch of job.config.changes) {
      const word = r.results[ch.key];
      if (word && word.ok === true) {
        ch.outcome = 'applied';
        dev.config ??= {};
        dev.config[ch.key] = { ...(dev.config[ch.key] ?? {}), acknowledged: { value: clone(ch.value), at: this.now } };
      } else if (word && word.ok === false) {
        ch.outcome = 'refused';
        ch.reason = typeof word.error === 'string' && CONFIG_REFUSAL.test(word.error) ? word.error : 'refused';
      } else ch.outcome = 'unknown';
    }
    this.move(job, 'succeeded', 'device_final');
    job.outcome.device_status = 'result';
    this.bump(job.device_id);
    return { applied: true, state: job.state };
  }
  /**
   * The device's answer to a console line: its signed result for this job, verified by the node key it was enrolled with. A line
   * the firmware refused (by its privilege table, or as invalid) names the firmware's reason and ran nothing; a line that ran
   * carries its class in the table, whether the console knew it, and the console's reply, which the Backend shows as lines with
   * every secret it holds removed. Anything not signed by the device, naming another job, or not of the firmware's shape is
   * ignored and counted, and changes nothing.
   */
  consoleResult(job, dev, ev) {
    const r = typeof ev.signed === 'string' ? openSignedResult(ev.signed, dev.node_key) : null;
    if (!r || r.op !== CONSOLE_CAPABILITY || r.job_id !== job.id) { this.ignored++; return { applied: false, reason: 'unsigned' }; }
    if (typeof r.error === 'string') {
      // a refusal says nothing ran: once the device reported the line running, it can no longer say so
      if (job.state === 'running') { this.ignored++; return { applied: false, reason: 'out_of_order' }; }
      job.console.outcome = 'refused';
      job.console.refusal = CONFIG_REFUSAL.test(r.error) ? r.error : 'refused';
      this.move(job, 'refused', 'nothing_ran');
      job.outcome.device_status = 'refused';
      return { applied: true, state: job.state };
    }
    if (!CONSOLE_CLASSES.includes(r.class) || !CONSOLE_STATUSES.includes(r.status) || typeof r.reply !== 'string' || Buffer.byteLength(r.reply, 'utf8') > CONSOLE_REPLY_MAX_BYTES || typeof r.truncated !== 'boolean') { this.ignored++; return { applied: false, reason: 'wrong_result' }; }
    const out = this.consoleOutput(r.reply);
    job.console = { ...job.console, outcome: r.status === 'ran' ? 'ran' : 'unknown_command', class: r.class, lines: out.lines, truncated: r.truncated || out.truncated, redacted: out.redacted };
    this.move(job, 'succeeded', 'device_final');
    job.outcome.device_status = 'result';
    return { applied: true, state: job.state };
  }
  /** A reply as the Fleet Owner is shown it: every secret, key, message text, packet and position the Backend holds replaced by `***`, then split into lines with no control character, at most CONSOLE_OUTPUT_LINES_MAX of them. */
  consoleOutput(reply) {
    const { text, redacted } = this.redactText(reply);
    let lines = text.split('\n').map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f]/g, ''));
    let truncated = false;
    if (lines.length > CONSOLE_OUTPUT_LINES_MAX) { lines = lines.slice(0, CONSOLE_OUTPUT_LINES_MAX); truncated = true; }
    return { lines, truncated, redacted };
  }
  /** What a device reports of its settings, unsigned: each becomes the observed value of its key, as reported and when. It is never an acknowledgement. */
  deviceReport(deviceId, values = {}) {
    const dev = this.devices[deviceId];
    if (!dev || !this.live(dev)) return { recorded: false };
    dev.config ??= {};
    for (const [key, value] of Object.entries(values)) dev.config[key] = { ...(dev.config[key] ?? {}), observed: { value: clone(value), reported_at: this.now } };
    return { recorded: true };
  }

  /** The device is reachable: its presence is `online` with no reason and no mode, since now unless it already was. */
  markOnline(dev) {
    if (dev.online !== true || dev.presence?.state !== 'online') dev.presence = { state: 'online', reason: null, mode: null, since: this.now };
    dev.online = true;
  }
  /**
   * What a device is shown as: its recorded presence, or, for a device the world made reachable or not without recording the change,
   * the state its connection flag says, since now. `online` is the one state a device is reached in; `on_bluetooth` and `offline` are not.
   */
  presenceOf(dev) {
    if (!dev.presence || (dev.presence.state === 'online') !== (dev.online === true)) dev.presence = { state: dev.online === true ? 'online' : 'offline', reason: null, mode: null, since: this.now };
    return { ...dev.presence };
  }
  /**
   * The device's own word about its connection: it is `online`, or it dropped (`offline`) with a reason and a mode it stated, or with
   * neither (an unclean drop: its broker session ended and it said nothing). A reason and a mode are kept as stated when they are
   * 1 to 64 printable ASCII characters and are null otherwise; nothing else is read into them, so an unknown reason stays what it was
   * said to be. A device that left the network for Bluetooth (the reason `connectivity-mode` with the mode `ble`) is `on_bluetooth`;
   * any other drop is `offline`. Going online clears both. `since` moves only when the state does.
   */
  devicePresence(deviceId, { state, reason, mode } = {}) {
    const dev = this.devices[deviceId];
    if (!dev || !this.live(dev)) return { recorded: false };
    const text = (v) => (typeof v === 'string' && PRESENCE_TEXT.test(v) ? v : null);
    let next;
    if (state === 'online') next = { state: 'online', reason: null, mode: null };
    else {
      const r = text(reason);
      const m = text(mode);
      next = { state: r === PRESENCE_BLUETOOTH.reason && m === PRESENCE_BLUETOOTH.mode ? 'on_bluetooth' : 'offline', reason: r, mode: m };
    }
    const before = this.presenceOf(dev);
    dev.presence = { ...next, since: before.state === next.state ? before.since : this.now };
    dev.online = next.state === 'online';
    return { recorded: true, presence: { ...dev.presence } };
  }
  /** The interval of a fleet's health policy in force, in seconds: the Fleet Owner's, or the default from enrolment. */
  policyOf(fleetId) { return this.fleets[fleetId]?.health_policy?.every_s ?? HEALTH_EVERY_DEFAULT_S; }
  /** The last health check a device sent, as the Backend shows it: null until one was received; never a location. The check is overdue when none has arrived within the fleet's interval and the grace after it. */
  healthOf(dev) {
    if (!dev.health) return null;
    const every = this.policyOf(dev.fleet);
    return { at: dev.health.at, every_s: every, overdue: this.now - dev.health.at > every + HEALTH_GRACE_S };
  }
  /** A health check the device sent on the fleet management channel was received (`at`, seconds of the clock, now by default): the Backend keeps the latest. */
  healthReceived(deviceId, { at } = {}) {
    const dev = this.devices[deviceId];
    if (!dev || !this.live(dev)) return { recorded: false };
    const when = at ?? this.now;
    dev.health = { at: Math.max(when, dev.health?.at ?? 0) };
    return { recorded: true };
  }

  // ---- reads
  deviceView(dev, deviceId) {
    return {
      device_id: deviceId, fleet_id: dev.fleet, role: dev.role, hardware: dev.hardware, ...(dev.variant === undefined ? {} : { variant: dev.variant }), reported: this.reportedOf(dev), assigned_user_id: dev.assigned ?? null, firmware_version: this.versionOf(dev), online: dev.online === true, health: this.healthOf(dev), presence: this.presenceOf(dev),
      needs_recovery: dev.needs_recovery === true, lifecycle: this.lifecycleOf(dev), identity_sync: dev.identity_sync ?? 'none', update: dev.update ? { job_id: dev.update.job_id, release_id: dev.update.release_id, phase: dev.update.phase } : null, device_rev: this.revOf(deviceId),
      ...(dev.contested === true ? { contested: true } : {}),
    };
  }
  /** The version a device runs as it last reported it; null when it never reported one, never a placeholder. */
  versionOf(dev) { return typeof dev.firmware === 'string' ? dev.firmware : null; }
  /** The facts a device claimed unsigned; a version it never reported is not among them. */
  reportedOf(dev) { return (dev.reported ?? REPORTED).filter((x) => x !== 'firmware_version' || this.versionOf(dev) !== null); }
  getDevice(actor, deviceId) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('device.read', o.s.held)) return this.fail('forbidden');
    return this.ok(200, this.deviceView(o.dev, deviceId));
  }
  /** A release is built for a device by its `variant` when the release names variants; a release that names none is matched on the hardware names it lists. The display `hardware` of a device is never the key of a release that names variants. */
  builtFor(rel, dev) { return Array.isArray(rel.variants) ? dev.variant !== undefined && rel.variants.includes(dev.variant) : rel.hardware.includes(dev.hardware); }
  listReleases(actor, { device_id: deviceId } = {}) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('releases.list', o.s.held)) return this.fail('forbidden');
    if (this.catalogueDown) return this.fail('unavailable');
    const out = Object.entries(this.releases)
      .filter(([, r]) => r.state === 'published' && this.builtFor(r, o.dev) && r.roles.includes(o.dev.role))
      .map(([id, r]) => ({ release_id: id, version: r.version, methods: [...r.methods] }));
    return this.ok(200, { device_id: deviceId, current_version: this.versionOf(o.dev), releases: out });
  }
  capabilities(actor, { device_id: deviceId } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const entry = (id, dev, held) => ({
      device_id: id, fleet_id: dev.fleet, role: dev.role, principals: PRINCIPALS.filter((p) => held.has(p)), needs_recovery: dev.needs_recovery === true,
      operations: Object.keys(OPERATIONS).filter((op) => OPERATIONS[op].kind !== 'enrol' && !FLEET_OPERATIONS.includes(op) && !FLEET_CHANGES.includes(op) && this.allowed(op, held)).map((op) => ({ operation: op, allowed: true, ...this.availability(op, dev) })),
    });
    const devices = [];
    if (deviceId !== undefined) {
      const o = this.open(actor, deviceId);
      if (o.err) return o.err;
      devices.push(entry(deviceId, o.dev, o.s.held));
    } else {
      for (const id of Object.keys(this.devices)) {
        const s = this.standing(actor, id);
        if (s.held.has('assigned_user') || s.held.has('fleet_owner')) devices.push(entry(id, s.dev, s.held));
      }
    }
    const features = FEATURES.map((name) => (name === 'downgrade' && !this.features.downgrade ? { name, state: 'not_enabled', reason: REASONS.downgrade } : { name, state: 'available' }));
    return this.ok(200, { contract: `mecon-device-management/${this.version}`, caller: { user_id: actor, is_admin: this.isAdmin(actor), owned_fleets: this.ownedFleets(actor) }, features, devices });
  }

  /**
   * The fleets the caller owns, for choosing one: any account may ask, and the answer holds only the fleets where it holds
   * `fleet_owner`. Being a member, or an Instance Admin, adds none; an account that owns nothing gets an empty list, not a
   * refusal. Each fleet is its id, its display name, the number of its enrolled devices and the number of its owners, and
   * nothing else: no member, no assignee, no device id. Ordered by name, then id. Not paged.
   */
  listFleets(actor) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const items = Object.keys(this.fleets)
      .filter((id) => this.allowed('fleets.list', this.fleetHeld(actor, id)))
      .map((id) => ({ fleet_id: id, name: this.fleets[id].name, device_count: Object.values(this.devices).filter((d) => d.fleet === id).length, owner_count: this.fleets[id].owners.length, health_policy: { every_s: this.policyOf(id) } }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.fleet_id < b.fleet_id ? -1 : a.fleet_id > b.fleet_id ? 1 : 0));
    return this.ok(200, { items });
  }
  /** One reported fact as the device last reported it, with the members the contract names and no other; null when it was never reported. */
  reportedFact(t, key, members) {
    const v = t?.[key];
    if (v === null || v === undefined) return null;
    return Object.fromEntries(members.map((m) => [m, v[m] ?? null]));
  }
  /** A device of the inventory: the device view and what the device last reported, each with when, or null. Never content, keys, secrets or a location. */
  inventoryItem(dev, deviceId) {
    const t = dev.telemetry;
    return {
      ...this.deviceView(dev, deviceId),
      name: this.reportedFact(t, 'name', ['value', 'reported_at']),
      last_heard_at: t?.last_heard_at ?? null,
      battery: this.reportedFact(t, 'battery', ['percent', 'millivolts', 'reported_at']),
      uptime: this.reportedFact(t, 'uptime', ['seconds', 'reported_at']),
      packets: this.reportedFact(t, 'packets', ['last_24h', 'last_7d', 'total', 'counted_at']),
    };
  }
  /**
   * The devices of one fleet, for its owners: the fleet is looked up as for an enrolment or its audit (no relation is
   * `not_found`, a member or an Instance Admin who does not own it is `forbidden`), then a page of its devices in the order of
   * their ids, after `cursor`, at most `limit` (1 to 200, 50 by default; anything else is `invalid_value`).
   */
  listFleetDevices(actor, fleetId, { cursor, limit } = {}) {
    const o = this.openFleet(actor, fleetId);
    if (o.err) return o.err;
    if (!this.allowed('fleet.inventory', this.fleetHeld(actor, fleetId))) return this.fail('forbidden');
    const n = limit ?? INVENTORY_LIMIT_DEFAULT;
    if (!Number.isInteger(n) || n < 1 || n > INVENTORY_LIMIT_MAX) return this.fail('invalid_value');
    if (cursor !== undefined && (typeof cursor !== 'string' || !ID.test(cursor))) return this.fail('invalid_value');
    const ids = Object.keys(this.devices).filter((id) => this.devices[id].fleet === fleetId).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rest = cursor === undefined ? ids : ids.filter((id) => id > cursor);
    const page = rest.slice(0, n);
    return this.ok(200, { items: page.map((id) => this.inventoryItem(this.devices[id], id)), next_cursor: rest.length > n ? page[page.length - 1] : null });
  }
  // ---- the configuration of a device
  /** Whether a key of the device's role can be written to it now: never one the firmware sets over the console only, and only through a kind the device advertises. A key the role does not have is not asked about: it is not in the answer. */
  writable(key, dev) {
    const d = CONFIG_KEYS[key];
    if (!d.remote) return { writable: 'unsupported', reason: REASONS.console };
    if (!this.live(dev)) return { writable: 'unsupported', reason: REASONS.revoked };
    const kind = CONFIG_KINDS[d.kind];
    return dev.capabilities.includes(kind.capability) ? { writable: 'available' } : { writable: 'unsupported', reason: REASONS.no_capability };
  }
  /** The keys of the catalogue a device of this role has, in the catalogue's order. A Companion has no position here. */
  roleKeys(dev) { return Object.keys(CONFIG_KEYS).filter((key) => CONFIG_KEYS[key].roles.includes(dev.role)); }
  /** The three states of one key as the Backend holds them, each with its own members or null, never merged into one value. */
  configStates(dev, key) {
    const e = dev.config?.[key];
    const pick = (v, members) => (v === null || v === undefined ? null : Object.fromEntries(members.map((m) => [m, v[m] === undefined ? null : clone(v[m])])));
    return { desired: pick(e?.desired, ['value', 'set_at', 'job_id']), acknowledged: pick(e?.acknowledged, ['value', 'at']), observed: pick(e?.observed, ['value', 'reported_at']) };
  }
  /**
   * The configuration of one device, for a Fleet Owner of its fleet: one entry for each key of the catalogue the device's role
   * has, with what the Backend last asked for (`desired`), what the device last confirmed in a signed answer (`acknowledged`) and
   * what it last reported unsigned (`observed`), each null when there is none, and whether the key can be written now. A secret
   * is never a key, and a Companion's position is not one of its keys.
   */
  getConfiguration(actor, deviceId) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('config.read', o.s.held)) return this.fail('forbidden');
    const dev = o.dev;
    const keys = this.roleKeys(dev).map((key) => ({ key, ...this.configStates(dev, key), ...this.writable(key, dev) }));
    return this.ok(200, { device_id: deviceId, role: dev.role, device_rev: this.revOf(deviceId), keys });
  }
  /** What must hold of every configuration answer: no private literal, every key of the catalogue and of the device's role, each once. */
  configurationProblems(deviceId, body) {
    const bad = [];
    const dev = this.devices[deviceId];
    const text = JSON.stringify(body);
    for (const s of this.privateLiterals()) if (text.includes(s)) bad.push('a configuration answer carries a key, a secret, a location or a message text');
    const seen = new Set();
    for (const it of body.keys ?? []) {
      if (!(it.key in CONFIG_KEYS)) bad.push(`the configuration of ${deviceId} holds ${it.key}, which is not a key of the catalogue`);
      else if (!CONFIG_KEYS[it.key].roles.includes(dev?.role)) bad.push(`the configuration of ${deviceId} holds ${it.key}, which a ${dev?.role} does not have`);
      if (dev?.role === 'companion' && LOCATION_KEYS.includes(it.key)) bad.push(`the configuration of the Companion ${deviceId} holds its position (${it.key})`);
      if (seen.has(it.key)) bad.push(`the configuration of ${deviceId} holds ${it.key} twice`);
      seen.add(it.key);
    }
    return bad;
  }
  /** The preview of a list of changes: each key once, a key of this kind, 1 to CONFIG_CHANGES_MAX of them; then each change with the key's three states, its new value and whether it is valid. */
  previewConfig(op, dev, body) {
    const changes = body?.changes;
    if (!Array.isArray(changes) || changes.length < 1 || changes.length > CONFIG_CHANGES_MAX) return { err: this.fail('invalid_value') };
    const keys = new Set();
    for (const ch of changes) {
      if (ch === null || typeof ch !== 'object' || Array.isArray(ch) || typeof ch.key !== 'string' || !('value' in ch) || Object.keys(ch).some((x) => x !== 'key' && x !== 'value')) return { err: this.fail('invalid_value') };
      if (!(ch.key in CONFIG_KEYS) || CONFIG_KEYS[ch.key].kind !== op) return { err: this.fail('invalid_value') };
      if (keys.has(ch.key)) return { err: this.fail('invalid_value') };
      keys.add(ch.key);
    }
    const out = changes.map(({ key, value }) => {
      const d = CONFIG_KEYS[key];
      // a key the role does not have has no current value: a Companion's stored position is never shown, not even here
      if (!d.roles.includes(dev.role)) return { key, desired: null, acknowledged: null, observed: null, value: clone(value), validity: 'unsupported', reason: REASONS.role };
      const st = this.configStates(dev, key);
      if (!d.remote) return { key, ...st, value: clone(value), validity: 'unsupported', reason: REASONS.console };
      if (!configValueOk(key, value)) return { key, ...st, value: clone(value), validity: 'invalid', range: d.range };
      if (st.acknowledged && canon(st.acknowledged.value) === canon(value)) return { key, ...st, value: clone(value), validity: 'unchanged' };
      return { key, ...st, value: clone(value), validity: 'valid' };
    });
    return { args: { changes: changes.map(({ key, value }) => ({ key, value: clone(value) })) }, change: { changes: out, applicable: out.every((x) => x.validity === 'valid' || x.validity === 'unchanged') } };
  }

  /** What no inventory answer may carry, read from the world: every key, secret, location and message text a device holds. */
  privateLiterals() {
    const out = [];
    for (const u of Object.values(this.users)) if (typeof u.email === 'string') out.push(u.email);
    for (const en of this.enrolments.values()) if (this.unlockSecrets) out.push(unlockSecretFor(this.id, en.id));
    for (const d of Object.values(this.devices)) {
      for (const k of [d.node_key, d.secret, d.message?.text, d.packet?.raw]) if (typeof k === 'string' && k.length >= 8) out.push(k);
      if (d.location) for (const x of [d.location.latitude, d.location.longitude]) out.push(String(x));
      // a stored setting that is not a key of the catalogue is a secret (a password, a broker credential, a channel key), and a Companion's position is its user's
      for (const [key, entry] of Object.entries(d.config ?? {})) {
        const secret = !(key in CONFIG_KEYS);
        const position = d.role === 'companion' && LOCATION_KEYS.includes(key);
        if (!secret && !position) continue;
        for (const st of ['desired', 'acknowledged', 'observed']) {
          const v = entry?.[st]?.value;
          if (v === undefined || v === null) continue;
          const text = typeof v === 'string' ? v : JSON.stringify(v);
          // a position long enough to be told apart from any other number, a secret long enough to be told apart from any other text
          if (text.length >= (position ? 6 : 8)) out.push(text);
        }
      }
    }
    return out;
  }
  /**
   * The secrets the Backend holds that are too short to be told apart from other text by a search for them (a PIN of six digits):
   * every stored secret, of a device or among its settings, shorter than 8 characters. They are matched as a whole token, a maximal
   * run of letters and digits equal to the secret, so a PIN `123456` is caught in `ble.pin = 123456` or `pin-123456` and the number
   * `1234567` is left alone.
   */
  shortSecrets() {
    const out = new Set();
    const add = (v) => { if (v === undefined || v === null) return; const text = typeof v === 'string' ? v : JSON.stringify(v); if (text.length >= 1 && text.length < 8) out.add(text); };
    for (const d of Object.values(this.devices)) {
      add(d.secret);
      for (const [key, entry] of Object.entries(d.config ?? {})) if (!(key in CONFIG_KEYS)) for (const st of ['desired', 'acknowledged', 'observed']) add(entry?.[st]?.value);
    }
    return [...out];
  }
  /**
   * Device text as the Backend shows it: every secret, key, message text, packet and position it holds replaced by `***`, the
   * longest first so that no part of a longer one is left showing, then each short secret where it is a whole token.
   */
  redactText(text) {
    let out = text;
    let redacted = false;
    for (const s of [...this.privateLiterals()].sort((a, b) => b.length - a.length)) if (out.includes(s)) { out = out.split(s).join('***'); redacted = true; }
    const shorts = this.shortSecrets();
    if (shorts.length) out = out.replace(/[A-Za-z0-9]+/g, (tok) => (shorts.includes(tok) ? ((redacted = true), '***') : tok));
    return { text: out, redacted };
  }
  /** Whether device text holds a secret the Backend holds: a long one anywhere, a short one as a whole token. */
  leaksIn(text) {
    if (this.privateLiterals().some((s) => text.includes(s))) return true;
    const shorts = this.shortSecrets();
    return (text.match(/[A-Za-z0-9]+/g) ?? []).some((tok) => shorts.includes(tok));
  }
  /** The device text an answer carries: the lines of a console reply and the `what` of each log line. */
  deviceTextOf(body) {
    const out = [];
    const walk = (v) => {
      if (Array.isArray(v)) { v.forEach(walk); return; }
      if (v === null || typeof v !== 'object') return;
      if (Array.isArray(v.lines)) for (const l of v.lines) if (typeof l === 'string') out.push(l);
      if (typeof v.what === 'string') out.push(v.what);
      Object.values(v).forEach(walk);
    };
    walk(body);
    return out;
  }
  /** What must hold of every answer of an inventory: no private literal, every item of the fleet asked for and in it, and no device twice. */
  inventoryProblems(fleetId, body) {
    const bad = [];
    const text = JSON.stringify(body);
    for (const s of this.privateLiterals()) if (text.includes(s)) bad.push('an inventory answer carries a key, a secret, a location or a message text');
    const seen = new Set();
    for (const it of body.items ?? []) {
      if (it.fleet_id !== fleetId || this.devices[it.device_id]?.fleet !== fleetId) bad.push(`an inventory of ${fleetId} holds ${it.device_id} of another fleet`);
      if (seen.has(it.device_id)) bad.push(`an inventory page holds ${it.device_id} twice`);
      seen.add(it.device_id);
    }
    return bad;
  }
  /** What must hold of every list of a fleet's accounts: only the id and the display name of each, only accounts of that fleet and enabled, each once, and no private literal (an address, among them). */
  accountsProblems(fleetId, body) {
    const bad = [];
    const text = JSON.stringify(body);
    for (const s of this.privateLiterals()) if (text.includes(s)) bad.push('a list of accounts carries a key, a secret, a location, a message text or an address');
    const seen = new Set();
    for (const it of body.items ?? []) {
      if (Object.keys(it).sort().join() !== 'display_name,user_id') bad.push(`the accounts of ${fleetId} carry more than an id and a display name`);
      if (!(this.owns(it.user_id, fleetId) || this.isMember(it.user_id, fleetId))) bad.push(`the accounts of ${fleetId} list ${it.user_id}, who is not of the fleet`);
      if (!this.enabled(it.user_id)) bad.push(`the accounts of ${fleetId} list ${it.user_id}, whose account is disabled`);
      if (seen.has(it.user_id)) bad.push(`the accounts of ${fleetId} list ${it.user_id} twice`);
      seen.add(it.user_id);
    }
    return bad;
  }
  /**
   * What must hold of every read of an enrolment, by `actor`: the nonce of no enrolment is anywhere in it but in its own
   * `binding_nonce` member, and that member is in the read of the account the enrolment names (and still of its fleet) only. It is
   * the enrolment's nonce while the enrolment is open and its opener still owns the fleet, and null otherwise. Checked here on its
   * own terms, not through the model's `nonceServed`, so that a model that serves the nonce wrongly is caught.
   */
  enrolmentReadProblems(actor, body) {
    const bad = [];
    const { binding_nonce: given, ...rest } = body;
    const text = JSON.stringify(rest);
    for (const en of this.enrolments.values()) if (text.includes(en.nonce)) bad.push('a read of an enrolment carries a binding nonce');
    const en = this.enrolments.get(body.enrolment_id);
    const enrolee = en !== undefined && en.enrolee === actor && (this.owns(actor, en.fleet) || this.isMember(actor, en.fleet));
    if (!enrolee) {
      if ('binding_nonce' in body) bad.push('a read of an enrolment has a binding_nonce member');
      return bad;
    }
    if (!('binding_nonce' in body)) bad.push('the enrolee\'s read of an enrolment has no binding_nonce member');
    const live = en.state === 'open' && this.owns(en.created_by, en.fleet) && this.enabled(en.created_by);
    if (live && given !== en.nonce) bad.push('the enrolee\'s read of an open enrolment does not carry its nonce');
    if (!live && given !== null && given !== undefined) bad.push('the enrolee\'s read carries a nonce after the enrolment stopped being open');
    return bad;
  }
  /** What must hold of every list of enrolments: no nonce of any, and exactly the enrolments a single read answers `actor`. */
  enrolmentListProblems(actor, body) {
    const bad = [];
    const text = JSON.stringify(body);
    for (const en of this.enrolments.values()) if (text.includes(en.nonce)) bad.push('a list of enrolments carries a binding nonce');
    const want = [...this.enrolments.keys()].filter((id) => this.getEnrolment(actor, id).status === 200);
    const got = body.enrolments.map((x) => x.enrolment_id);
    if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`the enrolments of ${actor} are ${got.join(', ')}, not ${want.join(', ')}`);
    return bad;
  }
  /** What must hold of every list of fleets: only fleets the caller owns, each once, and no private literal. */
  fleetListProblems(actor, body) {
    const bad = [];
    const text = JSON.stringify(body);
    for (const s of this.privateLiterals()) if (text.includes(s)) bad.push('a list of fleets carries a key, a secret, a location or a message text');
    const seen = new Set();
    for (const it of body.items ?? []) {
      if (!this.owns(actor, it.fleet_id)) bad.push(`the fleets of ${actor} list ${it.fleet_id}, which they do not own`);
      if (seen.has(it.fleet_id)) bad.push(`the fleets of ${actor} list ${it.fleet_id} twice`);
      seen.add(it.fleet_id);
    }
    return bad;
  }

  // ---- enrolment: a Fleet Owner opens it, the person who holds the device over the USB cable binds it, the device's own signed answer confirms it
  enrolmentView(en) {
    return { enrolment_id: en.id, fleet_id: en.fleet, role: en.role, enrolee_id: en.enrolee, state: en.state, expires_at: en.expires_at, device_id: en.device_id ?? null, job_id: en.job_id, binding_nonce: en.nonce, device_refusal: en.refusal ?? null };
  }
  /** What a read says of an enrolment: its state and who and what it is for, and no secret. The binding nonce is added for the enrolee only (`getEnrolment`). */
  enrolmentState(en) {
    return { enrolment_id: en.id, fleet_id: en.fleet, role: en.role, enrolee_id: en.enrolee, assignee_id: en.role === 'companion' ? en.enrolee : null, state: en.state, expires_at: en.expires_at, device_id: en.device_id ?? null, job_id: en.job_id, device_refusal: en.refusal ?? null };
  }
  /** What the Deployment hands every device it provisions, the same at each of its peers. Synthetic: the reference derives it from the Deployment id; a Backend reads its own record. The authority set travels as the exact text its signature covers. */
  deploymentRecord() {
    const dak = syntheticKey(`dak|${this.id}`);
    const manager = syntheticKey(`manager|${this.id}`);
    const authority_set = JSON.stringify({ v: 1, deployment_id: this.id, authority_epoch: 1, authority_revision: 1, issued_at: 1790000000, members: [{ instance_id: 'mgr-1', public_key: manager.public_hex, admitted_revision: 1 }], revoked: [] });
    return {
      deployment_name: 'Sample deployment', dak: dak.public_hex, authority_epoch: 1, authority_set,
      authority_set_sig: edSign(null, Buffer.from(authority_set, 'utf8'), dak.priv).toString('base64'),
      broker: { profile: 1, role: 'primary', keys: { host: 'broker.example.invalid', port: 8883, tls: true }, ca: syntheticCa(this.id) },
    };
  }
  /** What the Reader writes, in this order, over the same USB connection: the broker profile and its CA anchor, as typed steps (none for a device that lists no `mqtt.profile.anchor`), then `deployment.provision` with `deployment_text`, the exact bytes of `deployment`. The person's own Wi-Fi comes before all of it and is not the Backend's. */
  provisioningFor(en) {
    const r = this.deploymentRecord();
    // a device whose hello lists no `mqtt.profile.anchor` has no MQTT in its build: no broker steps and no broker_roles, only the deployment
    const mqtt = en.hello.capabilities.includes(MQTT_CAPABILITY);
    const deployment = { contract_version: 1, deployment_id: this.id, deployment_name: r.deployment_name, node_public_key: en.node_key, provision_revision: en.revision, dak: r.dak, authority_epoch: r.authority_epoch, authority_set: r.authority_set, authority_set_sig: r.authority_set_sig, ...(mqtt ? { broker_roles: [{ profile: r.broker.profile, role: r.broker.role }] } : {}), ...(this.unlockSecrets ? { unlock_secret: unlockSecretFor(this.id, en.id) } : {}) };
    return {
      expires_at: en.provisioning_expires_at,
      before: mqtt ? [{ step: 1, kind: 'broker_profile', profile: r.broker.profile, keys: { ...r.broker.keys } }, { step: 2, kind: 'ca_anchor', profile: r.broker.profile, ca: r.broker.ca }] : [],
      deployment,
      deployment_text: JSON.stringify(deployment),
    };
  }
  /**
   * A Fleet Owner opens the enrolment of one device, under an `Idempotency-Key`. It checks, in this order: the session and the
   * key (400 without one), the fleet (no relation is `not_found`, a relation without owning it `forbidden`), the request
   * (`invalid_value`), a replay (the same key and the same request by the same caller answer 200 with the first enrolment, the
   * nonce still in it only while the enrolment is open; the same key with another request is `idempotency_conflict`), the
   * account (`user_not_in_fleet`, `assignment_limit`) and the audit (`unavailable`). The key belongs to its caller: another
   * owner's identical request under the same key opens an enrolment of their own and is told nothing of the first.
   */
  createEnrolment(actor, fleetId, body, { idempotency_key: idem } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const o = this.openFleet(actor, fleetId);
    if (o.err) return o.err;
    if (!this.owns(actor, fleetId)) return this.fail('forbidden');
    const role = body?.role;
    if (!['companion', 'repeater'].includes(role) || (body.assign_to !== undefined && typeof body.assign_to !== 'string')) return this.fail('invalid_value');
    if (role === 'repeater' && body.assign_to !== undefined) return this.fail('invalid_value');
    if (body.ttl_s !== undefined && (!Number.isInteger(body.ttl_s) || body.ttl_s < 1 || body.ttl_s > ENROLMENT_TTL_S)) return this.fail('invalid_value');
    const fingerprint = canon({ op: 'enrolment.create', fleetId, role, assign_to: body.assign_to ?? null, ttl_s: body.ttl_s ?? null });
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) {
      if (seen.fingerprint !== fingerprint) return this.fail('idempotency_conflict');
      // the enrolment as it is now: the nonce is the first answer's secret, kept for the caller while the enrolment is open and not spent
      this.sweepJobs();
      const en = this.enrolments.get(seen.enrolment);
      return this.ok(200, { ...this.enrolmentView(en), binding_nonce: en.state === 'open' ? en.nonce : null, job: this.jobView(this.jobs.find((j) => j.id === en.job_id)), audit_id: seen.audit_id });
    }
    const enrolee = body.assign_to ?? actor;
    if (role === 'companion') {
      if (!this.enabled(enrolee) || !(this.owns(enrolee, fleetId) || this.isMember(enrolee, fleetId))) return this.fail('user_not_in_fleet');
      if (this.assignedCount(enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    }
    if (this.auditDown) return this.fail('unavailable');
    const id = this.next('enr');
    const ttl = body.ttl_s ?? ENROLMENT_TTL_S;
    const job = this.makeJob('device.enrol', actor, { fleet: fleetId }, null, { role, enrolee_id: enrolee }, ttl);
    job.enrolment_id = id;
    // the nonce is this enrolment's alone and is spent by the one bind that uses it
    const en = { id, fleet: fleetId, role, enrolee, created_by: actor, job_id: job.id, state: 'open', expires_at: job.expires_at, device_id: null, fingerprint: null, nonce: nonceFor(this.instance, id), refusal: null };
    this.enrolments.set(id, en);
    const audit_id = this.writeAudit(actor, 'enrolment_created', { fleet_id: fleetId, enrolment_id: id, job_id: job.id, target_user_id: enrolee });
    this.idem.set(`${actor}|${idem}`, { fingerprint, enrolment: id, audit_id });
    return this.ok(201, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
  }
  /**
   * The principals a caller holds toward an enrolment: those toward its fleet, and `enrolee` when the enrolment names them and they
   * are still an owner or a member of its fleet, as for the bind.
   */
  enrolmentHeld(actor, en) {
    const held = this.fleetHeld(actor, en.fleet);
    if (en.enrolee === actor && (this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) held.add('enrolee');
    return held;
  }
  /** Whether an enrolment's nonce may still be served to its enrolee: while it is open and its opener's authority stands. */
  nonceServed(en) { return en.state === 'open' && this.owns(en.created_by, en.fleet) && this.enabled(en.created_by); }
  /**
   * An enrolment's state, for the Fleet Owner who opened it, for any owner of its fleet and for the account it names: the state, the
   * expiry (Unix epoch seconds on this Backend's clock), the fleet, the role and the assignee. Anyone else, and an enrolment that does
   * not exist, is `not_found`. The account it names, and only it, is also given `binding_nonce`: the nonce while the enrolment is
   * open and its opener still owns the fleet, so that their own Reader can bind it, and null after, as a replay of the create does.
   */
  getEnrolment(actor, enrolmentId) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    const en = this.enrolments.get(enrolmentId);
    const held = en ? this.enrolmentHeld(actor, en) : new Set();
    if (!en || !(en.created_by === actor || this.allowed('enrolment.read', held))) return this.fail('not_found');
    if (!held.has('enrolee')) return this.ok(200, this.enrolmentState(en));
    return this.ok(200, { ...this.enrolmentState(en), binding_nonce: this.nonceServed(en) ? en.nonce : null });
  }
  /** Every enrolment `getEnrolment` answers to the caller, oldest first, and no nonce in any of them, the enrolee's own included. */
  listEnrolments(actor) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    const readable = (en) => en.created_by === actor || this.allowed('enrolment.read', this.enrolmentHeld(actor, en));
    return this.ok(200, { enrolments: [...this.enrolments.values()].filter(readable).map((en) => this.enrolmentState(en)) });
  }
  /**
   * The accounts of a fleet, for choosing the assignee of an enrolment or an assignment: its enabled owners and members, each as
   * an id and a display name and nothing else (no address, no role, no device), ordered by name then id. The fleet is looked up
   * as for its inventory: no relation is `not_found`, a member or an Instance Admin who does not own it is `forbidden`.
   */
  listFleetAccounts(actor, fleetId) {
    const o = this.openFleet(actor, fleetId);
    if (o.err) return o.err;
    if (!this.allowed('fleet.accounts', this.fleetHeld(actor, fleetId))) return this.fail('forbidden');
    const ids = [...new Set([...o.fleet.owners, ...this.membersOf(fleetId)])].filter((u) => this.enabled(u));
    const items = ids.map((u) => ({ user_id: u, display_name: this.users[u].name ?? u }))
      .sort((a, b) => (a.display_name < b.display_name ? -1 : a.display_name > b.display_name ? 1 : a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0));
    return this.ok(200, { items });
  }
  /** An enrolment is the authority of the owner who opened it: when that owner no longer owns the fleet the enrolment is void, its job is refused and nothing is bound or confirmed. */
  creatorLost(en) {
    if (this.owns(en.created_by, en.fleet) && this.enabled(en.created_by)) return null;
    if (this.auditDown) return this.fail('unavailable');
    const job = this.jobs.find((j) => j.id === en.job_id);
    this.move(job, 'refused', 'authority');
    en.state = 'failed';
    this.writeAudit(this.instance, 'job_refused', { job_id: job.id, fleet_id: en.fleet, enrolment_id: en.id });
    return this.fail('forbidden');
  }
  /**
   * Whether a device with this node key is already known to the Deployment. A device is keyed on its node key, the one thing it
   * proves by signing. Its own device id is a signed label and not a key: any key pair can sign any device id, so a device id
   * unique across the Deployment would let a squatter claim a real device's id first, block its enrolment and learn that it exists.
   */
  knownIdentity(nodeKey) {
    return Object.values(this.devices).some((x) => x.node_key === nodeKey)
      || [...this.enrolments.values()].some((x) => x.state === 'bound' && x.node_key === nodeKey);
  }
  /**
   * The Backend binds one device id to one enrolled key (the firmware's authority contract, section 3.5, rule 1). The holder of a device
   * id, if another node key already has it: the device that carries it (in any fleet, whatever its lifecycle), or else the enrolment that
   * is bound to it and not yet confirmed. Null when the id is free, or held by this very key.
   */
  holderOfDeviceId(uid, nodeKey) {
    const dev = Object.entries(this.devices).find(([, x]) => x.uid === uid && x.node_key !== nodeKey);
    if (dev) return { fleet: dev[1].fleet, device_id: dev[0] };
    const en = [...this.enrolments.values()].find((x) => x.state === 'bound' && x.uid === uid && x.node_key !== nodeKey);
    return en ? { fleet: en.fleet, enrolment_id: en.id } : null;
  }
  /**
   * The claim on a device id that is bound to another key puts the holder's binding in doubt: the holder could itself be the squatter. The
   * holder is contested until an Instance Admin resolves it, once: a second claim on a holder that is already contested opens nothing
   * more. A removed device is in no fleet and has nobody to tell, so it is refused and not contested. The audit being down changes no
   * answer, because a refusal changes nothing: then nothing is opened, and the claim is refused all the same.
   */
  openContest(holder, nodeKey) {
    if (this.auditDown || !holder.fleet) return null;
    const target = holder.device_id ? this.devices[holder.device_id] : this.enrolments.get(holder.enrolment_id);
    if (target.contested === true) {
      // the open contest learns one more claimant: a decision is about every key that was refused while it was open
      [...this.contests.values()].find((c) => c.state === 'open' && (c.device_id ?? null) === (holder.device_id ?? null) && (c.enrolment_id ?? null) === (holder.enrolment_id ?? null))?.claimants.add(nodeKey);
      return null;
    }
    const id = `ctst-${++this.counters.cst}`;
    target.contested = true;
    this.contests.set(id, { id, fleet_id: holder.fleet, device_id: holder.device_id ?? null, enrolment_id: holder.enrolment_id ?? null, opened_at: this.now, state: 'open', claimants: new Set([nodeKey]), uid: target.uid });
    if (holder.device_id) this.bump(holder.device_id);
    this.writeAudit(SYSTEM, 'device_id_contested', { fleet_id: holder.fleet, device_id: holder.device_id, enrolment_id: holder.enrolment_id, contest_id: id });
    return id;
  }
  /** What a decision leaves behind: the keys refused while a contest was open stay refused for that device id, and open no contest again. Backend-internal, never shown. */
  rememberClaimants(c) { for (const k of c.claimants) this.refusedClaims.add(`${c.uid}|${k}`); }
  /** The Fleet Owner's removal or revocation of a contested holder ends its contest: `resolved_by_owner`. Returns the contest's id, or undefined. */
  closeContestByOwner(deviceId, dev) {
    if (dev.contested !== true) return undefined;
    const c = [...this.contests.values()].find((x) => x.state === 'open' && x.device_id === deviceId);
    dev.contested = false;
    if (!c) return undefined;
    c.state = 'resolved_by_owner';
    this.rememberClaimants(c);
    return c.id;
  }
  contestView(c) { return { contest_id: c.id, fleet_id: c.fleet_id, device_id: c.device_id, enrolment_id: c.enrolment_id, opened_at: c.opened_at }; }
  /** The open contests of device ids, oldest first, for an Instance Admin and nobody else: ids only, and nothing of the claimant beyond the opaque id of the contest. */
  listContests(actor) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (!this.isAdmin(actor)) return this.fail('forbidden');
    const n = (c) => Number(c.id.slice(5));
    return this.ok(200, { items: [...this.contests.values()].filter((c) => c.state === 'open').sort((a, b) => n(a) - n(b)).map((c) => this.contestView(c)) });
  }
  /**
   * An Instance Admin resolves a contest, under an `Idempotency-Key`. It checks, in this order: the session, the key (400 without one), the
   * account (`forbidden` unless an Instance Admin, whether or not the contest exists), the request (`invalid_value`), a replay (the same
   * key and request answers 200 with the first answer; the same key with another request is `idempotency_conflict`), the contest (an
   * unknown or already resolved one is `not_found`) and the audit (`unavailable`). `keep` clears the contest: the holder works again
   * and the claimant stays refused. `retire` removes the holder as a Fleet Owner's removal would, or, for a bound enrolment, ends it
   * failed as the loss of its owner's authority does.
   */
  resolveContest(actor, contestId, body, { idempotency_key: idem } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    if (!this.isAdmin(actor)) return this.fail('forbidden');
    const outcome = body?.outcome;
    if (!CONTEST_OUTCOMES.includes(outcome)) return this.fail('invalid_value');
    const fingerprint = canon({ op: 'contest.resolve', contestId, outcome });
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.fingerprint === fingerprint ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    const c = this.contests.get(contestId);
    if (!c || c.state !== 'open') return this.fail('not_found');
    this.sweepJobs();
    if (this.auditDown) return this.fail('unavailable');
    const dev = c.device_id ? this.devices[c.device_id] : null;
    const en = c.enrolment_id ? this.enrolments.get(c.enrolment_id) : null;
    let cleared = null;
    if (outcome === 'keep') {
      (dev ?? en).contested = false;
      this.rememberClaimants(c);
      if (dev) this.bump(c.device_id);
    } else if (dev) {
      cleared = this.revokeDevice(c.device_id, dev, 'revoked');
      dev.removed = true;
      dev.fleet = null;
      dev.contested = false;
      const offer = this.pendingOffer(c.device_id);
      if (offer) { this.closeOffer(offer, 'withdrawn'); this.writeAudit(actor, 'offer_withdrawn', { device_id: c.device_id, fleet_id: c.fleet_id, offer_id: offer.id, target_user_id: offer.account_id }); }
      this.sweepTails();
      this.bump(c.device_id);
      this.writeAudit(actor, 'device_removed', { device_id: c.device_id, fleet_id: c.fleet_id, target_user_id: cleared ?? undefined });
    } else {
      const job = this.jobs.find((j) => j.id === en.job_id);
      this.move(job, 'refused', 'authority');
      en.state = 'failed';
      en.contested = false;
      this.writeAudit(this.instance, 'job_refused', { job_id: job.id, fleet_id: en.fleet, enrolment_id: en.id });
    }
    c.state = outcome === 'keep' ? 'kept' : 'retired';
    const audit_id = this.writeAudit(actor, outcome === 'keep' ? 'device_contest_kept' : 'device_contest_retired', { fleet_id: c.fleet_id, device_id: c.device_id ?? undefined, enrolment_id: c.enrolment_id ?? undefined, contest_id: c.id });
    const answer = { contest_id: c.id, outcome, fleet_id: c.fleet_id, device_id: c.device_id, enrolment_id: c.enrolment_id, audit_id };
    this.idem.set(`${actor}|${idem}`, { fingerprint, body: answer });
    return this.ok(200, answer);
  }
  /**
   * The Reader presents the device it holds over a direct connection and what the device said in its `hello`, signed for this
   * enrolment's nonce. The connection proves nothing about who may enrol: the enrolment does. The signature proves the node key is
   * held now and binds it to the device id. A first provisioning is accepted over the USB cable only, so a BLE bind is refused.
   */
  bindEnrolment(actor, enrolmentId, body) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const en = this.enrolments.get(enrolmentId);
    if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');
    this.sweepJobs();
    const d = body?.device;
    const shaped = typeof body?.fleet_id === 'string' && typeof body?.binding_nonce === 'string' && NONCE.test(body.binding_nonce) && ['ble', 'usb'].includes(body?.connection?.transport) && d
      && HEX32.test(d.device_uid ?? '') && HEX64.test(d.node_key ?? '') && SIG64.test(d.device_id_sig_nonce ?? '')
      && typeof d.hardware === 'string' && HARDWARE.test(d.hardware) && (d.variant === undefined || (typeof d.variant === 'string' && ID.test(d.variant))) && ['companion', 'repeater'].includes(d.role)
      && ['none', 'provisioned', 'corrupt'].includes(d.deployment_state) && VERSION.test(d.firmware_version ?? '') && Array.isArray(d.capabilities) && d.capabilities.length <= CAPABILITIES_MAX && d.capabilities.every((c) => typeof c === 'string');
    // the same device presenting the same signed answer again gets the same answer: the provisioning bytes do not change
    const repeat = en.state === 'bound' && shaped && en.bound_with === canon(body);
    if (en.state !== 'open' && !repeat) return this.fail('enrolment_state');
    const lost = this.creatorLost(en);
    if (lost) return lost;
    if (repeat) return this.ok(200, clone(en.bound_answer));
    if (!shaped) return this.fail('invalid_value');
    if (body.fleet_id !== en.fleet) return this.fail('wrong_fleet');
    if (body.binding_nonce !== en.nonce || !verifyDeviceId(d.device_uid, d.node_key, en.nonce, d.device_id_sig_nonce)) return this.fail('binding_invalid');
    if (d.deployment_state === 'provisioned' || this.knownIdentity(d.node_key)) return this.fail('already_enrolled');
    // a device id that another node key already holds is refused, and the claim it makes is contested: the holder's own audit says so, and
    // the answer is the one of a known device, which names no fleet. It changes nothing else, so the audit being down does not change it, and a removed device, which is in no fleet, has no audit to tell
    const holder = this.holderOfDeviceId(d.device_uid, d.node_key);
    if (holder) {
      // a key an Instance Admin already refused for this id, or that the holder's owner already cut off, opens nothing again
      if (!this.refusedClaims.has(`${d.device_uid}|${d.node_key}`)) this.openContest(holder, d.node_key);
      return this.fail('already_enrolled');
    }
    if (d.deployment_state === 'corrupt') return this.fail('invalid_value');
    if (body.connection.transport !== 'usb') return this.fail('cable_required');
    if (d.role !== en.role) return this.fail('role_mismatch');
    if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    if (this.auditDown) return this.fail('unavailable');
    const job = this.jobs.find((j) => j.id === en.job_id);
    en.state = 'bound';
    en.device_id = `dev-${++this.counters.dev + 100}`;
    en.uid = d.device_uid;
    en.node_key = d.node_key;
    en.fingerprint = fingerprintOf(d.node_key);
    en.revision = 1;
    // the provisioning lives as long as a bound enrolment waits for its confirmation
    en.provisioning_expires_at = this.now + ENROLMENT_TTL_S;
    en.hello = clone(d);
    en.transport = body.connection.transport;
    job.dispatched_at = this.now;
    job.device_id = en.device_id;
    this.move(job, 'dispatched');
    const audit_id = this.writeAudit(actor, 'enrolment_bound', { fleet_id: en.fleet, enrolment_id: en.id, job_id: job.id });
    const answer = { ...this.enrolmentView(en), job: this.jobView(job), provisioning: this.provisioningFor(en), audit_id };
    en.bound_with = canon(body);
    en.bound_answer = clone(answer);
    return this.ok(200, answer);
  }
  /**
   * The Reader reports what the device answered to the provisioning: its signed read-back (or the signed `deployment.get` that
   * follows an unsigned one), the device's refusal, or a record that is not there. The device is enrolled only when the read-back
   * is signed by the node key bound at the bind, names that device, and carries the Deployment and the revision that were sent.
   */
  confirmEnrolment(actor, enrolmentId, body) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    const en = this.enrolments.get(enrolmentId);
    if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');
    this.sweepJobs();
    if (en.state !== 'bound') return this.fail('enrolment_state');
    const lost = this.creatorLost(en);
    if (lost) return lost;
    // an enrolment whose bound device id is contested is not confirmed until an Instance Admin has decided
    if (en.contested === true) return this.fail('device_contested');
    const outcome = body?.outcome;
    const shaped = (outcome === 'provisioned' && typeof body.read_back === 'string' && Buffer.byteLength(body.read_back, 'utf8') <= READ_BACK_MAX_BYTES)
      || (outcome === 'refused' && typeof body.code === 'string' && DEVICE_REFUSAL.test(body.code))
      || (outcome === 'not_provisioned' && ['none', 'corrupt'].includes(body.deployment_state));
    if (!shaped) return this.fail('invalid_value');
    const job = this.jobs.find((j) => j.id === en.job_id);
    let rb = null;
    if (outcome === 'provisioned') {
      // the firmware's envelope: signed as a whole, it must say `ok`, and what it proves is its `result`
      const env = openSignedResult(body.read_back, en.node_key);
      const fresh = env && Number.isInteger(env.usig_boot) && env.usig_boot >= 0 && Number.isInteger(env.usig_seq) && env.usig_seq >= 0;
      rb = env && env.v === 1 && env.status === 'ok' && env.result && typeof env.result === 'object' ? { ...env.result, op: env.op, usig_boot: env.usig_boot, usig_seq: env.usig_seq } : null;
      const names = rb && (rb.op === 'deployment.get' || (rb.op === 'deployment.provision' && rb.device_id === en.uid && rb.node_key === en.node_key));
      if (!fresh || !rb || !names || rb.state !== 'provisioned' || rb.deployment_id !== this.id || rb.provision_revision !== en.revision) return this.fail('proof_invalid');
      // the limit is checked once more: another device may have been assigned to the account since the bind
      if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    }
    if (this.auditDown) return this.fail('unavailable');
    // a refusal other than `wrong_device` is a write the Reader may make again: the enrolment stays bound, and the refusal is recorded
    if (outcome === 'refused' && body.code !== 'wrong_device') {
      en.refusal = body.code;
      const audit_id = this.writeAudit(actor, 'enrolment_refused', { fleet_id: en.fleet, enrolment_id: en.id, job_id: job.id });
      return this.ok(200, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
    }
    if (outcome !== 'provisioned') {
      en.state = 'failed';
      this.move(job, 'failed', 'device_final');
      job.outcome.device_status = outcome === 'refused' ? body.code : body.deployment_state;
      const audit_id = this.writeAudit(actor, 'enrolment_failed', { fleet_id: en.fleet, enrolment_id: en.id, job_id: job.id });
      return this.ok(200, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
    }
    const h = en.hello;
    // the hardware, the firmware version and the capabilities are the device's unsigned `hello` claims: stored as reported and
    // marked so (`reported`); nothing is authorized on them, and a later signed answer that states one may correct it
    this.devices[en.device_id] = { fleet: en.fleet, role: en.role, reported: [...REPORTED], hardware: h.hardware, ...(h.variant === undefined ? {} : { variant: h.variant }), assigned: en.role === 'companion' ? en.enrolee : null, fingerprint: en.fingerprint, uid: en.uid, node_key: en.node_key, provision_revision: en.revision, usig: { boot: rb.usig_boot, seq: rb.usig_seq }, boot: rb.usig_boot, firmware: h.firmware_version, capabilities: h.capabilities, online: true, presence: { state: 'online', reason: null, mode: null, since: this.now }, connection_peer: this.instance, hold: null, needs_recovery: false, lifecycle: 'active', identity_sync: 'none', update: null };
    en.state = 'completed';
    en.refusal = null;
    this.move(job, 'succeeded', 'device_final');
    job.outcome.device_status = 'provisioned';
    this.emitAssignment(en.device_id, this.devices[en.device_id].assigned);
    this.bump(en.device_id);
    const audit_id = this.writeAudit(actor, 'enrolment_completed', { fleet_id: en.fleet, device_id: en.device_id, enrolment_id: en.id, job_id: job.id, target_user_id: this.devices[en.device_id].assigned ?? undefined });
    return this.ok(200, { ...this.enrolmentView(en), job: this.jobView(job), audit_id });
  }

  // ---- change operations: a preview that writes nothing, an apply that makes the job
  /** The update the preview shows: the release and the method, or the reason there is none. */
  resolveUpdate(dev, body) {
    const caps = dev.capabilities;
    const wanted = body.method;
    if (wanted !== undefined && !UPDATE_METHODS.includes(wanted)) return { err: this.fail('invalid_value') };
    if (typeof body.release_id !== 'string') return { err: this.fail('invalid_value') };
    // the release is looked up in the catalogue: a catalogue that cannot be read answers nothing of it, retryable
    if (this.catalogueDown) return { err: this.fail('unavailable') };
    const rel = this.releases[body.release_id];
    if (!rel || rel.state !== 'published') return { err: this.fail('release_not_published') };
    if (!this.builtFor(rel, dev) || !rel.roles.includes(dev.role)) return { err: this.fail('release_incompatible') };
    const supports = (m) => caps.includes(m === 'ota' ? 'update.ota' : 'update.serial_dfu');
    const candidates = (wanted ? [wanted] : UPDATE_METHODS).filter((m) => supports(m));
    if (wanted && !supports(wanted)) return { err: this.fail('unsupported', REASONS.no_capability) };
    const withRelease = candidates.filter((m) => rel.methods.includes(m));
    if (withRelease.length === 0) return { err: this.fail('release_incompatible') };
    const routable = withRelease.filter((m) => m === 'ota' || dev.hold?.serial_dfu === true);
    if (routable.length === 0) return { err: this.fail('not_reachable') };
    const method = routable[0];
    const cmp = cmpVersion(rel.version, dev.firmware);
    return { rel, method, route: method === 'ota' ? 'broker' : 'hold', cmp };
  }
  previewOperation(actor, deviceId, body) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    const op = body?.operation;
    if (!PREVIEW_OPERATIONS.includes(op)) return this.fail('invalid_value');
    if (!this.allowed(op, o.s.held)) return this.fail('forbidden');
    const dev = o.dev;
    if (!this.stillAllowed(op, dev)) return this.fail(this.denyCode(dev));
    const av = this.availability(op, dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    let args;
    let change;
    if (op === 'firmware.update') {
      if (dev.needs_recovery === true) return this.fail('needs_recovery');
      if (dev.update) return this.fail('device_busy');
      const r = this.resolveUpdate(dev, body);
      if (r.err) return r.err;
      if (r.cmp < 0) return this.fail('not_enabled', REASONS.downgrade);
      if (r.cmp === 0) return this.fail('invalid_value');
      args = { release_id: body.release_id, method: r.method };
      change = { current_version: dev.firmware, target_version: r.rel.version, release_id: body.release_id, method: r.method, route: r.route, direction: 'upgrade' };
    } else if (CONFIG_KINDS[op]) {
      if (dev.update || this.changeOpen(deviceId)) return this.fail('device_busy');
      const r = this.previewConfig(op, dev, body);
      if (r.err) return r.err;
      ({ args, change } = r);
    } else if (op === 'device.reboot') {
      if (dev.update || this.changeOpen(deviceId)) return this.fail('device_busy');
      args = {};
      change = { consequence: 'offline_until_return' };
    } else if (op === 'device.move') {
      const to = body.fleet_id;
      if (typeof to !== 'string' || !ID.test(to) || to === dev.fleet) return this.fail('invalid_value');
      const refused = this.destination(actor, to);
      if (refused) return refused;
      if (this.busyForMove(deviceId, dev)) return this.fail('device_busy');
      // the assignee stays only when they may hold a device of the destination; anyone else loses it, as by an unassignment
      const u = dev.assigned ?? null;
      const keeps = u !== null && this.inFleet(u, to);
      args = { fleet_id: to };
      change = { fleet_before: dev.fleet, fleet_after: to, assigned_user_before: u, assigned_user_after: keeps ? u : null, authorization_revoked_for: u !== null && !keeps ? [u] : [], ...(u !== null && !keeps ? { identity_job: true } : {}) };
    } else if (LIFECYCLE_OPERATIONS.includes(op)) {
      // a removal, a revocation and a report of loss each end the device's credentials and its assignment; a removal also takes it out of its fleet
      const u = dev.assigned ?? null;
      const before = this.lifecycleOf(dev);
      const after = op === 'device.report_lost' ? 'lost' : before === 'active' ? 'revoked' : before;
      args = {};
      change = { lifecycle_before: before, lifecycle_after: after, assigned_user_before: u, assigned_user_after: null, authorization_revoked_for: u !== null ? [u] : [], ...(op === 'device.remove' ? { fleet_before: dev.fleet, fleet_after: null } : {}) };
    } else if (op === 'device.offer') {
      // an offer is refused as an assignment would be: the account must be able to hold a device of the fleet, and a device that has an assignee is unassigned first
      // the target is an account of the fleet (`account_id`) or an address (`address`), exactly one; an address is not looked up: nothing here depends on whether it has an account
      if ((body.account_id !== undefined) === (body.address !== undefined)) return this.fail('invalid_value');
      const address = body.address !== undefined ? normalizeAddress(body.address) : null;
      const account = body.account_id;
      if (body.address !== undefined ? address === null : (typeof account !== 'string' || !ID.test(account))) return this.fail('invalid_value');
      const ttl = body.expires_in_s ?? OFFER_TTL_DEFAULT_S;
      if (!Number.isInteger(ttl) || ttl < OFFER_TTL_MIN_S || ttl > OFFER_TTL_MAX_S) return this.fail('invalid_value');
      if (address !== null) {
        if (dev.assigned ?? null) return this.fail('device_assigned');
        args = { address, expires_in_s: ttl };
        change = { offer_address: address, offer_expires_at: this.now + Math.min(ttl, this.invitationTtl), withdraws_offer_id: this.pendingOffer(deviceId)?.id ?? null };
      } else {
        if (!this.inFleet(account, dev.fleet)) return this.fail('user_not_in_fleet');
        if (dev.assigned ?? null) return this.fail('device_assigned');
        if (this.assignedCount(account) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
        args = { account_id: account, expires_in_s: ttl };
        change = { offer_account_id: account, offer_expires_at: this.now + ttl, withdraws_offer_id: this.pendingOffer(deviceId)?.id ?? null };
      }
    } else if (op === 'device.offer_withdraw') {
      const id = body.offer_id;
      if (typeof id !== 'string' || !ID.test(id)) return this.fail('invalid_value');
      const offer = this.offers.get(id);
      // an offer of another device is one this device does not have
      if (!offer || offer.device_id !== deviceId) return this.fail('not_found');
      const closed = OFFER_CLOSED[this.offerState(offer)];
      if (closed) return this.fail(closed);
      args = { offer_id: id };
      change = { offer_id: id, offer_account_id: offer.account_id };
    } else if (op === 'device.assign') {
      const u = body.user_id;
      if (typeof u !== 'string' || !ID.test(u)) return this.fail('invalid_value');
      if (!this.enabled(u) || !(this.owns(u, dev.fleet) || this.isMember(u, dev.fleet))) return this.fail('user_not_in_fleet');
      if (dev.assigned) return this.fail('device_assigned');
      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
      if (dev.update) return this.fail('device_busy');
      args = { user_id: u };
      change = { assigned_user_before: null, assigned_user_after: u, authorization_revoked_for: [], identity_job: true };
    } else {
      if (!dev.assigned) return this.fail('not_assigned');
      if (dev.update) return this.fail('device_busy');
      args = {};
      change = { assigned_user_before: dev.assigned, assigned_user_after: null, authorization_revoked_for: [dev.assigned], identity_job: true };
    }
    const id = this.next('prv');
    const p = { id, actor, device: deviceId, operation: op, args, rev: this.revOf(deviceId), expires_at: this.now + PREVIEW_TTL_S, change, consumed: false };
    p.confirm_token = `ct_${sha(`${id}|${actor}|${op}|${canon(args)}`).slice(0, 32)}`;
    this.previews.set(id, p);
    return this.ok(200, { preview_id: id, device_id: deviceId, operation: op, device_rev: p.rev, expires_at: p.expires_at, requires_confirmation: true, confirm_token: p.confirm_token, change });
  }
  /**
   * The preview of a change to a fleet (today only its health policy): a Fleet Owner of the fleet previews it, and it is applied
   * by `applyPreview` like any change, with its token. The fleet is looked up as for its audit (no relation is `not_found`, a member
   * or an Instance Admin who does not own it is `forbidden`), then the operation and the interval: `every_s` is a whole number of
   * seconds and not below the floor, else `invalid_value`. A preview is stale when the fleet's interval is no longer the one it showed.
   */
  previewFleetOperation(actor, fleetId, body) {
    const o = this.openFleet(actor, fleetId);
    if (o.err) return o.err;
    const op = body?.operation;
    if (!FLEET_CHANGES.includes(op)) return this.fail('invalid_value');
    if (!this.allowed(op, this.fleetHeld(actor, fleetId))) return this.fail('forbidden');
    const every = body.every_s;
    if (!Number.isInteger(every) || every < HEALTH_EVERY_MIN_S) return this.fail('invalid_value');
    const id = this.next('prv');
    const before = this.policyOf(fleetId);
    const p = { id, actor, fleet: fleetId, operation: op, args: { every_s: every }, before, expires_at: PREVIEW_TTL_S + this.now, change: { every_s_before: before, every_s_after: every }, consumed: false };
    p.confirm_token = `ct_${sha(`${id}|${actor}|${op}|${canon(p.args)}`).slice(0, 32)}`;
    this.previews.set(id, p);
    return this.ok(200, { preview_id: id, fleet_id: fleetId, operation: op, expires_at: p.expires_at, requires_confirmation: true, confirm_token: p.confirm_token, change: p.change });
  }
  /** The apply of a fleet's preview, checked in the order of any apply: the caller's right as it is now, a replay of the same key, that the preview is unused, unexpired and not stale, the confirmation, and the audit. It makes no job. */
  applyFleetPreview(actor, p, previewId, idem, token) {
    const o = this.openFleet(actor, p.fleet);
    if (o.err) return o.err;
    if (!this.allowed(p.operation, this.fleetHeld(actor, p.fleet))) return this.fail('forbidden');
    const replay = this.idem.get(`${actor}|${idem}`);
    if (replay !== undefined) return replay.preview === previewId ? this.ok(200, replay.body) : this.fail('idempotency_conflict');
    if (p.consumed === true) return this.fail('preview_consumed');
    if (p.expires_at <= this.now) return this.fail('preview_expired');
    if (this.policyOf(p.fleet) !== p.before) return this.fail('stale_preview');
    if (token == null) return this.fail('confirmation_required');
    if (p.confirm_token !== token) return this.fail('confirmation_invalid');
    if (this.auditDown) return this.fail('unavailable');
    o.fleet.health_policy = { every_s: p.args.every_s };
    Object.assign(p, { consumed: true });
    const audit_id = this.writeAudit(actor, 'health_policy_changed', { fleet_id: p.fleet, preview_id: p.id });
    const body = { preview_id: p.id, fleet_id: p.fleet, audit_id, job: null, health_policy: { every_s: p.args.every_s } };
    this.idem.set(`${actor}|${idem}`, { preview: previewId, body, early: false });
    return this.ok(202, body);
  }
  applyPreview(actor, previewId, { idempotency_key: idem, confirm_token: token } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const p = this.previews.get(previewId);
    if (!p || p.actor !== actor) return this.fail('preview_not_found');
    if (p.fleet !== undefined) return this.applyFleetPreview(actor, p, previewId, idem, token);
    // a removal, a revocation and a report of loss end what the next checks look at (the device, or its credentials): their replay is answered first
    // a key used for a removal, a revocation or a report of loss, or any used key on a removed device, is answered before the right is checked again: the first answer, which holds only the caller's own ids, or a conflict
    const used = this.idem.get(`${actor}|${idem}`);
    if (used && (used.early || this.devices[p.device]?.removed === true)) return used.preview === previewId ? this.ok(200, used.body) : this.fail('idempotency_conflict');
    const o = this.open(actor, p.device);
    if (o.err) return o.err;
    if (!this.allowed(p.operation, o.s.held)) return this.fail('forbidden');
    if (!this.stillAllowed(p.operation, o.dev)) return this.fail(this.denyCode(o.dev));
    const av = this.availability(p.operation, o.dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    if (p.consumed) return this.fail('preview_consumed');
    if (this.now >= p.expires_at) return this.fail('preview_expired');
    if (this.revOf(p.device) !== p.rev) return this.fail('stale_preview');
    // a preview with a change the device cannot take, or a value it would refuse, is never applied: nothing of it is sent
    if (p.change.applicable === false) return this.fail(p.change.changes.some((x) => x.validity === 'unsupported') ? 'unsupported' : 'invalid_value');
    const now = p.operation === 'firmware.update' ? this.resolveUpdate(o.dev, { release_id: p.args.release_id, method: p.args.method }) : null;
    if (now?.err) return now.err;
    if (p.operation === 'device.assign') {
      // the account and its count are not the device's, so the revision does not show a change of them
      const u = p.args.user_id;
      if (!this.enabled(u) || !(this.owns(u, o.dev.fleet) || this.isMember(u, o.dev.fleet))) return this.fail('user_not_in_fleet');
      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
    }
    if (p.operation === 'device.move') {
      // the destination, the assignee's place in it and the jobs of the device are not the device's revision: checked again as they are now
      const refused = this.destination(actor, p.args.fleet_id);
      if (refused) return refused;
      if (p.change.assigned_user_after !== null && !this.inFleet(p.change.assigned_user_after, p.args.fleet_id)) return this.fail('user_not_in_fleet');
      if (this.busyForMove(p.device, o.dev)) return this.fail('device_busy');
    }
    if (p.operation === 'device.offer') {
      // the account is not the device's, and an offer does not move the revision: both are checked again as they are now
      const u = p.args.account_id;
      if (u !== undefined) {
        if (!this.inFleet(u, o.dev.fleet)) return this.fail('user_not_in_fleet');
        if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');
      }
      const pending = this.pendingOffer(p.device);
      if (pending && pending.id !== p.change.withdraws_offer_id) return this.fail('stale_preview');
    }
    if (p.operation === 'device.offer_withdraw') {
      const closed = OFFER_CLOSED[this.offerState(this.offers.get(p.args.offer_id))];
      if (closed) return this.fail(closed);
    }
    if (token === undefined) return this.fail('confirmation_required');
    if (token !== p.confirm_token) return this.fail('confirmation_invalid');
    if (this.auditDown) return this.fail('unavailable');
    const dev = o.dev;
    const fleetBefore = dev.fleet;
    let job = null;
    let action;
    let cleared;
    let contestClosed;
    let offer = null;
    /** Pending offers this apply withdraws besides the one it names: an older offer of the device, or every pending one when its place or its credentials end. */
    const withdrawn = [];
    if (p.operation === 'firmware.update') {
      const r = now;
      job = this.makeJob('firmware.update', actor, dev, p.device, { release_id: p.args.release_id, method: p.args.method }, JOB_TTL_S);
      job.update = { release_id: p.args.release_id, from_version: dev.firmware, to_version: r.rel.version, method: p.args.method, phase: 'queued', percent: null, recovery: null };
      dev.update = { job_id: job.id, release_id: p.args.release_id, phase: 'queued' };
      action = 'update_started';
    } else if (CONFIG_KINDS[p.operation]) {
      job = this.makeJob(p.operation, actor, dev, p.device, clone(p.args), JOB_TTL_S);
      job.config = { changes: p.args.changes.map(({ key, value }) => ({ key, value: clone(value), outcome: 'pending' })) };
      // the desired value is what the Backend now asks for, set here and only here; the acknowledged value waits for the device's signed word
      dev.config ??= {};
      for (const { key, value } of p.args.changes) dev.config[key] = { ...(dev.config[key] ?? {}), desired: { value: clone(value), set_at: this.now, job_id: job.id } };
      action = 'config_requested';
    } else if (p.operation === 'device.reboot') {
      job = this.makeJob('device.reboot', actor, dev, p.device, {}, JOB_TTL_S);
      job.reboot = { phase: 'requested' };
      action = 'reboot_requested';
    } else if (p.operation === 'device.assign') {
      dev.assigned = p.args.user_id;
      dev.identity_sync = 'pending';
      this.emitAssignment(p.device, dev.assigned);
      job = this.makeJob('device.assign', actor, dev, p.device, { user_id: p.args.user_id }, JOB_TTL_S);
      job.assignment_stamp = this.applied.get(p.device);
      dev.grant = { stamp: job.assignment_stamp, user: p.args.user_id };
      action = 'device_assigned';
    } else if (p.operation === 'device.unassign') {
      const was = dev.assigned;
      dev.assigned = null;
      dev.identity_sync = 'pending';
      this.emitAssignment(p.device, null);
      job = this.makeJob('device.unassign', actor, dev, p.device, { user_id: was }, JOB_TTL_S);
      job.assignment_stamp = this.applied.get(p.device);
      dev.retire = { stamp: job.assignment_stamp, was };
      action = 'device_unassigned';
    } else if (p.operation === 'device.offer') {
      // a newer offer for the device withdraws the older pending one: a device has at most one pending offer
      const older = this.pendingOffer(p.device);
      offer = this.makeOffer(actor, p.device, p.args);
      if (older) withdrawn.push([older, { replaced_by_offer_id: offer.id }]);
      action = 'offer_made';
    } else if (p.operation === 'device.offer_withdraw') {
      offer = this.offers.get(p.args.offer_id);
      this.closeOffer(offer, 'withdrawn');
      action = 'offer_withdrawn';
    } else if (p.operation === 'device.move') {
      dev.fleet = p.args.fleet_id;
      if (p.change.assigned_user_after === null && dev.assigned) {
        // the assignee may not hold a device of the destination: the same unassignment as an owner's, with its put and its identity job
        cleared = dev.assigned;
        dev.assigned = null;
        dev.identity_sync = 'pending';
        this.emitAssignment(p.device, null);
        job = this.makeJob('device.unassign', actor, dev, p.device, { user_id: cleared }, JOB_TTL_S);
        job.assignment_stamp = this.applied.get(p.device);
        dev.retire = { stamp: job.assignment_stamp, was: cleared };
      }
      action = 'device_moved';
    } else {
      cleared = this.revokeDevice(p.device, dev, p.operation === 'device.report_lost' ? 'lost' : 'revoked');
      if (p.operation !== 'device.report_lost') contestClosed = this.closeContestByOwner(p.device, dev);
      if (p.operation === 'device.remove') { dev.removed = true; dev.fleet = null; }
      action = LIFECYCLE_ACTIONS[p.operation];
    }
    // an offer is made for the device in its fleet: a move, a removal, a revocation and a report of loss withdraw a pending one
    if (LIFECYCLE_OPERATIONS.includes(p.operation) && this.pendingOffer(p.device)) withdrawn.push([this.pendingOffer(p.device), {}]);
    if (!OFFER_OPERATIONS.includes(p.operation)) this.bump(p.device);
    p.consumed = true;
    const ids = { device_id: p.device, fleet_id: p.operation === 'device.remove' ? fleetBefore : dev.fleet, job_id: job?.id, preview_id: p.id };
    if (offer) { ids.offer_id = offer.id; ids.target_user_id = offer.account_id; }
    if (p.operation === 'device.move') ids.from_fleet_id = fleetBefore;
    if (cleared) ids.target_user_id = cleared;
    if (contestClosed) ids.contest_id = contestClosed;
    if (p.args.release_id) ids.release_id = p.args.release_id;
    if (p.operation === 'device.assign' || p.operation === 'device.unassign') ids.target_user_id = p.operation === 'device.assign' ? p.args.user_id : job.args.user_id;
    if (CONFIG_KINDS[p.operation]) ids.config_keys = p.args.changes.map((ch) => ch.key);
    const audit_id = this.writeAudit(actor, action, ids);
    for (const [older, more] of withdrawn) {
      this.closeOffer(older, 'withdrawn');
      this.writeAudit(actor, 'offer_withdrawn', { device_id: p.device, fleet_id: fleetBefore, offer_id: older.id, target_user_id: older.account_id, preview_id: p.id, ...more });
    }
    // a subscription to the live log of a device that moved, or whose credentials ended, ends with it
    if (LIFECYCLE_OPERATIONS.includes(p.operation)) this.sweepTails();
    const body = { preview_id: p.id, device_rev: this.revOf(p.device), audit_id, job: job ? this.jobView(job) : null };
    if (offer) body.offer = this.offerView(offer);
    this.idem.set(`${actor}|${idem}`, { preview: previewId, body, early: LIFECYCLE_OPERATIONS.includes(p.operation) && p.operation !== 'device.move' });
    return this.ok(202, body);
  }
  /**
   * The credentials of a device stop being accepted: every job of it that still waits is refused, since nothing is sent to it
   * now, and a job already sent ends at its abandon deadline, because nothing it answers is accepted. Its assignee loses it at
   * once (one federated put, and no identity job: the device is sent nothing). What it holds is sealed: nothing it reports
   * changes the Backend's record of it. Returns the account whose assignment ended, if any.
   */
  revokeDevice(deviceId, dev, lifecycle) {
    for (const j of this.jobs) {
      if (j.device_id !== deviceId || j.state !== 'accepted') continue;
      this.move(j, 'refused', 'nothing_ran');
      if (j.operation === 'firmware.update') this.closeUpdate(j, 'cancelled');
      this.writeAudit(this.instance, 'job_refused', { job_id: j.id, device_id: deviceId, fleet_id: j.fleet_id });
    }
    const was = dev.assigned ?? null;
    if (was) { dev.assigned = null; this.emitAssignment(deviceId, null); }
    dev.identity_sync = 'none';
    dev.retire = null;
    dev.grant = null;
    dev.lifecycle = lifecycle === 'lost' || this.lifecycleOf(dev) === 'lost' ? 'lost' : 'revoked';
    if (!dev.seal) {
      dev.seal = { state: this.sealOf(dev), jobs: this.jobs.length };
      for (const j of this.jobs) if (j.device_id === deviceId) j.sealed_at = j.history.length;
    }
    return was;
  }
  // ---- device assignment offers: the offering half. Making and withdrawing one go through the preview and the apply above.
  /** The state of an offer now: a pending offer is expired once the clock reaches its expiry, with or without anything run. */
  offerState(o) { return o.state === 'pending' && this.now >= o.expires_at ? 'expired' : o.state; }
  /** The one pending offer of a device, or none. */
  pendingOffer(deviceId) { return [...this.offers.values()].find((o) => o.device_id === deviceId && this.offerState(o) === 'pending') ?? null; }
  makeOffer(actor, deviceId, args) {
    const id = this.next('aoff');
    // an offer to an address is never longer than an invitation lives, whether or not it needs one: nothing about the address shows in the expiry
    let expires = this.now + (args.address !== undefined ? Math.min(args.expires_in_s, this.invitationTtl) : args.expires_in_s);
    let invitation = null;
    // an offer to an address with no account is made with an invitation, and expires with it; whether the address has an account is answered by nothing the owner can read
    if (args.address !== undefined && this.accountByAddress(args.address) === null) invitation = this.issueInvitation(args.address);
    const o = { id, device_id: deviceId, account_id: args.account_id ?? null, address: args.address ?? null, invitation: invitation?.id ?? null, offered_by: actor, state: 'pending', created_at: this.now, expires_at: expires, answered_at: null, withdrawn_at: null, history: ['pending'] };
    this.offers.set(o.id, o);
    return o;
  }
  /** The account that holds an address (any account, disabled or not: its address is taken), or null. */
  accountByAddress(address) { return Object.entries(this.users).find(([, u]) => normalizeAddress(u.email) === address)?.[0] ?? null; }
  /** The account an offer belongs to: the one it names, or the one that holds the address it was made to, if any does yet. */
  offerAccount(o) { return o.account_id ?? (o.address !== null && o.address !== undefined ? this.accountByAddress(o.address) : null); }
  /**
   * The invitation an offer to an unknown address carries: the identity module's, issued by the Backend. Here it is recorded and no mail is
   * sent. One is pending per address: issuing again replaces it, as the identity module invites an address again, and its life starts anew.
   */
  issueInvitation(address) {
    const old = this.invitations.get(address);
    if (old && old.state === 'pending') old.state = 'superseded';
    const inv = { id: this.next('inv'), address, issued_at: this.now, expires_at: this.now + this.invitationTtl, state: 'pending', account_id: null };
    this.invitations.set(address, inv);
    this.invitationLog.push(inv);
    return inv;
  }
  /**
   * The person opens the invitation of an address and its account is made and active: the identity module's, not a request of this API,
   * so a world step in the cases. An invitation that has run out makes nothing. From then on the pending offers made to the address are the account's own.
   */
  activateInvitation(address, user) {
    const addr = normalizeAddress(address);
    const inv = addr === null ? undefined : this.invitations.get(addr);
    if (!inv || inv.state !== 'pending') return { activated: false, refused: 'not_found' };
    if (this.now >= inv.expires_at) { inv.state = 'expired'; return { activated: false, refused: 'invitation_expired' }; }
    if (this.users[user] !== undefined) return { activated: false, refused: 'account_exists' };
    this.users[user] = { name: `${user} (synthetic, invited)`, email: addr };
    inv.state = 'accepted';
    inv.account_id = user;
    return { activated: true, account_id: user };
  }
  /** An offer leaves `pending` once, for a final state, at the time of the clock. */
  closeOffer(o, state) {
    o.state = state;
    o.history.push(state);
    if (state === 'withdrawn') o.withdrawn_at = this.now; else o.answered_at = this.now;
  }
  /** An offer as its offerer's side reads it: ids, its state and its times, and nothing else. */
  offerView(o) {
    const state = this.offerState(o);
    // an offer to an address shows that address to the owners of the fleet as `offered_to` and never an account, whether or not the address has one
    return { id: o.id, device_id: o.device_id, ...(o.address ? { offered_to: o.address } : { account_id: o.account_id }), offered_by: o.offered_by, state, created_at: o.created_at, expires_at: o.expires_at, ...(o.answered_at !== null ? { answered_at: o.answered_at } : {}), ...(o.withdrawn_at !== null ? { withdrawn_at: o.withdrawn_at } : {}) };
  }
  /** Whether an account holds `device.assign` on a device now: an enabled owner of its fleet, the device in it and live. */
  holdsAssign(u, deviceId) {
    const s = this.standing(u, deviceId);
    return this.enabled(u) && s.exists && this.allowed('device.assign', s.held) && this.stillAllowed('device.assign', s.dev);
  }
  /** Every offer of a device, in every state, newest first: a direct read of the Backend's records for a Fleet Owner of its fleet. */
  listDeviceAssignmentOffers(actor, deviceId) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('offers.list', o.s.held)) return this.fail('forbidden');
    const n = (x) => Number(x.id.replace('aoff-', ''));
    const items = [...this.offers.values()].filter((x) => x.device_id === deviceId).sort((x, y) => y.created_at - x.created_at || n(y) - n(x)).map((x) => this.offerView(x));
    return this.ok(200, { device_id: deviceId, items });
  }
  /**
   * The answer to an offer, made by the account offered the device on the Reader API: not a request of this API, so a world step
   * in the cases. An accept assigns the device with the effect of the offerer's own `device.assign`: the assignment is in force at
   * once, one federated put, the identity job (the offerer's, as theirs would have been) and `identity_sync` pending. A refusal
   * changes nothing and the offer stays as it was. A decline needs no authority of the offerer and looks at nobody's devices.
   */
  answerOffer(offerId, account, answer) {
    const refuse = (code) => ({ answered: false, refused: code });
    const o = this.offers.get(offerId);
    // another account's offer, like one that does not exist, is not found: the Reader API's own rule
    if (!o || this.offerAccount(o) !== account || !this.session(account)) return refuse('not_found');
    const closed = OFFER_CLOSED[this.offerState(o)];
    if (closed) return refuse(closed);
    const dev = this.devices[o.device_id];
    if (answer === 'accept') {
      if (!this.holdsAssign(o.offered_by, o.device_id)) return refuse('offer_authority_lost');
      // the account the offer names may already hold the device: then nothing is assigned again
      if (dev.assigned && dev.assigned !== account) return refuse('device_assigned');
      // an offer to an address does not need the account to be in the fleet: membership starts at the accept
      if (o.address === null && !this.inFleet(account, dev.fleet)) return refuse('user_not_in_fleet');
      if (!dev.assigned && this.assignedCount(account) >= MAX_DEVICES_PER_USER) return refuse('assignment_limit');
      if (dev.update) return refuse('device_busy');
    }
    if (this.auditDown) return refuse('unavailable');
    const ids = { device_id: o.device_id, fleet_id: dev.fleet, offer_id: o.id, target_user_id: account };
    if (answer !== 'accept') {
      this.closeOffer(o, 'declined');
      this.writeAudit(account, 'offer_declined', ids);
      return { answered: true, state: 'declined' };
    }
    let job = null;
    if (!dev.assigned) {
      dev.assigned = account;
      dev.identity_sync = 'pending';
      this.emitAssignment(o.device_id, account);
      job = this.makeJob('device.assign', o.offered_by, dev, o.device_id, { user_id: account }, JOB_TTL_S);
      job.assignment_stamp = this.applied.get(o.device_id);
      dev.grant = { stamp: job.assignment_stamp, user: account };
      this.bump(o.device_id);
    }
    if (this.membership === 'recorded' && !this.owns(account, dev.fleet) && !this.isMember(account, dev.fleet)) this.fleets[dev.fleet].members.push(account);
    this.accepts.push({ offer: o.id, account: account, right: this.holdsAssign(o.offered_by, o.device_id) });
    this.closeOffer(o, 'accepted');
    this.writeAudit(account, 'offer_accepted', { ...ids, job_id: job?.id });
    return { answered: true, state: 'accepted', ...(job ? { job_id: job.id } : {}) };
  }
  /**
   * What must hold of every offer: a device has at most one pending offer; a final state is never left; the lifetime is within its
   * bounds; an answer time only on an answered offer and a withdrawal time only on a withdrawn one; every accept was made while its
   * offerer held `device.assign` and left its offer `accepted`; no offer, list or audit entry carries an account's
   * address; and the audit names an offer on an offer's entries and on no other.
   */
  offerProblems() {
    const bad = [];
    const offers = [...this.offers.values()];
    const pending = offers.filter((o) => this.offerState(o) === 'pending').map((o) => o.device_id);
    if (new Set(pending).size !== pending.length) bad.push('a device has two pending offers');
    for (const o of offers) {
      if (o.history.slice(1).some((x) => x === 'pending') || o.history.length > 2 || !o.history.every((x) => OFFER_STATES.includes(x))) bad.push(`offer ${o.id} left a final state, or is in a state that is not one: ${o.history.join(' -> ')}`);
      const ttl = o.expires_at - o.created_at;
      if (ttl < OFFER_TTL_MIN_S || ttl > OFFER_TTL_MAX_S) bad.push(`offer ${o.id} lives ${ttl} seconds`);
      const inv = o.invitation === null ? null : this.invitationLog.find((x) => x.id === o.invitation);
      if (inv && o.expires_at > inv.expires_at) bad.push(`offer ${o.id} outlives the invitation it was made with`);
      if ((o.account_id === null) === (o.address === null)) bad.push(`offer ${o.id} names an account and an address, or neither`);
      if ((o.answered_at !== null) !== ['accepted', 'declined'].includes(o.state) || (o.withdrawn_at !== null) !== (o.state === 'withdrawn')) bad.push(`offer ${o.id} is ${o.state} and its times disagree`);
    }
    for (const a of this.accepts) {
      if (!a.right) bad.push(`offer ${a.offer} was accepted after its offerer lost device.assign`);
      if (this.offers.get(a.offer).state !== 'accepted') bad.push(`offer ${a.offer} was accepted and is ${this.offers.get(a.offer).state}`);
    }
    // an address is where the owner typed it and nowhere else: not in an offer's record, in the audit, or in the view of an offer that was not made to an address; and an offer to an address shows no account
    const text = JSON.stringify([offers.map((o) => ({ ...o, address: undefined })), offers.filter((o) => o.address === null).map((o) => this.offerView(o)), this.audit]);
    for (const u of Object.values(this.users)) if (u.email && text.includes(u.email)) bad.push('an offer or the audit carries an account\'s address');
    for (const o of offers) if (o.address !== null && (JSON.stringify(this.audit).includes(o.address) || 'account_id' in this.offerView(o) || this.offerView(o).offered_to !== o.address)) bad.push(`the audit carries the address of offer ${o.id}, or its view shows an account`);
    for (const e of this.audit) if ((e.offer_id !== undefined) !== OFFER_ACTIONS.includes(e.action) || (e.replaced_by_offer_id !== undefined && e.action !== 'offer_withdrawn')) bad.push(`audit entry ${e.id} names an offer without being an offer's, or is one's that names none`);
    return bad;
  }
  /** What a device holds that only its own word may change: sealed when its credentials are revoked, never to change after. */
  sealOf(dev) { return canon({ firmware: dev.firmware, needs_recovery: dev.needs_recovery === true, config: dev.config ?? null, usig: dev.usig ?? null }); }
  /** A health, diagnostics or log read is a job, made at once: it changes nothing on the device. */
  startRead(actor, deviceId, body, { idempotency_key: idem } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    const op = body?.operation;
    if (!READ_OPS[op]) return this.fail('invalid_value');
    if (!this.allowed(op, o.s.held)) return this.fail('forbidden');
    if (!this.stillAllowed(op, o.dev)) return this.fail(this.denyCode(o.dev));
    const av = this.availability(op, o.dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    if (body.lines !== undefined && (op !== 'logs.read' || !Number.isInteger(body.lines) || body.lines < 1 || body.lines > LOG_LINES_MAX)) return this.fail('invalid_value');
    const args = op === 'logs.read' ? { lines: body.lines ?? LOG_LINES_DEFAULT } : {};
    const fingerprint = canon({ deviceId, op, args });
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.fingerprint === fingerprint ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    this.sweepJobs();
    if (this.jobs.filter((j) => j.device_id === deviceId && READ_OPS[j.operation] && ['accepted', 'dispatched', 'running'].includes(j.state)).length >= MAX_OPEN_READS) return this.fail('device_busy');
    if (this.auditDown) return this.fail('unavailable');
    const job = this.makeJob(op, actor, o.dev, deviceId, args, READ_TTL_S);
    const audit_id = this.writeAudit(actor, 'job_requested', { device_id: deviceId, fleet_id: o.dev.fleet, job_id: job.id });
    const out = { audit_id, job: this.jobView(job) };
    this.idem.set(`${actor}|${idem}`, { fingerprint, body: out });
    return this.ok(202, out);
  }

  /**
   * A console line, sent at once as one job with no preview and no confirmation, as the owner decided: the line runs when it is
   * sent and is still audited. The request makes every check a preview would, in this order: the session and the
   * `Idempotency-Key`; the caller's right (a Fleet Owner of the device's fleet: no relation is `not_found`, a relation without the
   * right `forbidden`); the device's lifecycle (`device_revoked` unless it is live); `cli.run` listed (`unsupported`); the line's
   * bounds (`invalid_value`); a replay (the same key and line answer the first job, another line under the key is
   * `idempotency_conflict`), before the device is found busy, because the job a replay names is what makes it busy; one console
   * line, change of settings or reboot open (`device_busy`); the audit (`unavailable`).
   */
  runConsole(actor, deviceId, body, { idempotency_key: idem } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('console.run', o.s.held)) return this.fail('forbidden');
    if (!this.stillAllowed('console.run', o.dev)) return this.fail(this.denyCode(o.dev));
    const av = this.availability('console.run', o.dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    const line = body?.line;
    if (!consoleLineOk(line) || Object.keys(body).some((k) => k !== 'line')) return this.fail('invalid_value');
    // the replay is told by a hash of the line, kept with the key: the line itself is not kept
    const fingerprint = canon({ deviceId, op: 'console.run', line: sha(line) });
    const seen = this.idem.get(`${actor}|${idem}`);
    if (seen) return seen.fingerprint === fingerprint ? this.ok(200, seen.body) : this.fail('idempotency_conflict');
    this.sweepJobs();
    if (o.dev.update || this.changeOpen(deviceId)) return this.fail('device_busy');
    if (this.auditDown) return this.fail('unavailable');
    const job = this.makeJob('console.run', actor, o.dev, deviceId, { line_bytes: Buffer.byteLength(line, 'utf8') }, CONSOLE_TTL_S);
    job.console = { line_bytes: job.args.line_bytes, outcome: 'pending' };
    this.consoleLines.set(job.id, line);
    const audit_id = this.writeAudit(actor, 'console_requested', { device_id: deviceId, fleet_id: o.dev.fleet, job_id: job.id, line_bytes: job.args.line_bytes });
    const out = { audit_id, job: this.jobView(job) };
    this.idem.set(`${actor}|${idem}`, { fingerprint, body: out });
    return this.ok(202, out);
  }

  // ---- the live log tail: a subscription with a lease, read as a stream, its creator's alone
  tailView(t) {
    return { subscription_id: t.id, device_id: t.device, fleet_id: t.fleet, state: t.state, started_at: t.started_at, renewed_at: t.renewed_at, expires_at: t.expires_at, lease_s: LOGTAIL_LEASE_S, ended_reason: t.ended_reason };
  }
  activeTails() { return [...this.tails.values()].filter((t) => t.state === 'active'); }
  /** An audit entry of a subscription; one owed by an end made while the audit was down is written when it is back. */
  tailAudit(actor, action, t) {
    const ids = { device_id: t.device, fleet_id: t.fleet, subscription_id: t.id };
    if (this.auditDown) { this.owedAudit.push([actor, action, ids, this.now]); return null; }
    return this.writeAudit(actor, action, ids);
  }
  /** A subscription ends: nothing is passed to it afterwards, its stream ends with the reason, and the end is audited (by its caller when they ended it, by this peer otherwise). */
  endTail(t, reason) {
    t.state = 'ended';
    t.ended_reason = reason;
    t.ended_at = this.now;
    t.events.push({ id: `ev-${++this.counters.tev}`, kind: 'ended', at: this.now, reason });
    this.tailAudit(reason === 'client' ? t.actor : this.instance, reason === 'expired' ? 'logtail_expired' : 'logtail_ended', t);
  }
  /** Whether the caller of a subscription may still see the device's log: a session, a device that is in the fleet it was in, and the principal `fleet_owner` toward it. */
  tailStillOwed(t) {
    if (!this.session(t.actor)) return 'authority';
    const dev = this.devices[t.device];
    if (!dev || !this.live(dev)) return 'revoked';
    if (dev.fleet !== t.fleet) return 'moved';
    if (!this.allowed('logtail.subscribe', this.standing(t.actor, t.device).held)) return 'authority';
    return null;
  }
  /** Owed entries are written once the audit is back; a subscription whose lease ran out, whose device moved or was revoked, or whose caller lost the right, ends. */
  sweepTails() {
    if (!this.auditDown) while (this.owedAudit.length) this.writeAudit(...this.owedAudit.shift());
    let ended = 0;
    for (const t of this.activeTails()) {
      const why = this.now >= t.expires_at ? 'expired' : this.tailStillOwed(t);
      if (why) { this.endTail(t, why); ended++; }
    }
    this.sweepDebugTails();
    return { ended };
  }
  /** A Fleet Owner subscribes to the live log of a device: a lease of LOGTAIL_LEASE_S, renewable, audited. The peer that holds the device's connection serves it. */
  subscribeLogTail(actor, deviceId) {
    const o = this.open(actor, deviceId);
    if (o.err) return o.err;
    if (!this.allowed('logtail.subscribe', o.s.held)) return this.fail('forbidden');
    if (!this.stillAllowed('logtail.subscribe', o.dev)) return this.fail(this.denyCode(o.dev));
    const av = this.availability('logtail.subscribe', o.dev);
    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);
    if (!this.holds(o.dev) || o.dev.online !== true) return this.fail('not_reachable');
    this.sweepTails();
    const open = this.activeTails();
    if (open.filter((t) => t.device === deviceId).length >= LOGTAIL_MAX_PER_DEVICE || open.filter((t) => t.actor === actor).length >= LOGTAIL_MAX_PER_CALLER) return this.fail('subscription_limit');
    if (this.auditDown) return this.fail('unavailable');
    const t = { id: `tail-${++this.counters.tail}`, actor, device: deviceId, fleet: o.dev.fleet, state: 'active', started_at: this.now, renewed_at: this.now, expires_at: this.now + LOGTAIL_LEASE_S, ended_reason: null, events: [], dropped: [], trail: [], owner_at_start: this.standing(actor, deviceId).held.has('fleet_owner') };
    this.tails.set(t.id, t);
    const audit_id = this.writeAudit(actor, 'logtail_started', { device_id: deviceId, fleet_id: t.fleet, subscription_id: t.id });
    return this.ok(201, { ...this.tailView(t), audit_id });
  }
  /** The creator's own subscription, checked again as it is now: anyone else is told not_found; a caller who lost the right ends it, and is told what the device rule tells them. */
  ownTail(actor, id) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    this.sweepTails();
    const t = this.tails.get(id);
    if (!t || t.actor !== actor) return { err: this.fail('not_found') };
    return { t };
  }
  /** A subscription that ended because its caller lost the right answers what the device rule tells them now: not_found or forbidden. */
  lostRight(t) {
    if (t.state !== 'ended' || t.ended_reason !== 'authority') return null;
    const o = this.open(t.actor, t.device);
    if (o.err) return o.err;
    return this.allowed('logtail.subscribe', o.s.held) ? null : this.fail('forbidden');
  }
  /** A renewal: the lease runs LOGTAIL_LEASE_S from now, never more. An ended subscription is not renewed: a new one is made. */
  renewLogTail(actor, id) {
    const g = this.ownTail(actor, id);
    if (g.err) return g.err;
    const { t } = g;
    const lost = this.lostRight(t);
    if (lost) return lost;
    if (t.state !== 'active') return this.fail('subscription_ended');
    if (this.auditDown) return this.fail('unavailable');
    t.renewed_at = this.now;
    t.expires_at = this.now + LOGTAIL_LEASE_S;
    const audit_id = this.writeAudit(actor, 'logtail_renewed', { device_id: t.device, fleet_id: t.fleet, subscription_id: t.id });
    return this.ok(200, { ...this.tailView(t), audit_id });
  }
  /** Leaving the page: the subscription ends at once, even with the audit down (its entry is then owed). Ending one that has ended is answered with it and writes nothing. */
  endLogTail(actor, id) {
    const g = this.ownTail(actor, id);
    if (g.err) return g.err;
    if (g.t.state === 'active') this.endTail(g.t, 'client');
    return this.ok(200, this.tailView(g.t));
  }
  /** The stream: the events after `after` (the Last-Event-ID), lines and the end. A caller who lost the right is refused as the device rule says, and the subscription has ended. */
  readLogTail(actor, id, { after } = {}) {
    const g = this.ownTail(actor, id);
    if (g.err) return g.err;
    const { t } = g;
    const lost = this.lostRight(t);
    if (lost) return lost;
    const from = typeof after === 'string' && /^ev-[0-9]+$/.test(after) ? Number(after.slice(3)) : 0;
    const events = t.events.filter((e) => Number(e.id.slice(3)) > from).map((e) => clone(e));
    // lines the buffer dropped after the reader's last event are not silently skipped: one gap event says how many, under the id of the last of them
    const missed = t.dropped.filter((n) => n > from);
    if (missed.length) events.unshift({ id: `ev-${Math.max(...missed)}`, kind: 'gap', at: this.now, dropped: missed.length });
    return this.ok(200, { ...this.tailView(t), events });
  }
  /**
   * A line of a device's log, as the Backend passes it: only from the firmware's `logs` stream, only the firmware's named fields,
   * an event and a caller of the firmware's names (else it is no log line and is withheld), and a `what` that is a short name and
   * none of the secrets, keys, message texts, packets or positions the Backend holds (else it is removed: null, and `redacted`).
   * Nothing else of what the device sent is copied: no message text and no packet contents can pass.
   */
  logLine(ev) {
    if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) return null;
    if (!LOG_EVENTS.includes(ev.event) || !LOG_CALLERS.includes(ev.caller)) return null;
    let what = typeof ev.what === 'string' ? ev.what : null;
    let redacted = false;
    if (what !== null && (!LOG_WHAT.test(what) || this.leaksIn(what))) { what = null; redacted = true; }
    return {
      ts: Number.isInteger(ev.ts) && ev.ts >= 0 ? ev.ts : null, event: ev.event, caller: ev.caller, what,
      count: Number.isInteger(ev.count) && ev.count >= 1 && ev.count <= 255 ? ev.count : 1, dropped: Number.isInteger(ev.dropped) && ev.dropped >= 0 ? ev.dropped : 0, redacted,
    };
  }
  /** A device sent an event of one of its streams. Only a log line of a live device reaches the subscriptions of that device whose caller still holds the right and whose lease runs; each keeps at most LOGTAIL_BUFFER lines. */
  deviceLog(deviceId, ev, stream = 'logs') {
    const dev = this.devices[deviceId];
    if (!dev || !this.live(dev)) return { passed: 0, withheld: 'revoked' };
    this.sweepTails();
    if (stream !== 'logs') return { passed: 0, withheld: 'not_logs' };
    const line = this.logLine(ev);
    if (!line) return { passed: 0, withheld: 'not_a_log_line' };
    let passed = 0;
    for (const t of this.activeTails().filter((x) => x.device === deviceId)) {
      t.events.push({ id: `ev-${++this.counters.tev}`, kind: 'line', at: this.now, line: clone(line) });
      t.trail.push({ at: this.now, lease_until: t.expires_at, renewed_at: t.renewed_at, owner: this.standing(t.actor, deviceId).held.has('fleet_owner'), live: this.live(dev), fleet: dev.fleet === t.fleet });
      const lines = t.events.filter((e) => e.kind === 'line');
      if (lines.length > LOGTAIL_BUFFER) { t.events.splice(t.events.indexOf(lines[0]), 1); t.dropped.push(Number(lines[0].id.slice(3))); }
      passed++;
    }
    return { passed, redacted: line.redacted };
  }
  // ---- the debug tail, the ring and the Wi-Fi scan: the live log's rules, for the firmware's `debug` stream and its two reads
  debugView(t) {
    return { subscription_id: t.id, device_id: t.device, fleet_id: t.fleet, state: t.state, started_at: t.started_at, renewed_at: t.renewed_at, expires_at: t.expires_at, lease_s: DEBUG_LEASE_S, ended_reason: t.ended_reason };
  }
  activeDebug() { return [...this.dtails.values()].filter((t) => t.state === 'active'); }
  /** Whether the Fleet Owner's right to a device may be used now: its credentials are accepted and its id is not contested (nothing is sent to a device that is either). */
  debugUsable(dev) { return dev.contested !== true && this.live(dev); }
  /** The common start of a debug request: a session, a device the caller may know of, the right, a device that may be used, a body that is valid, the capability it lists, and its connection held online by this peer. */
  debugGate(actor, deviceId, operation, invalid = false) {
    const o = this.open(actor, deviceId);
    if (o.err) return o;
    const d = DEBUG_OPERATIONS[operation];
    if (!d.allow.some((p) => o.s.held.has(p))) return { err: this.fail('forbidden') };
    if (!this.debugUsable(o.dev)) return { err: this.fail(this.denyCode(o.dev)) };
    if (invalid) return { err: this.fail('invalid_value') };
    if (!o.dev.capabilities.includes(d.capability)) return { err: this.fail('unsupported', d.reason) };
    if (!this.holds(o.dev) || o.dev.online !== true) return { err: this.fail('not_reachable') };
    return o;
  }
  /** The device's own refusal of a debug request (`debug_refuses` in the world: the reason it gave): 409 with that reason, or null when it accepts. */
  debugRefusal(dev) {
    if (typeof dev.debug_refuses !== 'string') return null;
    return this.fail('device_refused', /^[a-z][a-z0-9_-]{0,47}$/.test(dev.debug_refuses) ? dev.debug_refuses : 'refused');
  }
  /** A subscription ends: nothing is passed to it afterwards, its stream ends with the reason, and the end is audited (by its caller when they ended it, by this peer otherwise). */
  endDebug(t, reason) {
    t.state = 'ended';
    t.ended_reason = reason;
    t.ended_at = this.now;
    t.events.push({ id: `ev-${++this.counters.tev}`, kind: 'ended', reason, at: this.now });
    this.tailAudit(reason !== 'client' ? this.instance : t.actor, reason === 'expired' ? 'debug_expired' : 'debug_ended', t);
  }
  debugStillOwed(t) {
    if (this.session(t.actor) === null) return 'authority';
    const dev = this.devices[t.device];
    if (dev === undefined || !this.live(dev)) return 'revoked';
    if (t.fleet !== dev.fleet) return 'moved';
    if (!DEBUG_OPERATIONS['debug.read'].allow.some((p) => this.standing(t.actor, t.device).held.has(p))) return 'authority';
    return null;
  }
  sweepDebugTails() {
    for (const t of this.activeDebug()) {
      const why = t.expires_at <= this.now ? 'expired' : this.debugStillOwed(t);
      if (why) this.endDebug(t, why);
    }
  }
  /**
   * A ring entry as the Backend passes it, from the device's own record, which is flat as the firmware's debug contract keeps it: the named
   * members (`seq`, `up_ms`, `ts`, `sub`, `ev`, `code`, `dropped`, `cut`; `history` is the stream's) are read as such, and every other member is
   * one of the entry's own fields, passed under `fields` when it is a whole number, a boolean, null or a short text that holds none of the
   * secrets, keys, message texts, packets or positions the Backend holds (else that field is removed). Nothing else the device sent is copied;
   * a nested object (a `fields` object among them) is no field.
   * An entry with no `seq` or `up_ms` of whole numbers, or whose `sub` or `ev` is not a short name, is no entry and is withheld (null).
   */
  debugEntry(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!Number.isInteger(raw.seq) || raw.seq < 0 || !Number.isInteger(raw.up_ms) || raw.up_ms < 0) return null;
    if (typeof raw.sub !== 'string' || !DEBUG_NAME.test(raw.sub) || typeof raw.ev !== 'string' || !DEBUG_NAME.test(raw.ev)) return null;
    const fields = {};
    for (const [k, v] of Object.entries(raw)) {
      if (DEBUG_MEMBERS.includes(k)) continue;
      const plain = Number.isInteger(v) || typeof v === 'boolean' || v === null || (typeof v === 'string' && DEBUG_TEXT.test(v));
      if (DEBUG_FIELD.test(k) && plain && !(v !== null && typeof v !== 'boolean' && this.leaksIn(String(v)))) fields[k] = v;
    }
    return { seq: raw.seq, up_ms: raw.up_ms, ts: Number.isInteger(raw.ts) && raw.ts >= 0 ? raw.ts : null, sub: raw.sub, ev: raw.ev, code: Number.isInteger(raw.code) ? raw.code : null, fields, dropped: Number.isInteger(raw.dropped) && raw.dropped >= 0 ? raw.dropped : 0, cut: raw.cut === true };
  }
  /** An entry goes to a tail's stream: a `history` one is the ring of this boot the device sends at the start, any other a live one. A tail keeps at most DEBUG_BUFFER entries, dropping the oldest and counting it. */
  debugPush(t, e, history) {
    const dev = this.devices[t.device];
    t.events.push({ id: `ev-${++this.counters.tev}`, kind: 'line', at: this.now, seq: e.seq, up_ms: e.up_ms, ts: e.ts, sub: e.sub, ev: e.ev, code: e.code, fields: clone(e.fields), history, dropped: e.dropped, cut: e.cut });
    t.trail.push({ at: this.now, lease_until: t.expires_at, renewed_at: t.renewed_at, owner: this.standing(t.actor, t.device).held.has('fleet_owner'), live: this.live(dev), fleet: dev.fleet === t.fleet });
    const entries = t.events.filter((x) => x.kind === 'line');
    if (entries.length > DEBUG_BUFFER) { t.events.splice(t.events.indexOf(entries[0]), 1); t.dropped.push(Number(entries[0].id.slice(3))); }
  }
  /** A Fleet Owner subscribes to the debug output of a device: a lease of DEBUG_LEASE_S, renewable, audited; the device first sends the ring of this boot (`history`), then live entries. */
  subscribeDebugTail(actor, deviceId) {
    const g = this.debugGate(actor, deviceId, 'debug.read');
    if (g.err) return g.err;
    this.sweepTails();
    const running = this.activeDebug();
    if (running.filter((t) => t.device === deviceId).length >= DEBUG_MAX_PER_DEVICE || running.filter((t) => t.actor === actor).length >= DEBUG_MAX_PER_CALLER) return this.fail('subscription_limit');
    if (this.auditDown) return this.fail('unavailable');
    const refused = this.debugRefusal(g.dev);
    if (refused) return refused;
    const t = { id: `tail-${++this.counters.tail}`, actor, device: deviceId, fleet: g.dev.fleet, state: 'active', started_at: this.now, renewed_at: this.now, expires_at: this.now + DEBUG_LEASE_S, ended_reason: null, events: [], dropped: [], trail: [], owner_at_start: this.standing(actor, deviceId).held.has('fleet_owner') };
    this.dtails.set(t.id, t);
    for (const raw of g.dev.debug_ring?.this ?? []) { const e = this.debugEntry(raw); if (e) this.debugPush(t, e, true); }
    const audit_id = this.writeAudit(actor, 'debug_started', { device_id: deviceId, fleet_id: t.fleet, subscription_id: t.id });
    return this.ok(201, { ...this.debugView(t), audit_id });
  }
  /** The creator's own debug tail, checked again as it is now: anyone else is told not_found (a live log subscription is not one). */
  ownDebug(actor, id) {
    if (!this.session(actor)) return { err: this.fail('unauthenticated') };
    this.sweepTails();
    const t = this.dtails.get(id);
    if (t?.actor !== actor) return { err: this.fail('not_found') };
    return { t };
  }
  /** A tail that ended because its caller lost the right answers what the device rule tells them now. */
  debugLost(t) {
    if (t.ended_reason !== 'authority' || t.state !== 'ended') return null;
    const o = this.open(t.actor, t.device);
    if (o.err) return o.err;
    return DEBUG_OPERATIONS['debug.read'].allow.some((p) => o.s.held.has(p)) ? null : this.fail('forbidden');
  }
  renewDebugTail(actor, id) {
    const g = this.ownDebug(actor, id);
    if (g.err) return g.err;
    const { t } = g;
    const lost = this.debugLost(t);
    if (lost) return lost;
    if (t.state === 'ended') return this.fail('subscription_ended');
    if (this.auditDown) return this.fail('unavailable');
    Object.assign(t, { renewed_at: this.now, expires_at: this.now + DEBUG_LEASE_S });
    const audit_id = this.writeAudit(actor, 'debug_renewed', { device_id: t.device, fleet_id: t.fleet, subscription_id: t.id });
    return this.ok(200, { ...this.debugView(t), audit_id });
  }
  endDebugTail(actor, id) {
    const g = this.ownDebug(actor, id);
    if (g.err) return g.err;
    if (g.t.state === 'active') this.endDebug(g.t, 'client');
    return this.ok(200, this.debugView(g.t));
  }
  /** The stream: the events after `after` (the Last-Event-ID), entries and the end, with one gap event first when the buffer dropped entries after it. */
  readDebugTail(actor, id, { after } = {}) {
    const g = this.ownDebug(actor, id);
    if (g.err) return g.err;
    const { t } = g;
    const lost = this.debugLost(t);
    if (lost) return lost;
    const from = typeof after === 'string' && /^ev-[0-9]+$/.test(after) ? Number(after.slice(3)) : 0;
    const events = t.events.filter((e) => from < Number(e.id.slice(3))).map((e) => clone(e));
    const missed = t.dropped.filter((n) => from < n);
    if (missed.length > 0) events.unshift({ kind: 'gap', id: `ev-${Math.max(...missed)}`, at: this.now, dropped: missed.length });
    return this.ok(200, { ...this.debugView(t), events });
  }
  /** A debug entry of a device, from the ring it sends live: it reaches the tails of that device whose caller still holds the right and whose lease runs. */
  deviceDebug(deviceId, raw) {
    const dev = this.devices[deviceId];
    if (dev === undefined || !this.live(dev)) return { passed: 0, withheld: 'revoked' };
    this.sweepTails();
    const entry = this.debugEntry(raw);
    if (!entry) return { passed: 0, withheld: 'not_a_debug_entry' };
    const to = this.activeDebug().filter((t) => t.device === deviceId);
    for (const t of to) this.debugPush(t, entry, false);
    return { passed: to.length };
  }
  /** One page of the ring of a boot, as the device gives it, with `next` (the `from` of the page after, null on the last). The read is audited, and refused with the audit down. */
  readDebugRing(actor, deviceId, body) {
    const g = this.debugGate(actor, deviceId, 'debug.read', body === null || typeof body !== 'object' || !DEBUG_BOOTS.includes(body.boot) || !Number.isInteger(body.from) || body.from < 0);
    if (g.err) return g.err;
    if (this.auditDown) return this.fail('unavailable');
    const refused = this.debugRefusal(g.dev);
    if (refused) return refused;
    const ring = (g.dev.debug_ring?.[body.boot] ?? []).map((raw) => this.debugEntry(raw)).filter((e) => e !== null);
    const next = body.from + DEBUG_RING_PAGE < ring.length ? body.from + DEBUG_RING_PAGE : null;
    this.writeAudit(actor, 'debug_ring_read', { device_id: deviceId, fleet_id: g.dev.fleet });
    return this.ok(200, { device_id: deviceId, boot: body.boot, from: body.from, entries: ring.slice(body.from, body.from + DEBUG_RING_PAGE), next });
  }
  /** A network as the Backend passes it from the device's scan: the firmware's six members, each of its own type; one that is not of them is no network. */
  wifiNetwork(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ok = typeof raw.ssid === 'string' && raw.ssid.length <= 32 && !/[\u0000-\u001f\u007f-\u009f]/.test(raw.ssid)
      && typeof raw.bssid === 'string' && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(raw.bssid)
      && Number.isInteger(raw.channel) && raw.channel >= 1 && raw.channel <= 233 && Number.isInteger(raw.rssi) && raw.rssi >= -127 && raw.rssi <= 0
      && WIFI_AUTH.includes(raw.auth) && (raw.profile === null || (Number.isInteger(raw.profile) && raw.profile >= 0));
    return ok ? { ssid: raw.ssid, bssid: raw.bssid, channel: raw.channel, rssi: raw.rssi, auth: raw.auth, profile: raw.profile } : null;
  }
  /** One page of the device's Wi-Fi scan, strongest first and at most WIFI_SCAN_MAX networks in all, with `next`. A fresh scan is the device's newer one (`wifi_scan_fresh`) when it has one. The read is audited, and refused with the audit down. */
  readWifiScan(actor, deviceId, body) {
    const g = this.debugGate(actor, deviceId, 'wifi.scan', body === null || typeof body !== 'object' || typeof body.fresh !== 'boolean' || !Number.isInteger(body.from) || body.from < 0);
    if (g.err) return g.err;
    if (this.auditDown) return this.fail('unavailable');
    const refused = this.debugRefusal(g.dev);
    if (refused) return refused;
    const seen = (body.fresh ? g.dev.wifi_scan_fresh ?? g.dev.wifi_scan : g.dev.wifi_scan) ?? [];
    const nets = seen.map((raw) => this.wifiNetwork(raw)).filter((n) => n !== null).sort((a, b) => b.rssi - a.rssi || (a.bssid < b.bssid ? -1 : 1)).slice(0, WIFI_SCAN_MAX);
    const next = body.from + WIFI_SCAN_PAGE < nets.length ? body.from + WIFI_SCAN_PAGE : null;
    this.writeAudit(actor, 'wifi_scan_read', { device_id: deviceId, fleet_id: g.dev.fleet });
    return this.ok(200, { device_id: deviceId, fresh: body.fresh, from: body.from, networks: nets.slice(body.from, body.from + WIFI_SCAN_PAGE), next });
  }
  /** What must hold of every answer of the Console and the live log: none of the secrets, keys, message texts, packets or positions the Backend holds. */
  answerProblems(name, body) {
    const text = withoutOfferAddresses(body);
    const bad = this.privateLiterals().filter((s) => text.includes(s)).map(() => `${name} carries a key, a secret, a location, a packet or a message text`);
    if (this.deviceTextOf(body).some((t) => this.leaksIn(t))) bad.push(`${name} carries a short secret in device text`);
    return bad;
  }

  // ---- jobs: a caller reads and cancels only the jobs it made
  /** A job is its creator's; the one exception is the enrolment job, which the account the enrolment names reads too, because it is the one that binds it. Only the creator cancels it. */
  mayReadJob(actor, job) { return job.caller === actor || (job.enrolment_id !== undefined && this.enrolments.get(job.enrolment_id).enrolee === actor); }
  getJob(actor, jobId) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || !this.mayReadJob(actor, job)) return this.fail('not_found');
    return this.ok(200, this.jobView(job));
  }
  listJobs(actor, { device_id: deviceId } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    return this.ok(200, { jobs: this.jobs.filter((j) => this.mayReadJob(actor, j) && (deviceId === undefined || j.device_id === deviceId)).map((j) => this.jobView(j)) });
  }
  cancelJob(actor, jobId) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    this.sweepJobs();
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || job.caller !== actor) return this.fail('not_found');
    // nothing is sent to a device whose credentials are revoked, a cancel included; its jobs end without one
    if (job.device_id && this.devices[job.device_id] && !this.live(this.devices[job.device_id])) return this.fail('device_revoked');
    if (job.cancel_requested_at !== null) return this.fail('not_cancellable');
    if (this.auditDown) return this.fail('unavailable');
    if (job.state === 'accepted') {
      this.move(job, 'cancelled', 'caller_before_dispatch');
      if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'cancelled';
      if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');
      this.writeAudit(actor, 'job_cancelled', { job_id: job.id, device_id: job.device_id ?? undefined, fleet_id: job.fleet_id });
      return this.ok(200, this.jobView(job));
    }
    if (job.operation !== 'firmware.update' || !CANCELLABLE_PHASES.includes(job.update.phase)) return this.fail('not_cancellable');
    job.cancel_requested_at = this.now;
    this.writeAudit(actor, 'job_cancelled', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });
    return this.ok(202, this.jobView(job));
  }

  // ---- audit: ids only
  readAudit(actor, { device_id: deviceId, fleet_id: fleetId, after } = {}) {
    if (!this.session(actor)) return this.fail('unauthenticated');
    if ((deviceId === undefined) === (fleetId === undefined)) return this.fail('bad_request');
    let fleet;
    if (deviceId !== undefined) {
      const o = this.open(actor, deviceId);
      if (o.err) return o.err;
      if (!this.allowed('audit.read', o.s.held)) return this.fail('forbidden');
      fleet = o.dev.fleet;
    } else {
      const o = this.openFleet(actor, fleetId);
      if (o.err) return o.err;
      if (!this.owns(actor, fleetId)) return this.fail('forbidden');
      fleet = fleetId;
    }
    const from = after === undefined ? 0 : Number(after.replace('aud-', ''));
    // a move is in the audit of the fleet it left as well as of the one it joined; what came before it stays with the fleet it left
    const entries = this.audit.filter((e) => (e.fleet_id === fleet || (deviceId === undefined && e.from_fleet_id === fleet)) && (deviceId === undefined || e.device_id === deviceId) && Number(e.id.replace('aud-', '')) > from);
    return this.ok(200, { entries: entries.map((e) => ({ ...e })) });
  }

  /** What must hold after every step of every case, whatever the step was. `planted` are literals a device reported; none may be in the audit, an event, a preview or an error. */
  invariants(planted) {
    const bad = [];
    const visible = JSON.stringify(this.audit) + withoutOfferAddresses([this.events, [...this.previews.values()]]);
    for (const s of planted) if (visible.includes(s)) bad.push('a device-reported literal is in the audit, an event or a preview');
    for (const s of this.privateLiterals()) if (visible.includes(s)) bad.push('a key, a secret, a location or a message text of a device is in the audit, an event or a preview');
    const jobsText = JSON.stringify(this.jobs);
    for (const s of this.privateLiterals()) if (jobsText.includes(s)) bad.push('a key, a secret, a location or a message text of a device is in a job');
    for (const e of this.audit) if ((e.config_keys !== undefined) !== (e.action === 'config_requested')) bad.push(`audit entry ${e.id} names keys without being a configuration request, or is one that names none`);
    for (const e of this.audit) if (!AUDIT_ACTIONS.includes(e.action)) bad.push(`audit action ${e.action} is not in the contract`);
    for (const en of this.enrolments.values()) if (en.bound_answer && Buffer.byteLength(en.bound_answer.provisioning.deployment_text, 'utf8') > PROVISION_MAX_BYTES) bad.push(`the provisioning of ${en.id} is larger than the firmware takes`);
    for (const en of this.enrolments.values()) if (en.bound_answer) for (const m of provisioningProblems(en.bound_answer.provisioning, en.hello.capabilities)) bad.push(`the provisioning of ${en.id}: ${m}`);
    const nonces = [...this.enrolments.values()].map((en) => en.nonce);
    if (new Set(nonces).size !== nonces.length) bad.push('two enrolments share a binding nonce');
    const keys = Object.values(this.devices).map((d) => d.node_key).filter(Boolean);
    if (new Set(keys).size !== keys.length) bad.push('two devices share a node key');
    for (const en of this.enrolments.values()) if (en.state === 'completed' && this.devices[en.device_id]?.node_key !== en.node_key) bad.push(`the device of ${en.id} is not the node key that signed its bind`);
    for (const u of Object.keys(this.users)) if (this.assignedCount(u) > MAX_DEVICES_PER_USER) bad.push(`${u} has more than ${MAX_DEVICES_PER_USER} devices`);
    for (const e of this.audit) if ((e.revocation_id !== undefined) !== (e.actor_id === SYSTEM && e.action === 'device_unassigned') || (e.actor_id === SYSTEM && !['device_unassigned', 'job_requested', 'offer_withdrawn', 'device_id_contested'].includes(e.action))) bad.push(`audit entry ${e.id} is the system's without being its unassignment, the request of its job or the withdrawal of an offer, or names a revocation without being its unassignment`);
    for (const e of this.audit) if (e.actor_id === SYSTEM && e.action === 'offer_withdrawn' && (e.preview_id !== undefined || e.replaced_by_offer_id !== undefined || e.job_id !== undefined)) bad.push(`audit entry ${e.id} is the system's withdrawal of an offer and names a preview, a newer offer or a job`);
    for (const j of this.jobs) {
      if (j.caller === SYSTEM && (!['device.assign', 'device.unassign'].includes(j.operation) || j.assignment_stamp === undefined || j.enrolment_id !== undefined)) bad.push(`job ${j.id} is the system's and is not the identity job of an assignment put`);
      for (let i = 1; i < j.history.length; i++) if (!(TRANSITIONS[j.history[i - 1]] ?? []).includes(j.history[i])) bad.push(`job ${j.id} moved from ${j.history[i - 1]} to ${j.history[i]}`);
      if (j.expires_at - j.created_at > JOB_TTL_S) bad.push(`job ${j.id} outlives the job lifetime`);
      if (TERMINAL.includes(j.state) && !(OUTCOME_REASONS[j.state] ?? []).includes(j.outcome?.reason)) bad.push(`job ${j.id} ended ${j.state} for the reason ${j.outcome?.reason}`);
      if (j.peer_id !== this.instance) bad.push(`job ${j.id} is on a peer that did not accept it`);
      if (j.deliveries > 1) bad.push(`job ${j.id} was delivered ${j.deliveries} times`);
      for (const ch of j.config?.changes ?? []) {
        if (ch.outcome === 'applied' && j.state !== 'succeeded') bad.push(`job ${j.id} shows ${ch.key} applied while it is ${j.state}`);
        if ((ch.outcome === 'pending') !== !TERMINAL.includes(j.state)) bad.push(`job ${j.id} shows ${ch.key} ${ch.outcome} while it is ${j.state}`);
      }
      if (j.reboot && (j.reboot.phase === 'confirmed') !== (j.state === 'succeeded')) bad.push(`job ${j.id} shows a reboot ${j.reboot.phase} while it is ${j.state}`);
      if (j.reboot && TERMINAL.includes(j.state) && j.state !== 'succeeded' && j.reboot.phase !== 'not_confirmed') bad.push(`job ${j.id} ended ${j.state} and its reboot is ${j.reboot.phase}`);
    }
    for (const [id, d] of Object.entries(this.devices)) {
      const open = this.jobs.filter((j) => j.device_id === id && j.operation === 'firmware.update' && ['accepted', 'dispatched', 'running'].includes(j.state));
      if (open.length > 1) bad.push(`device ${id} has ${open.length} updates open`);
      const waited = d.update && this.jobs.find((j) => j.id === d.update.job_id)?.state === 'unknown';
      if ((d.update === null || d.update === undefined) !== (open.length === 0 && !waited)) bad.push(`device ${id} disagrees with its jobs about an open update`);
      for (const j of this.jobs.filter((x) => x.device_id === id && x.operation === 'firmware.update' && x.state === 'succeeded')) if (d.firmware !== j.update.to_version && !this.jobs.some((y) => y.device_id === id && y.operation === 'firmware.update' && y.state === 'succeeded' && y.created_at > j.created_at)) bad.push(`device ${id} did not confirm the version of its succeeded update`);
    }
    bad.push(...this.lifecycleProblems());
    bad.push(...this.consoleProblems(), ...this.tailProblems(), ...this.debugProblems(), ...this.offerProblems());
    return bad;
  }
  /**
   * What must hold of every console line: its job's outcome is pending exactly while it has not ended, `ran` or `unknown_command`
   * only in a job that succeeded; its output has no secret and is bounded; the line itself is kept only for a job that has not been
   * sent, and the audit names its length on the request and nowhere else.
   */
  consoleProblems() {
    const bad = [];
    for (const j of this.jobs) {
      if ((j.operation === 'console.run') !== Boolean(j.console)) bad.push(`job ${j.id} is a console line without its console view, or the other way round`);
      if (!j.console) continue;
      if ((j.console.outcome === 'pending') !== !TERMINAL.includes(j.state)) bad.push(`job ${j.id} shows a console line ${j.console.outcome} while it is ${j.state}`);
      if (['ran', 'unknown_command'].includes(j.console.outcome) !== (j.state === 'succeeded')) bad.push(`job ${j.id} shows a console line ${j.console.outcome} while it is ${j.state}`);
      if ((j.console.lines ?? []).length > CONSOLE_OUTPUT_LINES_MAX || (j.console.lines ?? []).some((l) => /[\u0000-\u001f\u007f-\u009f]/.test(l))) bad.push(`job ${j.id} shows more console output than the bound, or a control character`);
      if (j.expires_at - j.created_at > CONSOLE_TTL_S) bad.push(`console job ${j.id} may wait longer than ${CONSOLE_TTL_S} seconds`);
    }
    for (const id of this.consoleLines.keys()) {
      const j = this.jobs.find((x) => x.id === id);
      if (!(j && j.state === 'accepted')) bad.push(`the line of ${id} is kept after it was sent, or for nothing`);
    }
    for (const j of this.jobs) if ((j.console?.lines ?? []).some((l) => this.leaksIn(l))) bad.push(`job ${j.id} shows a secret the Backend holds in its console output`);
    for (const e of this.audit) if ((e.line_bytes !== undefined) !== (e.action === 'console_requested')) bad.push(`audit entry ${e.id} names a line's length without being a console request, or is one that names none`);
    return bad;
  }
  /**
   * What must hold of every live log subscription: a lease never longer than LOGTAIL_LEASE_S from its making or its last renewal;
   * every line passed while the lease ran, to a caller who held `fleet_owner` toward a live device of the subscription's fleet; nothing
   * after its end; within the bounds per device and per caller and the buffer; made by a Fleet Owner; with none of the secrets,
   * keys, message texts, packets or positions the Backend holds; and the audit names a subscription on its own entries and no other.
   */
  tailProblems() {
    const bad = [];
    const tails = [...this.tails.values()];
    for (const t of tails) {
      if (t.expires_at - t.renewed_at > LOGTAIL_LEASE_S || t.renewed_at < t.started_at) bad.push(`subscription ${t.id} has a lease longer than ${LOGTAIL_LEASE_S} seconds`);
      if (!t.owner_at_start) bad.push(`subscription ${t.id} was made by a caller who is not a Fleet Owner of the device`);
      for (const x of t.trail) if (!(x.at < x.lease_until && x.lease_until - x.renewed_at <= LOGTAIL_LEASE_S && x.owner && x.live && x.fleet)) bad.push(`subscription ${t.id} was passed a line outside its lease, to a caller without the right, or of a device not live in its fleet`);
      const endAt = t.events.findIndex((e) => e.kind === 'ended');
      if ((endAt >= 0) !== (t.state === 'ended') || (endAt >= 0 && endAt !== t.events.length - 1)) bad.push(`subscription ${t.id} is ${t.state} and its stream disagrees, or goes on after its end`);
      if (t.events.filter((e) => e.kind === 'line').length > LOGTAIL_BUFFER) bad.push(`subscription ${t.id} keeps more lines than its buffer`);
    }
    const active = tails.filter((t) => t.state === 'active');
    for (const t of active) {
      if (active.filter((x) => x.device === t.device).length > LOGTAIL_MAX_PER_DEVICE) bad.push(`device ${t.device} has more live tails than the bound`);
      if (active.filter((x) => x.actor === t.actor).length > LOGTAIL_MAX_PER_CALLER) bad.push(`${t.actor} has more live tails than the bound`);
    }
    const text = JSON.stringify(tails.map((t) => t.events));
    for (const s of this.privateLiterals()) if (text.includes(s)) bad.push('a key, a secret, a location, a packet or a message text of a device is in a live log');
    for (const t of tails) for (const e of t.events) if (typeof e.line?.what === 'string' && this.leaksIn(e.line.what)) bad.push(`subscription ${t.id} was passed a secret the Backend holds`);
    for (const e of this.audit) if ((e.subscription_id !== undefined) !== (e.action.startsWith('logtail_') || DEBUG_TAIL_ACTIONS.includes(e.action))) bad.push(`audit entry ${e.id} names a subscription without being one's, or is one's that names none`);
    return bad;
  }
  /**
   * What must hold of every debug tail, as of a live log's: a lease never longer than DEBUG_LEASE_S; every entry passed while the lease
   * ran, to a caller who held `fleet_owner` toward a live device of the tail's fleet; nothing after its end; within the bounds per
   * device and per caller and the buffer; made by a Fleet Owner; and with none of the secrets, keys, message texts, packets or positions the Backend holds.
   */
  debugProblems() {
    const bad = [];
    const tails = [...this.dtails.values()];
    for (const t of tails) {
      if (t.expires_at - t.renewed_at > DEBUG_LEASE_S || t.renewed_at < t.started_at) bad.push(`debug tail ${t.id} has a lease longer than ${DEBUG_LEASE_S} seconds`);
      if (!t.owner_at_start) bad.push(`debug tail ${t.id} was made by a caller who is not a Fleet Owner of the device`);
      for (const x of t.trail) if (!(x.at < x.lease_until && x.lease_until - x.renewed_at <= DEBUG_LEASE_S && x.owner && x.live && x.fleet)) bad.push(`debug tail ${t.id} was passed an entry outside its lease, to a caller without the right, or of a device not live in its fleet`);
      const endAt = t.events.findIndex((e) => e.kind === 'ended');
      if ((endAt >= 0) !== (t.state === 'ended') || (endAt >= 0 && endAt !== t.events.length - 1)) bad.push(`debug tail ${t.id} is ${t.state} and its stream disagrees, or goes on after its end`);
      if (t.events.filter((e) => e.kind === 'line').length > DEBUG_BUFFER) bad.push(`debug tail ${t.id} keeps more entries than its buffer`);
    }
    const running = tails.filter((t) => t.state === 'active');
    for (const t of running) {
      if (running.filter((x) => x.device === t.device).length > DEBUG_MAX_PER_DEVICE) bad.push(`device ${t.device} has more debug tails than the bound`);
      if (running.filter((x) => x.actor === t.actor).length > DEBUG_MAX_PER_CALLER) bad.push(`${t.actor} has more debug tails than the bound`);
    }
    const text = JSON.stringify(tails.map((t) => t.events));
    for (const s of this.privateLiterals()) if (text.includes(s)) bad.push('a key, a secret, a location, a packet or a message text of a device is in a debug tail');
    for (const t of tails) for (const e of t.events) for (const v of Object.values(e.fields ?? {})) if (v !== null && typeof v !== 'boolean' && this.leaksIn(String(v))) bad.push(`debug tail ${t.id} was passed a secret the Backend holds`);
    return bad;
  }
  /**
   * What must hold of the lifecycle of every device: a device that is not removed is in exactly one fleet of the Deployment, and
   * a removed one is in none and assigned to nobody; a device whose credentials are revoked is never acted on as live: no job
   * is made for it afterwards, a job it had only ends at its abandon deadline, and nothing it holds changes; and only a move
   * names the fleet it left.
   */
  lifecycleProblems() {
    const bad = [];
    for (const [id, d] of Object.entries(this.devices)) {
      if (d.removed === true && (d.fleet !== null || d.assigned)) bad.push(`device ${id} was removed and is still in a fleet or assigned`);
      if (d.removed !== true && !Object.hasOwn(this.fleets, d.fleet)) bad.push(`device ${id} is in no fleet of the Deployment`);
      if (!LIFECYCLE_STATES.includes(this.lifecycleOf(d))) bad.push(`device ${id} is ${d.lifecycle}, which is not a lifecycle state`);
      if (!this.live(d) && (d.assigned || Object.keys(this.users).some((u) => this.standing(u, id).held.has('assigned_user')))) bad.push(`device ${id} is ${this.lifecycleOf(d)} and has an assignee`);
      if ((!this.live(d)) !== Boolean(d.seal)) bad.push(`device ${id} is ${this.lifecycleOf(d)} and its credentials were${d.seal ? '' : ' not'} revoked`);
      if (!d.seal) continue;
      if (this.sealOf(d) !== d.seal.state) bad.push(`device ${id} changed after its credentials were revoked`);
      this.jobs.forEach((j, k) => {
        if (j.device_id !== id) return;
        if (k >= d.seal.jobs) bad.push(`job ${j.id} was made for ${id} after its credentials were revoked`);
        else if (j.history.slice(j.sealed_at).some((s) => s !== 'unknown') || (j.history.length > j.sealed_at && j.outcome?.reason !== 'abandon_deadline')) bad.push(`job ${j.id} of ${id} moved after its credentials were revoked, other than at its abandon deadline`);
      });
    }
    for (const e of this.audit) if ((e.from_fleet_id !== undefined) !== (e.action === 'device_moved')) bad.push(`audit entry ${e.id} names a fleet left without being a move, or is a move that names none`);
    return bad;
  }
}
