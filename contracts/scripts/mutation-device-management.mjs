#!/usr/bin/env node
/**
 * Mutation check for the Device Management API contract checks: the reference model
 * (device-management-reference.mjs) and the validator (validate-device-management.mjs). A reference that no case catches
 * when broken proves nothing, so each authorization rule, each rule of the preview and apply, each line of the catalogue
 * that grants or withholds a permission and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-device-management.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test device-management-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
 * test; a crash, a syntax error or a timeout is "inconclusive", never a kill. Several copies run at once
 * (MUTATION_WORKERS, default 4). Any survivor, inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'device-management-reference.mjs';
const V = 'validate-device-management.mjs';
const M = (id, description, file, from, to) => ({ id, description, file, edits: [[from, to]] });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */const MUTANTS = [
  // the allowlist: each row that grants or withholds a permission
  M('a1', 'the assigned user starts an update', R, "'firmware.update': { allow: ['fleet_owner'], kind: 'change' }", "'firmware.update': { allow: ['fleet_owner', 'assigned_user'], kind: 'change' }"),
  M('a2', 'the assigned user reads diagnostics', R, "'diagnostics.read': { allow: ['fleet_owner'],", "'diagnostics.read': { allow: ['fleet_owner', 'assigned_user'],"),
  M('a3', 'the assigned user reads the log', R, "'logs.read': { allow: ['fleet_owner'],", "'logs.read': { allow: ['fleet_owner', 'assigned_user'],"),
  M('a4', 'the assigned user may not ask for health', R, "'health.read': { allow: ['assigned_user', 'fleet_owner'],", "'health.read': { allow: ['fleet_owner'],"),
  M('a5', 'an Instance Admin reads a device', R, "'device.read': { allow: ['assigned_user', 'fleet_owner'], kind: 'direct' }", "'device.read': { allow: ['assigned_user', 'fleet_owner', 'instance_admin'], kind: 'direct' }"),
  M('a6', 'the assigned user assigns the device', R, "'device.assign': { allow: ['fleet_owner'],", "'device.assign': { allow: ['fleet_owner', 'assigned_user'],"),
  M('a7', 'the assigned user unassigns the device', R, "'device.unassign': { allow: ['fleet_owner'],", "'device.unassign': { allow: ['fleet_owner', 'assigned_user'],"),
  M('a8', 'the assigned user lists releases', R, "'releases.list': { allow: ['fleet_owner'],", "'releases.list': { allow: ['fleet_owner', 'assigned_user'],"),
  M('a9', 'the assigned user reads the audit', R, "'audit.read': { allow: ['fleet_owner'],", "'audit.read': { allow: ['fleet_owner', 'assigned_user'],"),
  M('a10', 'an Instance Admin reads the audit', R, "'audit.read': { allow: ['fleet_owner'],", "'audit.read': { allow: ['fleet_owner', 'instance_admin'],"),
  M('a11', 'an Instance Admin opens an enrolment', R, "'enrolment.create': { allow: ['fleet_owner'],", "'enrolment.create': { allow: ['fleet_owner', 'instance_admin'],"),
  M('a12', 'the assigned user may not read the device', R, "'device.read': { allow: ['assigned_user', 'fleet_owner'], kind: 'direct' }", "'device.read': { allow: ['fleet_owner'], kind: 'direct' }"),
  M('a13', 'an Instance Admin starts an update', R, "'firmware.update': { allow: ['fleet_owner'], kind: 'change' }", "'firmware.update': { allow: ['fleet_owner', 'instance_admin'], kind: 'change' }"),
  // standing
  M('s1', 'a member of the fleet has no relation to its device', R, "const related = held.size > 0 || this.isMember(actor, dev.fleet);", "const related = held.size > 0;"),
  M('s2', 'an Instance Admin holds no principal toward a device', R, "if (this.isAdmin(actor)) held.add('instance_admin');\n    const related", "if (false) held.add('instance_admin');\n    const related"),
  M('s3', 'an owner of a fleet does not own its devices', R, "if (this.owns(actor, dev.fleet)) held.add('fleet_owner');", "if (false) held.add('fleet_owner');"),
  M('s4', 'the assigned user holds no principal', R, "if (dev.assigned === actor) held.add('assigned_user');", "if (false) held.add('assigned_user');"),
  M('s5', 'a stranger is told forbidden', R, "if (!s.exists || !s.related) return { err: this.fail('not_found') };", "if (!s.exists) return { err: this.fail('not_found') };\n    if (!s.related) return { err: this.fail('forbidden') };"),
  M('s6', 'a device that does not exist is told apart', R, "if (!s.exists || !s.related) return { err: this.fail('not_found') };", "if (!s.exists) return { err: this.fail('invalid_value') };\n    if (!s.related) return { err: this.fail('not_found') };"),
  M('s7', 'a member has no relation to a fleet', R, "!(this.owns(actor, fleetId) || this.isMember(actor, fleetId) || this.isAdmin(actor))", "!(this.owns(actor, fleetId) || this.isAdmin(actor))"),
  M('s8', 'an Instance Admin has no relation to a fleet', R, "!(this.owns(actor, fleetId) || this.isMember(actor, fleetId) || this.isAdmin(actor))", "!(this.owns(actor, fleetId) || this.isMember(actor, fleetId))"),
  M('s9', 'a disabled account has a session', R, "session(actor) { return this.enabled(actor) ? actor : null; }", "session(actor) { return this.users[actor] ? actor : null; }"),
  M('s10', 'a disabled account is enabled', R, "enabled(u) { return u !== SYSTEM && this.users[u] !== undefined && this.users[u].disabled !== true; }", "enabled(u) { return u !== SYSTEM && this.users[u] !== undefined; }"),
  // capabilities
  M('c1', 'a read is available whatever the device advertises', R, "dev.capabilities.includes(READ_OPS[operation])", "true"),
  M('c2', 'an update is available whatever the device advertises', R, "dev.capabilities.some((c) => c === 'update.ota' || c === 'update.serial_dfu')", "true"),
  M('c3', 'an assignment applies to a Repeater', R, "return dev.role === 'companion' ? { availability: 'available' } :", "return true ? { availability: 'available' } :"),
  M('c4', 'an Instance Admin is listed every device', R, "if (s.held.has('assigned_user') || s.held.has('fleet_owner')) devices.push", "if (s.held.has('assigned_user') || s.held.has('fleet_owner') || s.held.has('instance_admin')) devices.push"),
  M('c5', 'the enrolment steps are listed as operations of a device', R, "OPERATIONS[op].kind !== 'enrol' && this.allowed(op, held)", "this.allowed(op, held)"),
  M('c6', 'every operation is listed whoever asks', R, "OPERATIONS[op].kind !== 'enrol' && this.allowed(op, held)", "OPERATIONS[op].kind !== 'enrol'"),
  M('c7', 'the downgrade feature is available', R, "name === 'downgrade' && !this.features.downgrade", "false"),
  M('c8', 'the principals listed are all of them', R, "principals: PRINCIPALS.filter((p) => held.has(p))", "principals: PRINCIPALS"),
  // enrolment: open
  M('e1', 'a member opens an enrolment', R, "if (!this.owns(actor, fleetId)) return this.fail('forbidden');\n    const role = body?.role;", "const role = body?.role;"),
  M('e2', 'a Repeater is assigned to someone', R, "if (role === 'repeater' && body.assign_to !== undefined) return this.fail('invalid_value');", ""),
  M('e3', 'an enrolment may live longer than its lifetime', R, "|| body.ttl_s < 1 || body.ttl_s > ENROLMENT_TTL_S)", "|| body.ttl_s < 1)"),
  M('e4', 'an enrolment may live for no seconds', R, "|| body.ttl_s < 1 ||", "||"),
  M('e5', 'an enrolment lives as long as a read by default', R, "const ttl = body.ttl_s ?? ENROLMENT_TTL_S;", "const ttl = body.ttl_s ?? READ_TTL_S;"),
  M('e6', 'an enrolment is opened for an account outside the fleet', R, "if (!this.enabled(enrolee) || !(this.owns(enrolee, fleetId) || this.isMember(enrolee, fleetId))) return this.fail('user_not_in_fleet');", ""),
  M('e7', 'the limit is not checked when an enrolment is opened', R, "return this.fail('user_not_in_fleet');\n      if (this.assignedCount(enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');", "return this.fail('user_not_in_fleet');"),
  M('e8', 'six devices are allowed at the opening', R, "this.assignedCount(enrolee) >= MAX_DEVICES_PER_USER", "this.assignedCount(enrolee) > MAX_DEVICES_PER_USER"),
  M('e10', 'the default assignee is the first owner', R, "body.assign_to ?? actor;", "body.assign_to ?? this.fleets[fleetId].owners[0];"),
  M('e11', 'an enrolment is opened with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    const id = this.next('enr');", "const id = this.next('enr');"),
  M('e12', 'any role is enrolled', R, "if (!['companion', 'repeater'].includes(role) || (body.assign_to", "if ((body.assign_to"),
  M('e13', 'an assignee need not be a string', R, "|| (body.assign_to !== undefined && typeof body.assign_to !== 'string')", ""),
  // enrolment: bind and confirm
  M('b1', 'anyone binds an enrolment', R, "if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'open')", "if (!en) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'open')"),
  M('b2', 'the creator binds an enrolment for another', R, "if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'open')", "if (!en || (en.enrolee !== actor && en.created_by !== actor) || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'open')"),
  M('b3', 'a bind needs no right to the fleet now', R, "if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'open')", "if (!en || en.enrolee !== actor) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'open')"),
  M('b4', 'anyone confirms an enrolment', R, "if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'bound')", "if (!en) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'bound')"),
  M('b5', 'a confirmation needs no right to the fleet now', R, "if (!en || en.enrolee !== actor || !(this.owns(actor, en.fleet) || this.isMember(actor, en.fleet))) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'bound')", "if (!en || en.enrolee !== actor) return this.fail('not_found');\n    this.sweepJobs();\n    if (en.state !== 'bound')"),
  M('b6', 'an enrolment is bound twice', R, "if (en.state !== 'open') return this.fail('enrolment_state');", ""),
  M('b7', 'an enrolment is confirmed before it is bound', R, "if (en.state !== 'bound') return this.fail('enrolment_state');", ""),
  M('b8', 'the fleet that was shown is not checked', R, "if (body.fleet_id !== en.fleet) return this.fail('wrong_fleet');", ""),
  M('b9', 'a device with a record is enrolled', R, "if (d.deployment_state === 'provisioned' || Object.values", "if (Object.values"),
  M('b10', 'a device known to the Backend is enrolled again', R, "|| Object.values(this.devices).some((x) => x.fingerprint === d.identity_fingerprint)", ""),
  M('b11', 'a corrupt record is enrolled', R, "if (d.deployment_state === 'corrupt') return this.fail('invalid_value');", ""),
  M('b12', 'a device of another role is enrolled', R, "if (d.role !== en.role) return this.fail('role_mismatch');", ""),
  M('b13', 'the limit is not checked at the bind', R, "if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    if (this.auditDown)", "if (this.auditDown)"),
  M('b14', 'a bind does not dispatch the job', R, "this.move(job, 'dispatched');\n    const audit_id = this.writeAudit(actor, 'enrolment_bound'", "const audit_id = this.writeAudit(actor, 'enrolment_bound'"),
  M('b15', 'any transport is accepted', R, "!['ble', 'usb'].includes(body?.connection?.transport)", "false"),
  M('b16', 'any fingerprint is accepted', R, "!FP.test(d.identity_fingerprint ?? '')", "false"),
  M('b17', 'the fleet need not be named', R, "typeof body?.fleet_id !== 'string' || ", ""),
  M('b18', 'a bind is made with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    const job = this.jobs.find((j) => j.id === en.job_id);\n    en.state = 'bound';", "const job = this.jobs.find((j) => j.id === en.job_id);\n    en.state = 'bound';"),
  M('b19', 'a bind is not audited', R, "const audit_id = this.writeAudit(actor, 'enrolment_bound', { fleet_id: en.fleet, enrolment_id: en.id, job_id: job.id });", "const audit_id = 'aud-0';"),
  M('q1', 'the identity in the confirmation is not compared', R, "if (body.identity_fingerprint !== en.fingerprint || body.proof !==", "if (body.proof !=="),
  M('q2', 'the proof is not compared', R, "|| body.proof !== proofFor(en.id, en.fingerprint, this.id)) return this.fail('proof_invalid');", ") return this.fail('proof_invalid');"),
  M('q3', 'a proof is not for this Deployment', R, "sha(`${enrolmentId}|${fingerprint}|${deploymentId}`)", "sha(`${enrolmentId}|${fingerprint}`)"),
  M('q4', 'a proof is not for this enrolment', R, "sha(`${enrolmentId}|${fingerprint}|${deploymentId}`)", "sha(`${fingerprint}|${deploymentId}`)"),
  M('q5', 'a device that has no record is enrolled', R, "if (body.deployment_state !== 'provisioned') {", "if (false) {"),
  M('q6', 'a Companion is assigned to nobody', R, "assigned: en.role === 'companion' ? en.enrolee : null,", "assigned: null,"),
  M('q7', 'a Repeater is assigned to the enrolee', R, "assigned: en.role === 'companion' ? en.enrolee : null,", "assigned: en.enrolee,"),
  M('q8', 'an enrolment federates no assignment', R, "this.emitAssignment(en.device_id, this.devices[en.device_id].assigned);", ""),
  M('q9', 'the device version is not the one it reported', R, "firmware: h.firmware_version,", "firmware: '0.0.0',"),
  M('q10', 'the device capabilities are lost', R, "capabilities: h.capabilities, online: true, connection_peer: this.instance,", "capabilities: [], online: true, connection_peer: this.instance,"),
  M('q11', 'the device is held by no peer', R, "online: true, connection_peer: this.instance, hold: null,", "online: true, connection_peer: 'peer-z', hold: null,"),
  M('q12', 'a confirmation is not audited', R, "const audit_id = this.writeAudit(actor, 'enrolment_completed',", "const audit_id = 'aud-0'; void (actor, 'enrolment_completed',"),
  M('q13', 'the fingerprint of a confirmation need not be named', R, "|| typeof body.identity_fingerprint !== 'string') return this.fail('invalid_value');", ") return this.fail('invalid_value');"),
  M('q14', 'a confirmation is made with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    if (body.deployment_state !== 'provisioned') {", "if (body.deployment_state !== 'provisioned') {"),
  M('q15', 'a failed enrolment is not audited', R, "const audit_id = this.writeAudit(actor, 'enrolment_failed',", "const audit_id = 'aud-0'; void (actor, 'enrolment_failed',"),
  M('q16', 'a failed enrolment ends the job succeeded', R, "this.move(job, 'failed', 'device_final');\n      job.outcome.device_status = body.deployment_state;", "this.move(job, 'succeeded', 'device_final');\n      job.outcome.device_status = body.deployment_state;"),
  // preview
  M('p1', 'a preview is made by a caller who may not', R, "if (!['device.assign', 'device.unassign', 'firmware.update'].includes(op)) return this.fail('invalid_value');\n    if (!this.allowed(op, o.s.held)) return this.fail('forbidden');", "if (!['device.assign', 'device.unassign', 'firmware.update'].includes(op)) return this.fail('invalid_value');"),
  M('p2', 'an operation outside the three is previewed', R, "if (!['device.assign', 'device.unassign', 'firmware.update'].includes(op)) return this.fail('invalid_value');", ""),
  M('p3', 'an unsupported device is previewed', R, "const av = this.availability(op, dev);\n    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);", ""),
  M('p4', 'a device that needs a recovery is updated', R, "if (dev.needs_recovery === true) return this.fail('needs_recovery');", ""),
  M('p5', 'two updates are open on one device', R, "if (dev.needs_recovery === true) return this.fail('needs_recovery');\n      if (dev.update) return this.fail('device_busy');", "if (dev.needs_recovery === true) return this.fail('needs_recovery');"),
  M('p6', 'an older release is installed', R, "if (r.cmp < 0) return this.fail('not_enabled', REASONS.downgrade);", ""),
  M('p7', 'the release already installed is installed again', R, "if (r.cmp === 0) return this.fail('invalid_value');", ""),
  M('p8', 'a device is assigned to an account outside the fleet', R, "if (!this.enabled(u) || !(this.owns(u, dev.fleet) || this.isMember(u, dev.fleet))) return this.fail('user_not_in_fleet');", ""),
  M('p9', 'a device with an assignee is assigned again', R, "if (dev.assigned) return this.fail('device_assigned');", ""),
  M('p10', 'the limit is not checked at the assignment', R, "if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n      if (dev.update)", "if (dev.update)"),
  M('p11', 'a sixth device is assigned at the preview', R, "this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n      if (dev.update)", "this.assignedCount(u) > MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n      if (dev.update)"),
  M('p12', 'a device is assigned while it is updated', R, "if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n      if (dev.update) return this.fail('device_busy');", "if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');"),
  M('p13', 'a device without an assignee is unassigned', R, "if (!dev.assigned) return this.fail('not_assigned');", ""),
  M('p14', 'a device is unassigned while it is updated', R, "if (!dev.assigned) return this.fail('not_assigned');\n      if (dev.update) return this.fail('device_busy');", "if (!dev.assigned) return this.fail('not_assigned');"),
  M('p15', 'a preview lives a second', R, "expires_at: this.now + PREVIEW_TTL_S,", "expires_at: this.now + 1,"),
  M('p16', 'a preview records no revision', R, "rev: this.revOf(deviceId), expires_at", "rev: 0, expires_at"),
  M('p17', 'the unassignment names nobody', R, "authorization_revoked_for: [dev.assigned]", "authorization_revoked_for: []"),
  M('p18', 'an assignee must be a string id', R, "if (typeof u !== 'string' || !ID.test(u)) return this.fail('invalid_value');", ""),
  // release resolution
  M('ru1', 'a release that is not published is the target', R, "if (!rel || rel.state !== 'published') return { err: this.fail('release_not_published') };", "if (!rel) return { err: this.fail('release_not_published') };"),
  M('ru2', 'a release for other hardware is the target', R, "if (!rel.hardware.includes(dev.hardware) || !rel.roles.includes(dev.role))", "if (!rel.roles.includes(dev.role))"),
  M('ru3', 'a release for another role is the target', R, "if (!rel.hardware.includes(dev.hardware) || !rel.roles.includes(dev.role))", "if (!rel.hardware.includes(dev.hardware))"),
  M('ru4', 'the device advertises every method', R, "const supports = (m) => caps.includes(m === 'ota' ? 'update.ota' : 'update.serial_dfu');", "const supports = () => true;"),
  M('ru5', 'a method the device lacks is refused as incompatible', R, "if (wanted && !supports(wanted)) return { err: this.fail('unsupported', REASONS.no_capability) };", "if (wanted && !supports(wanted)) return { err: this.fail('release_incompatible') };"),
  M('ru6', 'the release need not carry the method', R, "const withRelease = candidates.filter((m) => rel.methods.includes(m));", "const withRelease = candidates;"),
  M('ru7', 'serial DFU needs no hold', R, "m === 'ota' || dev.hold?.serial_dfu === true", "true"),
  M('ru8', 'serial DFU is preferred', R, "(wanted ? [wanted] : UPDATE_METHODS)", "(wanted ? [wanted] : [...UPDATE_METHODS].reverse())"),
  M('ru9', 'the routes are swapped', R, "route: method === 'ota' ? 'broker' : 'hold'", "route: method === 'ota' ? 'hold' : 'broker'"),
  M('ru10', 'any method is named', R, "if (wanted !== undefined && !UPDATE_METHODS.includes(wanted)) return { err: this.fail('invalid_value') };", ""),
  M('ru11', 'a release need not be named', R, "if (typeof body.release_id !== 'string') return { err: this.fail('invalid_value') };", ""),
  M('ru12', 'versions are compared the other way', R, "const cmp = cmpVersion(rel.version, dev.firmware);", "const cmp = cmpVersion(dev.firmware, rel.version);"),
  M('ru13', 'no method is routable', R, "if (routable.length === 0) return { err: this.fail('not_reachable') };", ""),
  M('ru14', 'a release without a usable method is accepted', R, "if (withRelease.length === 0) return { err: this.fail('release_incompatible') };", ""),
  // apply
  M('ap1', 'an empty key is a key', R, "if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');\n    const p = this.previews.get(previewId);", "if (typeof idem !== 'string') return this.fail('bad_request');\n    const p = this.previews.get(previewId);"),
  M('ap2', 'a preview is anyone\'s', R, "if (!p || p.actor !== actor) return this.fail('preview_not_found');", "if (!p) return this.fail('preview_not_found');"),
  M('ap3', 'the right is not checked again at the apply', R, "if (!this.allowed(p.operation, o.s.held)) return this.fail('forbidden');", ""),
  M('ap4', 'the capability is not checked again at the apply', R, "const av = this.availability(p.operation, o.dev);\n    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);", ""),
  M('ap5', 'a key of another preview is the first answer', R, "return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');", "return this.ok(200, seen.body);"),
  M('ap6', 'a used preview is applied again', R, "if (p.consumed) return this.fail('preview_consumed');", ""),
  M('ap7', 'a preview is valid at its expiry', R, "if (this.now >= p.expires_at) return this.fail('preview_expired');", "if (this.now > p.expires_at) return this.fail('preview_expired');"),
  M('ap8', 'an expired preview is applied', R, "if (this.now >= p.expires_at) return this.fail('preview_expired');", ""),
  M('ap9', 'a stale preview is applied', R, "if (this.revOf(p.device) !== p.rev) return this.fail('stale_preview');", ""),
  M('ap10', 'the release is not checked again at the apply', R, "if (now?.err) return now.err;", ""),
  M('ap11', 'no confirmation is needed', R, "if (token === undefined) return this.fail('confirmation_required');", ""),
  M('ap12', 'any confirmation is good', R, "if (token !== p.confirm_token) return this.fail('confirmation_invalid');", ""),
  M('ap13', 'an apply is made with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    const dev = o.dev;", "const dev = o.dev;"),
  M('ap14', 'a preview is not marked used', R, "p.consumed = true;", ""),
  M('ap15', 'an apply does not change the revision', R, "this.bump(p.device);\n    p.consumed = true;", "p.consumed = true;"),
  M('ap16', 'an answer is not kept for its key', R, "this.idem.set(`${actor}|${idem}`, { preview: previewId, body });", ""),
  M('ap17', 'an assignment does not assign', R, "dev.assigned = p.args.user_id;\n      dev.identity_sync = 'pending';", "dev.identity_sync = 'pending';"),
  M('ap18', 'an unassignment does not unassign', R, "dev.assigned = null;\n      dev.identity_sync = 'pending';\n      this.emitAssignment(p.device, null);", "dev.identity_sync = 'pending';\n      this.emitAssignment(p.device, null);"),
  M('ap19', 'an assignment federates nothing', R, "this.emitAssignment(p.device, dev.assigned);", ""),
  M('ap20', 'an unassignment federates nothing', R, "this.emitAssignment(p.device, null);", ""),
  M('ap21', 'an open update is not recorded on the device', R, "dev.update = { job_id: job.id, release_id: p.args.release_id, phase: 'queued' };", ""),
  M('ap22', 'an update lives as long as a read', R, "{ release_id: p.args.release_id, method: p.args.method }, JOB_TTL_S);", "{ release_id: p.args.release_id, method: p.args.method }, READ_TTL_S);"),
  M('ap23', 'an assignment job lives as long as a read', R, "makeJob('device.assign', actor, dev, p.device, { user_id: p.args.user_id }, JOB_TTL_S)", "makeJob('device.assign', actor, dev, p.device, { user_id: p.args.user_id }, READ_TTL_S)"),
  M('ap24', 'an unassignment job lives as long as a read', R, "makeJob('device.unassign', actor, dev, p.device, { user_id: was }, JOB_TTL_S)", "makeJob('device.unassign', actor, dev, p.device, { user_id: was }, READ_TTL_S)"),
  M('ap25', 'an assignment says it is done at once', R, "dev.assigned = p.args.user_id;\n      dev.identity_sync = 'pending';", "dev.assigned = p.args.user_id;\n      dev.identity_sync = 'done';"),
  M('ap26', 'the audit of an assignment names no preview', R, "const ids = { device_id: p.device, fleet_id: dev.fleet, job_id: job.id, preview_id: p.id };", "const ids = { device_id: p.device, fleet_id: dev.fleet, job_id: job.id };"),
  M('ap27', 'the audit of an update names no release', R, "if (p.args.release_id) ids.release_id = p.args.release_id;", ""),
  M('ap28', 'the audit of an assignment names no account', R, "if (p.operation !== 'firmware.update') ids.target_user_id =", "if (false) ids.target_user_id ="),
  M('q17', 'the limit is not checked at the confirmation', R, "return this.fail('proof_invalid');\n      // the limit is checked once more: another device may have been assigned to the account since the bind\n      if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');", "return this.fail('proof_invalid');"),
  M('q18', 'a sixth device is enrolled at the confirmation', R, "// the limit is checked once more: another device may have been assigned to the account since the bind\n      if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER)", "// the limit is checked once more: another device may have been assigned to the account since the bind\n      if (en.role === 'companion' && this.assignedCount(en.enrolee) > MAX_DEVICES_PER_USER)"),
  M('q19', 'a Repeater counts against the limit at the confirmation', R, "if (en.role === 'companion' && this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (this.auditDown) return this.fail('unavailable');\n    if (body.deployment_state", "if (this.assignedCount(en.enrolee) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (this.auditDown) return this.fail('unavailable');\n    if (body.deployment_state"),
  M('ap29', 'the limit is not checked again at the apply', R, "      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (token === undefined)", "    }\n    if (token === undefined)"),
  M('ap30', 'a sixth device is assigned at the apply', R, "      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (token === undefined)", "      if (this.assignedCount(u) > MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (token === undefined)"),
  M('ap31', 'the account is not checked to be in the fleet again at the apply', R, "if (!this.enabled(u) || !(this.owns(u, o.dev.fleet) || this.isMember(u, o.dev.fleet))) return this.fail('user_not_in_fleet');\n      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (token", "      if (this.assignedCount(u) >= MAX_DEVICES_PER_USER) return this.fail('assignment_limit');\n    }\n    if (token"),
  M('ap32', 'an assignment is not rechecked at the apply', R, "if (p.operation === 'device.assign') {\n      // the account and its count", "if (false) {\n      // the account and its count"),
  M('cl1', 'an enrolment of a demoted owner is good', R, "if (this.owns(en.created_by, en.fleet) && this.enabled(en.created_by)) return null;", "return null;"),
  M('cl2', 'an enrolment of a disabled owner is good', R, "if (this.owns(en.created_by, en.fleet) && this.enabled(en.created_by)) return null;", "if (this.owns(en.created_by, en.fleet)) return null;"),
  M('cl3', 'the creator is not checked at the bind', R, "const lost = this.creatorLost(en);\n    if (lost) return lost;\n    const d = body?.device;", "const d = body?.device;"),
  M('cl4', 'the creator is not checked at the confirmation', R, "const lost = this.creatorLost(en);\n    if (lost) return lost;\n    if (!body ||", "if (!body ||"),
  M('cl5', 'a void enrolment is refused with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    const job = this.jobs.find((j) => j.id === en.job_id);\n    this.move(job, 'refused', 'authority');", "const job = this.jobs.find((j) => j.id === en.job_id);\n    this.move(job, 'refused', 'authority');"),
  M('cl6', 'a void enrolment stays bound', R, "en.state = 'failed';\n    this.writeAudit(this.instance, 'job_refused', { job_id: job.id, fleet_id: en.fleet, enrolment_id: en.id });", "this.writeAudit(this.instance, 'job_refused', { job_id: job.id, fleet_id: en.fleet, enrolment_id: en.id });"),
  M('cl7', 'a void enrolment is not audited', R, "this.writeAudit(this.instance, 'job_refused', { job_id: job.id, fleet_id: en.fleet, enrolment_id: en.id });\n    return this.fail('forbidden');", "return this.fail('forbidden');"),
  M('cl8', 'a void enrolment is told not found', R, "return this.fail('forbidden');\n  }\n  /** The Reader names", "return this.fail('not_found');\n  }\n  /** The Reader names"),
  M('cl9', 'a void enrolment is refused for no reason of authority', R, "this.move(job, 'refused', 'authority');\n    en.state = 'failed';", "this.move(job, 'refused', 'nothing_ran');\n    en.state = 'failed';"),
  M('ab1', 'an abandoned job is counted from its dispatch', R, "(job.last_event_at ?? job.dispatched_at) +", "job.dispatched_at +"),
  M('ab2', 'an enrolment is abandoned after the update window', R, "(job.enrolment_id ? ENROLMENT_TTL_S : ABANDON_S)", "ABANDON_S"),
  M('ab3', 'an update is abandoned after the enrolment window', R, "(job.enrolment_id ? ENROLMENT_TTL_S : ABANDON_S)", "ENROLMENT_TTL_S"),
  M('ab4', 'an open does not count as a report', R, "job.last_event_at = this.now;\n        if (job.state === 'dispatched') this.move(job, 'running');\n        return", "if (job.state === 'dispatched') this.move(job, 'running');\n        return"),
  M('ab5', 'a phase does not count as a report', R, "job.last_event_at = this.now;\n        job.update.phase = ev.phase;", "job.update.phase = ev.phase;"),
  M('ab6', 'an abandoned update does not change the revision', R, "this.devices[job.device_id].update.phase = 'unknown'; this.bump(job.device_id); }", "this.devices[job.device_id].update.phase = 'unknown'; }"),
  M('ab7', 'an abandoned update does not say so on the device', R, "job.update.phase = 'unknown'; this.devices[job.device_id].update.phase = 'unknown';", "job.update.phase = 'unknown';"),
  M('ab8', 'an abandoned update does not say so on the job', R, "{ job.update.phase = 'unknown'; this.devices[job.device_id].update.phase = 'unknown';", "{ this.devices[job.device_id].update.phase = 'unknown';"),
  M('ab9', 'a hello does not free a device waiting on an unknown update', R, "if (dev.update && this.jobs.find((j) => j.id === dev.update.job_id)?.state === 'unknown') dev.update = null;", ""),
  M('ab10', 'a hello frees a device that is being updated', R, "if (dev.update && this.jobs.find((j) => j.id === dev.update.job_id)?.state === 'unknown') dev.update = null;", "if (dev.update) dev.update = null;"),
  M('ab11', 'a report on an update that is not unknown is a late report', R, "if (job.state === 'unknown' && job.operation === 'firmware.update' && dev.update?.job_id === job.id && ev.kind === 'needs_recovery') {", "if (job.operation === 'firmware.update' && dev.update?.job_id === job.id && ev.kind === 'needs_recovery') {"),
  M('ab12', 'any late event on an unknown update frees the device', R, "dev.update?.job_id === job.id && ev.kind === 'needs_recovery') {", "dev.update?.job_id === job.id) {"),
  M('ab13', 'a late report does not mark the device', R, "      dev.update = null;\n      dev.needs_recovery = true;", "      dev.update = null;"),
  M('ab14', 'a late report does not free the device', R, "      dev.update = null;\n      dev.needs_recovery = true;", "      dev.needs_recovery = true;"),
  M('ab15', 'a late report is not audited', R, "      this.bump(job.device_id);\n      this.writeAudit(this.instance, 'recovery_flagged', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });\n      return { applied: true, state: job.state };", "      this.bump(job.device_id);\n      return { applied: true, state: job.state };"),
  M('ab16', 'a late report does not say a recovery is required', R, "      job.update.recovery = { required: true, method: 'uf2_copy' };\n      dev.update = null;", "      dev.update = null;"),
  M('ab17', 'an unknown update is not noticed as waited for', R, "const waited = d.update && this.jobs.find((j) => j.id === d.update.job_id)?.state === 'unknown';", "const waited = false;"),
  M('rd1', 'the enrolee cannot read the enrolment job', R, "(job.enrolment_id !== undefined && this.enrolments.get(job.enrolment_id).enrolee === actor)", "false"),
  M('rd2', 'anyone reads an enrolment job', R, "(job.enrolment_id !== undefined && this.enrolments.get(job.enrolment_id).enrolee === actor)", "(job.enrolment_id !== undefined)"),
  M('rd3', 'the creator cannot read their own job', R, "mayReadJob(actor, job) { return job.caller === actor ||", "mayReadJob(actor, job) { return false ||"),
  M('rt1', 'the route is not checked again at the apply', R, "const now = p.operation === 'firmware.update' ? this.resolveUpdate(o.dev, { release_id: p.args.release_id, method: p.args.method }) : null;", "const now = p.operation === 'firmware.update' ? { rel: this.releases[p.args.release_id] } : null;"),
  M('rt2', 'the method is not carried to the apply', R, "{ release_id: p.args.release_id, method: p.args.method }) : null;", "{ release_id: p.args.release_id }) : null;"),
  // reads
  M('r1', 'a read is started by a caller who may not', R, "if (!READ_OPS[op]) return this.fail('invalid_value');\n    if (!this.allowed(op, o.s.held)) return this.fail('forbidden');", "if (!READ_OPS[op]) return this.fail('invalid_value');"),
  M('r2', 'an unsupported read is started', R, "const av = this.availability(op, o.dev);\n    if (av.availability === 'unsupported') return this.fail('unsupported', av.reason);\n    if (body.lines", "if (body.lines"),
  M('r3', 'any operation is a read', R, "if (!READ_OPS[op]) return this.fail('invalid_value');", ""),
  M('r4', 'lines are asked of a read that has none', R, "(op !== 'logs.read' || !Number.isInteger(body.lines)", "(!Number.isInteger(body.lines)"),
  M('r5', 'a number of lines may be a fraction or a string', R, "|| !Number.isInteger(body.lines) || body.lines < 1", "|| body.lines < 1"),
  M('r6', 'a log of no lines is read', R, "|| body.lines < 1 || body.lines > LOG_LINES_MAX)", "|| body.lines > LOG_LINES_MAX)"),
  M('r7', 'a log of more than 200 lines is read', R, "|| body.lines < 1 || body.lines > LOG_LINES_MAX)", "|| body.lines < 1)"),
  M('r8', 'the longest log is 199 lines', R, "body.lines > LOG_LINES_MAX", "body.lines >= LOG_LINES_MAX"),
  M('r9', 'a log is 10 lines by default', R, "{ lines: body.lines ?? LOG_LINES_DEFAULT }", "{ lines: body.lines ?? 10 }"),
  M('r10', 'one key is any read', R, "const fingerprint = canon({ deviceId, op, args });", "const fingerprint = canon({ deviceId });"),
  M('r11', 'a read is a job of the same key but another device', R, "const fingerprint = canon({ deviceId, op, args });", "const fingerprint = canon({ op, args });"),
  M('r12', 'four reads are open at once', R, ".length >= MAX_OPEN_READS) return this.fail('device_busy');", ".length > MAX_OPEN_READS) return this.fail('device_busy');"),
  M('r13', 'only a read not yet sent is open', R, "['accepted', 'dispatched', 'running'].includes(j.state)).length >= MAX_OPEN_READS", "['accepted'].includes(j.state)).length >= MAX_OPEN_READS"),
  M('r14', 'the bound is for all devices', R, "this.jobs.filter((j) => j.device_id === deviceId && READ_OPS[j.operation]", "this.jobs.filter((j) => READ_OPS[j.operation]"),
  M('r15', 'an update counts as a read', R, "j.device_id === deviceId && READ_OPS[j.operation]", "j.device_id === deviceId && (READ_OPS[j.operation] || j.operation === 'firmware.update')"),
  M('r16', 'a read lives as long as an update', R, "const job = this.makeJob(op, actor, o.dev, deviceId, args, READ_TTL_S);", "const job = this.makeJob(op, actor, o.dev, deviceId, args, JOB_TTL_S);"),
  M('r17', 'a read is made with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    const job = this.makeJob(op,", "const job = this.makeJob(op,"),
  M('r18', 'a read is not audited', R, "const audit_id = this.writeAudit(actor, 'job_requested', { device_id: deviceId, fleet_id: o.dev.fleet, job_id: job.id });", "const audit_id = 'aud-0';"),
  M('r19', 'an answer is not kept for its key', R, "this.idem.set(`${actor}|${idem}`, { fingerprint, body: out });", ""),
  M('r20', 'a read counts jobs that expired', R, "this.sweepJobs();\n    if (this.jobs.filter((j) => j.device_id === deviceId", "if (this.jobs.filter((j) => j.device_id === deviceId"),
  M('r21', 'a read with no key is made', R, "if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');\n    const o = this.open(actor, deviceId);", "const o = this.open(actor, deviceId);"),
  // jobs
  M('j1', 'a job expires a second late', R, "if (job.state === 'accepted' && this.now >= job.expires_at) {", "if (job.state === 'accepted' && this.now > job.expires_at) {"),
  M('j2', 'a sent job expires', R, "if (job.state === 'accepted' && this.now >= job.expires_at) {", "if ((job.state === 'accepted' || job.state === 'dispatched') && this.now >= job.expires_at) {"),
  M('j3', 'a job is abandoned a second late', R, "this.now >= (job.last_event_at ?? job.dispatched_at) + (job.enrolment_id ? ENROLMENT_TTL_S : ABANDON_S)", "this.now > (job.last_event_at ?? job.dispatched_at) + (job.enrolment_id ? ENROLMENT_TTL_S : ABANDON_S)"),
  M('j4', 'an abandoned job is failed', R, "this.move(job, 'unknown', 'abandon_deadline');", "this.move(job, 'failed', 'device_final');"),
  M('j5', 'an expired job leaves no audit entry', R, "this.writeAudit(this.instance, 'job_expired', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });", ""),
  M('j6', 'an expired enrolment stays open', R, "if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'expired';", ""),
  M('j7', 'an expired update leaves the device busy', R, "if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');\n        this.writeAudit(this.instance, 'job_expired'", "this.writeAudit(this.instance, 'job_expired'"),
  M('j8', 'an abandoned update does not keep the device busy', R, "if (job.operation === 'firmware.update') { job.update.phase = 'unknown'; this.devices[job.device_id].update.phase = 'unknown'; this.bump(job.device_id); }", "if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');"),
  M('j9', 'an abandoned enrolment can be confirmed', R, "if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'failed';", ""),
  M('j10', 'closing an update does not free the device', R, "if (dev?.update?.job_id === job.id) { dev.update = null; this.bump(job.device_id); }", "if (dev?.update?.job_id === job.id) { this.bump(job.device_id); }"),
  M('j11', 'closing an update does not change the revision', R, "if (dev?.update?.job_id === job.id) { dev.update = null; this.bump(job.device_id); }", "if (dev?.update?.job_id === job.id) { dev.update = null; }"),
  M('j12', 'an expired job is delivered', R, "this.sweepJobs();\n    if (job.state === 'expired') return { delivered: false, reason: 'expired' };", "if (job.state === 'expired') return { delivered: false, reason: 'expired' };"),
  M('j13', 'an expired job is delivered once swept', R, "if (job.state === 'expired') return { delivered: false, reason: 'expired' };", ""),
  M('j14', 'an enrolment is delivered', R, "if (job.operation === 'device.enrol') return { delivered: false, reason: 'not_deliverable' };", ""),
  M('j15', 'a job that was sent is called ended', R, "reason: TERMINAL.includes(job.state) ? 'terminal' : 'already_sent'", "reason: TERMINAL.includes(job.state) ? 'already_sent' : 'terminal'"),
  M('j16', 'the authority is not checked before delivery', R, "if (!this.session(job.caller) || !dev || dev.fleet !== job.fleet_id || !this.allowed(job.operation, held)) {", "if (false) {"),
  M('j17', 'a disabled caller\'s job is delivered', R, "if (!this.session(job.caller) || !dev ||", "if (!dev ||"),
  M('j18', 'a job of a device moved to another fleet is delivered', R, "|| dev.fleet !== job.fleet_id ||", "||"),
  M('j19', 'a caller who lost the role has the job delivered', R, "|| !this.allowed(job.operation, held)) {", ") {"),
  M('j20', 'an assignment step is stopped by the loss of the right', R, "if (!identityJob) {", "if (true) {"),
  M('j21', 'a job refused on authority is not audited', R, "this.writeAudit(this.instance, 'job_refused', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });", ""),
  M('j22', 'a job refused on authority leaves the update open', R, "if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');\n        this.writeAudit(this.instance, 'job_refused'", "this.writeAudit(this.instance, 'job_refused'"),
  M('j23', 'an offline device is delivered to', R, "if (dev.connection_peer !== this.instance || dev.online !== true) return", "if (dev.connection_peer !== this.instance) return"),
  M('j24', 'a device held by another peer is delivered to', R, "if (dev.connection_peer !== this.instance || dev.online !== true) return", "if (dev.online !== true) return"),
  M('j25', 'a serial update is delivered with no route', R, "&& dev.hold?.serial_dfu !== true) return { delivered: false, reason: 'no_route' };", "&& false) return { delivered: false, reason: 'no_route' };"),
  M('j26', 'a delivery is not counted', R, "job.deliveries++;", ""),
  M('j27', 'a dispatch is not timed', R, "job.dispatched_at = this.now;\n    this.move(job, 'dispatched');\n    return { delivered: true };", "this.move(job, 'dispatched');\n    return { delivered: true };"),
  M('j28', 'a result for an ended job is applied', R, "if (TERMINAL.includes(job.state)) return ignore('terminal');", ""),
  M('j29', 'a result for a job nobody delivered is applied', R, "if (job.state === 'accepted') return ignore('not_dispatched');", ""),
  M('j30', 'a result of the wrong kind is kept', R, "if (ev.data?.kind !== job.operation.split('.')[0]) return ignore('wrong_result'); job.result", "if (false) return ignore('wrong_result'); job.result"),
  M('j31', 'a result is not kept', R, "job.result = clone(ev.data); }", "}"),
  M('j32', 'a result is applied to any job', R, "if (!READ_OPS[job.operation] && job.operation !== 'device.assign' && job.operation !== 'device.unassign') return ignore('wrong_result');", ""),
  M('j33', 'an assignment step done does not say so', R, "dev.identity_sync = 'done'; this.bump(job.device_id); }", "this.bump(job.device_id); }"),
  M('j34', 'an assignment step failed does not say so', R, "dev.identity_sync = 'failed'; this.bump(job.device_id); }", "this.bump(job.device_id); }"),
  M('j35', 'a failed update leaves the device busy', R, "case 'failed':\n        settle('failed', 'device_final');\n        if (job.operation === 'firmware.update') { this.closeUpdate(job, 'failed');", "case 'failed':\n        settle('failed', 'device_final');\n        if (job.operation === 'firmware.update') { "),
  M('j36', 'a refused update leaves the device busy', R, "settle('refused', 'nothing_ran');\n        if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');", "settle('refused', 'nothing_ran');"),
  M('j37', 'an unknown end leaves the device busy', R, "settle('unknown', 'device_reported_unknown');\n        if (job.operation === 'firmware.update') this.closeUpdate(job, 'failed');", "settle('unknown', 'device_reported_unknown');"),
  M('j38', 'a cancel nobody asked for is applied', R, "if (job.cancel_requested_at === null) return ignore('not_requested');", ""),
  M('j39', 'a confirmed cancel leaves the device busy', R, "settle('cancelled', 'device_confirmed');\n        if (job.operation === 'firmware.update') { this.closeUpdate(job, 'cancelled');", "settle('cancelled', 'device_confirmed');\n        if (job.operation === 'firmware.update') { "),
  M('j40', 'a phase of a read is applied', R, "case 'phase': {\n        if (job.operation !== 'firmware.update') return ignore('wrong_result');", "case 'phase': {"),
  M('j41', 'a phase back is applied', R, "if (to < 0 || (to <= at && !progress)) return ignore('out_of_order');", "if (to < 0) return ignore('out_of_order');"),
  M('j42', 'the same phase again is applied', R, "(to <= at && !progress)", "(to < at && !progress)"),
  M('j43', 'a progress that does not rise is applied', R, "ev.percent > (job.update.percent ?? -1)", "ev.percent >= (job.update.percent ?? -1)"),
  M('j44', 'a percentage over 100 is applied', R, "&& ev.percent <= 100;", ";"),
  M('j45', 'a fraction is a percentage', R, "at === to && Number.isInteger(ev.percent) &&", "at === to && typeof ev.percent === 'number' &&"),
  M('j46', 'progress is reported outside the transfer', R, "const progress = ev.phase === 'transferring' && at === to", "const progress = at === to"),
  M('j47', 'an OTA fetches', R, "if (job.args.method === 'ota' && (ev.phase === 'fetching' || ev.phase === 'ready')) return ignore('out_of_order');", ""),
  M('j48', 'an OTA is ready but not fetching', R, "(ev.phase === 'fetching' || ev.phase === 'ready')", "(ev.phase === 'fetching')"),
  M('j49', 'an OTA fetches but is not ready', R, "(ev.phase === 'fetching' || ev.phase === 'ready')", "(ev.phase === 'ready')"),
  M('j50', 'a phase does not start the job running', R, "if (job.state === 'dispatched') this.move(job, 'running');\n        job.last_event_at = this.now;\n        job.update.phase = ev.phase;", "job.last_event_at = this.now;\n        job.update.phase = ev.phase;"),
  M('j51', 'a percentage is not kept', R, "job.update.percent = Number.isInteger(ev.percent) ? ev.percent : null;", "job.update.percent = null;"),
  M('j52', 'a phase is not shown as progress', R, "job.progress = { phase: ev.phase, percent: job.update.percent };", ""),
  M('j53', 'a hello is believed in any phase', R, "if (!['rebooting', 'installed_pending_hello'].includes(job.update.phase)) return ignore('out_of_order');", ""),
  M('j54', 'a hello before the last phase is not believed', R, "['rebooting', 'installed_pending_hello'].includes(job.update.phase)", "['installed_pending_hello'].includes(job.update.phase)"),
  M('j55', 'a hello after the reboot is not believed', R, "['rebooting', 'installed_pending_hello'].includes(job.update.phase)", "['rebooting'].includes(job.update.phase)"),
  M('j56', 'any hello confirms the update', R, "if (ev.firmware_version === job.update.to_version) {", "if (true) {"),
  M('j57', 'a confirmed update does not change the version', R, "dev.firmware = job.update.to_version;\n          settle('succeeded', 'device_final');", "settle('succeeded', 'device_final');"),
  M('j58', 'a confirmed update leaves the device busy', R, "job.update.phase = 'confirmed';\n          dev.update = null;", "job.update.phase = 'confirmed';"),
  M('j59', 'a hello of the old version is not a revert', R, "job.update.phase = ev.firmware_version === job.update.from_version ? 'reverted' : 'failed';", "job.update.phase = 'failed';"),
  M('j60', 'a hello of another version is not recorded', R, "if (ev.firmware_version !== job.update.from_version) dev.firmware = ev.firmware_version;", ""),
  M('j61', 'a failed update leaves the device busy after its hello', R, "job.update.phase = ev.firmware_version === job.update.from_version ? 'reverted' : 'failed';\n          dev.update = null;", "job.update.phase = ev.firmware_version === job.update.from_version ? 'reverted' : 'failed';"),
  M('j62', 'a hello of an update is not audited', R, "this.writeAudit(this.instance, 'update_finished', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id, release_id: job.args.release_id });\n        } else {", "} else {"),
  M('j63', 'a recovery is flagged for an OTA', R, "if (job.operation !== 'firmware.update' || job.args.method !== 'serial_dfu') return ignore('wrong_result');", "if (job.operation !== 'firmware.update') return ignore('wrong_result');"),
  M('j64', 'an interrupted update ends as the device\'s word', R, "settle('failed', 'agent_reported');", "settle('failed', 'device_final');"),
  M('j65', 'a recovery is not required', R, "job.update.phase = 'needs_recovery';\n        job.update.recovery = { required: true, method: 'uf2_copy' };", "job.update.phase = 'needs_recovery';"),
  M('j66', 'the device is not marked as needing recovery', R, "dev.update = null;\n        dev.needs_recovery = true;", "dev.update = null;"),
  M('j67', 'a recovery flag is not audited', R, "this.bump(job.device_id);\n        this.writeAudit(this.instance, 'recovery_flagged', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });", "this.bump(job.device_id);"),
  M('j68', 'a hello does not free a device that needed recovery', R, "if (dev.needs_recovery) { dev.needs_recovery = false; this.writeAudit(", "if (false) { dev.needs_recovery = false; this.writeAudit("),
  M('j69', 'a hello does not record the version', R, "dev.firmware = version;\n    dev.online = true;", "dev.online = true;"),
  M('j70', 'a hello does not put the device online', R, "dev.online = true;\n    this.bump(deviceId);", "this.bump(deviceId);"),
  M('j71', 'a recovery cleared is not audited', R, "this.writeAudit(this.instance, 'recovery_cleared', { device_id: deviceId, fleet_id: dev.fleet });", ""),
  M('j72', 'an unknown event is applied', R, "default: return ignore('unknown_event');", "default: return { applied: true, state: job.state };"),
  M('j73', 'a job read by another caller', R, "if (!job || !this.mayReadJob(actor, job)) return this.fail('not_found');\n    return this.ok(200, this.jobView(job));", "if (!job) return this.fail('not_found');\n    return this.ok(200, this.jobView(job));"),
  M('j74', 'jobs of others are listed', R, "this.mayReadJob(actor, j) && (deviceId === undefined", "(deviceId === undefined"),
  M('j75', 'the list ignores the device', R, "(deviceId === undefined || j.device_id === deviceId)).map((j) => this.jobView(j))", "true).map((j) => this.jobView(j))"),
  M('j76', 'a job read does not sweep', R, "this.sweepJobs();\n    const job = this.jobs.find((j) => j.id === jobId);\n    if (!job || !this.mayReadJob(actor, job)) return this.fail('not_found');\n    return this.ok(200, this.jobView(job));", "const job = this.jobs.find((j) => j.id === jobId);\n    if (!job || !this.mayReadJob(actor, job)) return this.fail('not_found');\n    return this.ok(200, this.jobView(job));"),
  M('j77', 'a list does not sweep', R, "this.sweepJobs();\n    return this.ok(200, { jobs:", "return this.ok(200, { jobs:"),
  M('j78', 'a cancel does not sweep', R, "this.sweepJobs();\n    const job = this.jobs.find((j) => j.id === jobId);\n    if (!job || job.caller !== actor) return this.fail('not_found');\n    if (job.cancel_requested_at", "const job = this.jobs.find((j) => j.id === jobId);\n    if (!job || job.caller !== actor) return this.fail('not_found');\n    if (job.cancel_requested_at"),
  M('j79', 'another caller cancels the job', R, "if (!job || job.caller !== actor) return this.fail('not_found');\n    if (job.cancel_requested_at", "if (!job) return this.fail('not_found');\n    if (job.cancel_requested_at"),
  M('j81', 'a cancel is asked twice', R, "if (job.cancel_requested_at !== null) return this.fail('not_cancellable');", ""),
  M('j82', 'a cancel is made with the audit down', R, "if (this.auditDown) return this.fail('unavailable');\n    if (job.state === 'accepted') {", "if (job.state === 'accepted') {"),
  M('j83', 'a cancel before dispatch does not cancel', R, "this.move(job, 'cancelled', 'caller_before_dispatch');", "this.move(job, 'expired', 'expiry');"),
  M('j84', 'a cancelled enrolment stays open', R, "if (job.enrolment_id) this.enrolments.get(job.enrolment_id).state = 'cancelled';", ""),
  M('j85', 'a cancelled update leaves the device busy', R, "if (job.operation === 'firmware.update') this.closeUpdate(job, 'cancelled');\n      this.writeAudit(actor, 'job_cancelled'", "this.writeAudit(actor, 'job_cancelled'"),
  M('j86', 'a read is cancelled once sent', R, "if (job.operation !== 'firmware.update' || !CANCELLABLE_PHASES.includes(job.update.phase)) return this.fail('not_cancellable');", "if (job.operation === 'firmware.update' && !CANCELLABLE_PHASES.includes(job.update.phase)) return this.fail('not_cancellable');"),
  M('j87', 'an update is cancelled while it writes', R, "|| !CANCELLABLE_PHASES.includes(job.update.phase)) return this.fail('not_cancellable');", ") return this.fail('not_cancellable');"),
  M('j88', 'a cancel after dispatch is made at once', R, "job.cancel_requested_at = this.now;", "job.cancel_requested_at = this.now; this.move(job, 'cancelled', 'device_confirmed');"),
  M('j89', 'a cancel after dispatch is not recorded', R, "job.cancel_requested_at = this.now;", ""),
  M('j90', 'a cancel after dispatch is not audited', R, "this.writeAudit(actor, 'job_cancelled', { job_id: job.id, device_id: job.device_id, fleet_id: job.fleet_id });\n    return this.ok(202,", "return this.ok(202,"),
  M('j91', 'a job is shown with a result its creator may not read', R, "const mayRead = OPERATIONS[job.operation]?.allow.some((p) => still.has(p)) === true;", "const mayRead = true;"),
  M('j92', 'a withheld result is not said to be withheld', R, "if (!mayRead) v.result_withheld = true;", ""),
  M('j93', 'a job is owned by no peer', R, "peer_id: this.instance, outcome: null,", "peer_id: 'peer-z', outcome: null,"),
  M('j94', 'a job is shown without its progress', R, "if (job.progress) v.progress = clone(job.progress);", ""),
  M('j95', 'a job is shown without its update', R, "if (job.update) v.update = clone(job.update);", ""),
  M('j96', 'an ended job has no outcome', R, "if (TERMINAL.includes(to)) job.outcome = { reason, device_status: null, at: this.now };", ""),
  M('j97', 'a job has no history', R, "job.history.push(to);", ""),
  M('j98', 'a read with no device answer is not abandoned', R, "(job.state === 'dispatched' || job.state === 'running') && this.now", "(job.state === 'dispatched') && this.now"),
  // audit
  M('au1', 'the audit of both a device and a fleet is read', R, "if ((deviceId === undefined) === (fleetId === undefined)) return this.fail('bad_request');", ""),
  M('au2', 'the audit of a device is read by whoever may read the device', R, "if (!this.allowed('audit.read', o.s.held)) return this.fail('forbidden');", ""),
  M('au3', 'the audit of a fleet is read by a member', R, "if (!this.owns(actor, fleetId)) return this.fail('forbidden');\n      fleet = fleetId;", "fleet = fleetId;"),
  M('au4', 'the audit of a fleet holds every fleet', R, "this.audit.filter((e) => e.fleet_id === fleet && (deviceId", "this.audit.filter((e) => (deviceId"),
  M('au5', 'the audit of a device holds the fleet', R, "&& (deviceId === undefined || e.device_id === deviceId) &&", "&&"),
  M('au6', 'the cursor is inclusive', R, "Number(e.id.replace('aud-', '')) > from", "Number(e.id.replace('aud-', '')) >= from"),
  M('au7', 'the cursor is ignored', R, "const from = after === undefined ? 0 : Number(after.replace('aud-', ''));", "const from = 0;"),
  M('au8', 'an entry carries what a device reported', R, "const entry = { id: `aud-${++this.counters.aud}`, at: this.now, actor_id: actor, action, ...Object.fromEntries(", "const entry = { id: `aud-${++this.counters.aud}`, at: this.now, actor_id: actor, action, leak: JSON.stringify(this.jobs.map((j) => j.result)), ...Object.fromEntries("),
  // federation
  M('fe1', 'a put of its own peer is received', R, "|| stampOf(ev.stamp).origin === this.instance) return { received: false };", ") return { received: false };"),
  M('fe2', 'a put received twice is received again', R, "if (this.seenStamps.has(ev.stamp)", "if (false"),
  M('fe3', 'a received stamp does not move the clock', R, "this.lamport = Math.max(this.lamport, stampOf(ev.stamp).lamport);", ""),
  M('fe4', 'the earlier stamp wins', R, "const wins = held === undefined || compareStamps(ev.stamp, held) > 0;", "const wins = held === undefined || compareStamps(ev.stamp, held) < 0;"),
  M('fe5', 'a received assignment does not change the revision', R, "this.applied.set(ev.entity, ev.stamp); this.bump(ev.entity); }", "this.applied.set(ev.entity, ev.stamp); }"),
  M('fe6', 'a received assignment does not assign', R, "dev.assigned = ev.data.user_id; this.applied.set", "this.applied.set"),
  M('fe7', 'a put for an unknown device is made up', R, "if (!dev) return { received: true, applied: false, reason: 'unknown_device' };", ""),
  M('fe8', 'an assignment names no fleet', R, "data: { device_id: deviceId, fleet_id: dev.fleet, user_id: userId } });", "data: { device_id: deviceId, fleet_id: '', user_id: userId } });"),
  M('fe9', 'an assignment names its account wrongly', R, "data: { device_id: deviceId, fleet_id: dev.fleet, user_id: userId } });", "data: { device_id: deviceId, fleet_id: dev.fleet, user_id: dev.assigned ?? 'u-nobody' } });"),
  M('fe10', 'an assignment is not remembered by stamp', R, "this.applied.set(deviceId, stamp);", ""),
  M('fe11', 'a stamp has no instance', R, "const stamp = `${++this.lamport}@${this.instance}:${++this.seq}`;\n    this.events.push({ kind: 'assignment'", "const stamp = `${++this.lamport}@peer-z:${++this.seq}`;\n    this.events.push({ kind: 'assignment'"),
  // helpers
  M('h1', 'versions are compared as text', R, "const x = a.split('.').map(Number); const y = b.split('.').map(Number);", "const x = a.split('.'); const y = b.split('.');"),
  M('h2', 'versions are compared by their first number only', R, "for (let i = 0; i < 3; i++) if", "for (let i = 0; i < 1; i++) if"),
  M('h3', 'the revision of a device is not kept', R, "bump(device) { this.revs.set(device, this.revOf(device) + 1); }", "bump(device) { this.revs.set(device, 1); }"),
  M('h4', 'a merge replaces objects', R, "out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);", "out[k] = clone(v);"),
  M('h5', 'a count of assigned devices counts every device', R, "Object.values(this.devices).filter((d) => d.assigned === user).length", "Object.values(this.devices).length"),
  M('h6', 'an assignment is shown with a device revision of zero', R, "device_rev: this.revOf(deviceId),\n    };", "device_rev: 0,\n    };"),
  M('h7', 'the preview confirmation token is the same for every preview', R, "p.confirm_token = `ct_${sha(`${id}|${actor}|${op}|${canon(args)}`).slice(0, 32)}`;", "p.confirm_token = `ct_${sha('x').slice(0, 32)}`;"),
  M('h8', 'the releases offered include drafts', R, ".filter(([, r]) => r.state === 'published' && r.hardware", ".filter(([, r]) => r.hardware"),
  M('h9', 'the releases offered include other hardware', R, "r.hardware.includes(o.dev.hardware) && r.roles", "r.roles"),
  M('h10', 'the releases offered include other roles', R, "&& r.roles.includes(o.dev.role))\n      .map", ")\n      .map"),
  M('h11', 'the releases offered are asked of whoever may read the device', R, "if (!this.allowed('releases.list', o.s.held)) return this.fail('forbidden');", ""),
  M('h12', 'a device is read by whoever is related to it', R, "if (!this.allowed('device.read', o.s.held)) return this.fail('forbidden');", ""),
  M('h13', 'the device view hides the assignee from the owner', R, "assigned_user_id: dev.assigned ?? null,", "assigned_user_id: null,"),
  M('h14', 'the device view hides the update', R, "update: dev.update ? { job_id: dev.update.job_id, release_id: dev.update.release_id, phase: dev.update.phase } : null,", "update: null,"),
  M('h15', 'the device view hides that it needs a recovery', R, "needs_recovery: dev.needs_recovery === true, identity_sync:", "needs_recovery: false, identity_sync:"),
  M('h16', 'an enrolment job names the wrong fleet', R, "const job = this.makeJob('device.enrol', actor, { fleet: fleetId }, null,", "const job = this.makeJob('device.enrol', actor, { fleet: 'fl-z' }, null,"),
  M('h17', 'a repeater enrolment is a Companion', R, "const en = { id, fleet: fleetId, role,", "const en = { id, fleet: fleetId, role: 'companion',"),
  M('h18', 'an enrolment lives as long as its job does not', R, "state: 'open', expires_at: job.expires_at,", "state: 'open', expires_at: 0,"),
  M('h19', 'the provisioning lives forever', R, "provisioning: { ref: `prov-${en.id}`, expires_at: this.now + ENROLMENT_TTL_S }", "provisioning: { ref: `prov-${en.id}`, expires_at: this.now + JOB_TTL_S }"),
  M('h20', 'a bind keeps no device id', R, "en.device_id = `dev-${++this.counters.dev + 100}`;", "en.device_id = 'dev-101';"),
  // invariants
  M('i1', 'a job that skips a state is not noticed', R, "for (let i = 1; i < j.history.length; i++) if (!(TRANSITIONS[j.history[i - 1]] ?? []).includes(j.history[i])) bad.push(", "for (let i = 1; i < j.history.length; i++) if (false) bad.push("),
  M('i2', 'a job that outlives the lifetime is not noticed', R, "if (j.expires_at - j.created_at > JOB_TTL_S) bad.push(", "if (false) bad.push("),
  M('i3', 'a job ended for the wrong reason is not noticed', R, "if (TERMINAL.includes(j.state) && !(OUTCOME_REASONS[j.state] ?? []).includes(j.outcome?.reason)) bad.push(", "if (false) bad.push("),
  M('i4', 'a job on a peer that did not accept it is not noticed', R, "if (j.peer_id !== this.instance) bad.push(", "if (false) bad.push("),
  M('i5', 'a job delivered twice is not noticed', R, "if (j.deliveries > 1) bad.push(", "if (false) bad.push("),
  M('i6', 'two updates open are not noticed', R, "if (open.length > 1) bad.push(", "if (false) bad.push("),
  M('i7', 'a device that disagrees about its update is not noticed', R, "if ((d.update === null || d.update === undefined) !== (open.length === 0 && !waited)) bad.push(", "if (false) bad.push("),
  M('i8', 'an update that left the device on the old version is not noticed', R, "if (d.firmware !== j.update.to_version && !this.jobs.some(", "if (false && !this.jobs.some("),
  M('i9', 'six devices of one account are not noticed', R, "if (this.assignedCount(u) > MAX_DEVICES_PER_USER) bad.push(", "if (false) bad.push("),
  M('i10', 'an audit action outside the contract is not noticed', R, "if (!AUDIT_ACTIONS.includes(e.action)) bad.push(", "if (false) bad.push("),
  M('i11', 'what a device reported in the audit is not noticed', R, "for (const s of planted) if (visible.includes(s)) bad.push(", "for (const s of planted) if (false) bad.push("),
  M('i12', 'the audit is not among what is searched', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()]]);", "const visible = JSON.stringify([this.events, [...this.previews.values()]]);"),
  M('i13', 'the previews are not among what is searched', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()]]);", "const visible = JSON.stringify([this.audit, this.events]);"),
  M('i14', 'the events are not among what is searched', R, "const visible = JSON.stringify([this.audit, this.events, [...this.previews.values()]]);", "const visible = JSON.stringify([this.audit, [...this.previews.values()]]);"),
  // the validator
  M('x1', 'a document of another version passes', V, "if (doc.info.version !== CONTRACT_VERSION) fail(", "if (false) fail("),
  M('x2', 'a document whose error codes differ passes', V, "if (!same(S.Error.properties.code.enum, Object.keys(ERRORS))) fail(", "if (false) fail("),
  M('x3', 'a document whose audit actions differ passes', V, "if (!same(S.AuditEntry.properties.action.enum, AUDIT_ACTIONS)) fail(", "if (false) fail("),
  M('x4', 'a document whose features differ passes', V, "if (!same(S.Feature.properties.name.enum, FEATURES)) fail(", "if (false) fail("),
  M('x5', 'a document whose feature states differ passes', V, "if (!same(S.Feature.properties.state.enum, FEATURE_STATES)) fail(", "if (false) fail("),
  M('x6', 'a document whose job states differ passes', V, "if (!same(S.JobState.enum, JOB_STATES)) fail(", "if (false) fail("),
  M('x7', 'a document whose job operations differ passes', V, "if (!same(S.JobOperation.enum, JOB_OPERATIONS)) fail(", "if (false) fail("),
  M('x8', 'a document whose principals differ passes', V, "if (!same(S.Principal.enum, PRINCIPALS)) fail(", "if (false) fail("),
  M('x9', 'a document whose operations differ passes', V, "if (!same(S.Operation.enum, Object.keys(OPERATIONS))) fail(", "if (false) fail("),
  M('x10', 'a document whose update methods differ passes', V, "if (!same(S.UpdateMethod.enum, UPDATE_METHODS)) fail(", "if (false) fail("),
  M('x11', 'a document whose update phases differ passes', V, "if (!same(S.UpdateView.properties.phase.enum, [...UPDATE_PHASES, ...UPDATE_FINAL_PHASES])) fail(", "if (false) fail("),
  M('x12', 'a document whose outcome reasons differ passes', V, "if (!sameSet(S.Outcome.properties.reason.enum,", "if (false && !sameSet(S.Outcome.properties.reason.enum,"),
  M('x13', 'a document whose enrolment states differ passes', V, "if (!same(S.EnrolmentView.properties.state.enum, ENROLMENT_STATES)) fail(", "if (false) fail("),
  M('x14', 'a document that lets an enrolment live longer than its lifetime passes', V, "if (S.CreateEnrolmentRequest.properties.ttl_s.maximum !== ENROLMENT_TTL_S) fail(", "if (false) fail("),
  M('x15', 'a document with another log bound passes', V, "if (S.StartReadRequest.properties.lines.maximum !== LOG_LINES_MAX) fail(", "if (false) fail("),
  M('x16', 'a document whose reads differ passes', V, "if (!same(S.StartReadRequest.properties.operation.enum,", "if (false && !same(S.StartReadRequest.properties.operation.enum,"),
  M('x17', 'an operation with no 401 passes', V, "if (!o.op.responses['401'] && name !== 'x') fail(", "if (false) fail("),
  M('x18', 'a profile of another version passes', V, "if (profile.version !== CONTRACT_VERSION) fail(", "if (false) fail("),
  M('x19', 'a profile that differs from the reference passes', V, "for (const [k, v] of pairs) if (!same(profile[k], v)) fail(", "for (const [k, v] of pairs) if (false) fail("),
  M('x20', 'a profile whose parameters differ passes', V, "if (!same(profile.parameters, {", "if (false && !same(profile.parameters, {"),
  M('x21', 'a profile with another number of operations passes', V, "if (profile.operations.length !== Object.keys(OPERATIONS).length) fail(", "if (false) fail("),
  M('x22', 'a profile that lacks an operation passes', V, "if (!p) { fail(`profile.json lacks the operation ${name}`); continue; }", "if (!p) { continue; }"),
  M('x23', 'a profile whose operation differs passes', V, "if (!same(p.allow, o.allow) || p.kind !== o.kind || p.capability !== o.capability) fail(", "if (false) fail("),
  M('x24', 'a widened operation in the profile passes', V, "for (const m of allowlistProblems(Object.fromEntries(profile.operations.map((o) => [o.operation, o])))) fail(", "for (const m of []) fail("),
  M('x25', 'a profile building on nothing passes', V, "if (!existsSync(v)) fail(`builds_on", "if (false) fail(`builds_on"),
  M('x26', 'a rule id used twice passes', V, "if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`);", ""),
  M('x27', 'a decision citing a rule that does not exist passes', V, "for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(", "for (const dc of profile.decisions) for (const r of []) if (!ruleIds.has(r)) fail("),
  M('x28', 'a profile the schema refuses passes', V, "if (!ajv.compile(readJson('profile.schema.json'))(profile)) {", "if (false) {"),
  M('x29', 'a golden audit entry the schemas refuse passes', V, "if (!check.AuditStandalone(ex[n]) || !check.AuditEntry(ex[n])) fail(", "if (false) fail("),
  M('x30', 'an invalid example the schema accepts passes', V, "if (check.AuditStandalone(bad)) fail(", "if (false) fail("),
  M('x31', 'an invalid example the document accepts passes', V, "if (check.AuditEntry(bad)) fail(", "if (false) fail("),
  M('x32', 'a world of another contract passes', V, "if (worldFile.contract !== contract) fail(", "if (false) fail("),
  M('x33', 'a README that omits a file passes', V, "for (const f of allFiles) if (!readme.includes(`\\`${f}\\``)) fail(", "for (const f of []) if (!readme.includes(`\\`${f}\\``)) fail("),
  M('x34', 'a README that omits a rule passes', V, "for (const r of profile.rules) if (!readme.includes(`\\`${r.id}\\``)) fail(", "for (const r of []) if (!readme.includes(`\\`${r.id}\\``)) fail("),
  M('x35', 'a README that omits a decision passes', V, "for (const dc of profile.decisions) if (!readme.includes(`\\`${dc.id}\\``)) fail(", "for (const dc of []) if (!readme.includes(`\\`${dc.id}\\``)) fail("),
  M('x36', 'a README that omits an open choice question passes', V, "if (!readme.includes(o.question) ||", "if (false ||"),
  M('x37', 'a README that omits an option passes', V, "|| !o.options.every((x) => readme.includes(x)) ||", "||"),
  M('x38', 'a README that omits a recommendation passes', V, "|| !readme.includes(o.recommendation)) fail(", ") fail("),
  M('x39', 'a README that omits a decided answer passes', V, "for (const d of profile.decided) if (!readme.includes(d.question)", "for (const d of []) if (!readme.includes(d.question)"),
  M('x40', 'a README with no open choices section passes', V, "if (!/## Open choices for the owner\\n\\n(None|[^|\\n]*\\n\\n\\|)/.test(readme)) fail(", "if (false) fail("),
  M('x41', 'an issue number passes', V, "if (/#\\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);", ""),
  M('x42', 'a private name passes', V, "if (PRIVATE_NAMES.test(text)) fail(`${name}: contains a private name`);", ""),
  M('x43', 'a host name passes', V, "&& !HOST_OK.test(h)) fail(", "&& false) fail("),
  M('x44', 'a literal token passes', V, "if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(", "if (false) fail("),
  M('x45', 'a name in the profile passes', V, "['profile.json', JSON.stringify(profile)],", ""),
  M('x46', 'a name in the document passes', V, "['openapi.yaml', readFileSync(join(dir, 'openapi.yaml'), 'utf8')],", ""),
  M('x47', 'a name in the world passes', V, "['cases/world.json', JSON.stringify(worldFile)],", ""),
  M('x48', 'a name in the examples passes', V, ", ['fixtures/examples.json', JSON.stringify(ex)]]) scan(", "]) scan("),
  M('x49', 'a name in the README passes', V, "[['README.md', readme], ", "[ "),
  M('x50', 'a name in a case file passes', V, "scan(`cases/${f}`, JSON.stringify(cf), fail);", ""),
  M('x51', 'a case file the schema refuses passes', V, "if (!caseSchema(cf)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }", ""),
  M('x52', 'a case file of another contract passes', V, "if (cf.contract !== contract) fail(`cases/${f} names", "if (false) fail(`cases/${f} names"),
  M('x53', 'a case id used twice passes', V, "if (ids.has(c.id)) fail(`${c.id}: id repeats`);", ""),
  M('x54', 'a case citing a rule that does not exist passes', V, "for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }", "for (const r of c.rules) { cited.add(r); }"),
  M('x55', 'a replay that crashes passes', V, "for (const m of replayed) fail(m);", ""),
  M('x56', 'cases that do not cover the contract pass', V, "for (const m of coverageGaps({ seen, ruleIds, cited, ops, planted })) fail(m);", ""),
  M('x57', 'a fixture nobody references passes', V, "for (const f of fixtureFiles) if (f !== 'examples.json' && !refs.has(f)) fail(", "for (const f of []) if (f !== 'examples.json' && !refs.has(f)) fail("),
  M('x58', 'a fixture that is gone passes', V, "if (!existsSync(path) && !write) { fail(`the document references fixtures/${f}, which does not exist`); continue; }", "if (!existsSync(path) && !write) { continue; }"),
  M('x59', 'a fixture no case produces passes', V, "if (!(name in fixtures)) { fail(`no case produces the fixture ${name}`); continue; }", "if (!(name in fixtures)) { continue; }"),
  M('x60', 'a fixture the schema refuses passes', V, "if (!ajv.compile(fixRef(schema))(body)) fail(", "if (false) fail("),
  M('x61', 'a fixture that is not what a case produces passes', V, "if (JSON.stringify(body) !== JSON.stringify(fixtures[name])) fail(", "if (false) fail("),
  M('x62', 'a case fixture the document does not reference passes', V, "for (const name of Object.keys(fixtures)) if (!refs.has(`${name}.json`)) fail(", "for (const name of []) if (!refs.has(`${name}.json`)) fail("),
  // the checks of one replay
  M('y1', 'a request with no expectation passes', V, "if (!e) { errors.push(`${where}: a request with no expectation`); return; }", "if (!e) { return; }"),
  M('y2', 'an operation the document lacks passes', V, "if (!ctx.ops[op]) { errors.push(`${where}: operation ${op} is not in the document`); return; }", "if (!ctx.ops[op]) { return; }"),
  M('y3', 'a status the document does not declare passes', V, "if (!ctx.ops[op].statuses.includes(r.status)) errors.push(", "if (false) errors.push("),
  M('y4', 'a wrong status passes', V, "if (r.status !== e.status) errors.push(", "if (false) errors.push("),
  M('y5', 'an error body the schema refuses passes', V, "if (!check.Error(r.error)) errors.push(", "if (false) errors.push("),
  M('y6', 'a wrong error code passes', V, "if (e.code !== r.error.code) errors.push(", "if (false) errors.push("),
  M('y7', 'a wrong retryable passes', V, "if (e.retryable !== undefined && e.retryable !== r.error.retryable) errors.push(", "if (false) errors.push("),
  M('y8', 'an expected error that did not happen passes', V, "if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);", ""),
  M('y9', 'an answer the schema refuses passes', V, "if (!schema(r.body)) errors.push(", "if (false) errors.push("),
  M('y10', 'a wrong body passes', V, "if (e.body && !subset(e.body, r.body)) errors.push(", "if (false) errors.push("),
  M('y11', 'a wrong device list passes', V, "if (e.device_ids && JSON.stringify(", "if (false && JSON.stringify("),
  M('y12', 'a wrong device map passes', V, "for (const [k, want] of Object.entries(e.devices ?? {})) { const got = r.body.devices.find((x) => x.device_id === k); if (!got || !subset(want, got)) errors.push(", "for (const [k, want] of Object.entries(e.devices ?? {})) { const got = r.body.devices.find((x) => x.device_id === k); if (false) errors.push("),
  M('y13', 'a wrong feature map passes', V, "const got = r.body.features.find((x) => x.name === k); if (!got || !subset(want, got)) errors.push(", "const got = r.body.features.find((x) => x.name === k); if (false) errors.push("),
  M('y14', 'an audit entry the schema refuses passes', V, "if (!check.AuditStandalone(x)) errors.push(", "if (false) errors.push("),
  M('y15', 'something a device reported in an audit page passes', V, "if ((op === 'readAudit' || r.error) && planted.some(", "if (false && planted.some("),
  M('y16', 'something a device reported in an error passes', V, "if ((op === 'readAudit' || r.error) && planted.some", "if ((op === 'readAudit') && planted.some"),
  M('y17', 'a request the schema refuses passes', V, "else if (!st.schema_invalid && !valid) errors.push(", "else if (false) errors.push("),
  M('y18', 'a request marked invalid that the schema accepts passes', V, "if (st.schema_invalid && valid) errors.push(", "if (false) errors.push("),
  M('y19', 'schema_invalid on a step with no body passes', V, "} else if (st.schema_invalid) errors.push(", "} else if (false) errors.push("),
  M('y20', 'an invariant of the reference that is broken passes', V, "for (const p of Object.values(peers)) for (const m of p.invariants(planted)) errors.push(", "for (const p of Object.values(peers)) for (const m of []) errors.push("),
  M('y21', 'a case that does not end on an assertion passes', V, "if (!last.expect) errors.push(", "if (false) errors.push("),
  M('y22', 'an event that is not in the federation contract passes', V, "if (check.FederationAssignment && !check.FederationAssignment(ev.data)) errors.push(", "if (false) errors.push("),
  M('y23', 'an audit entry the document refuses passes', V, "if (!check.AuditEntry(a)) errors.push(", "if (false) errors.push("),
  M('y24', 'a delivery that asserts nothing passes', V, "if (!st.expect) errors.push(`${where}: a delivery that asserts nothing`);", "if (false) errors.push(`${where}: a delivery that asserts nothing`);"),
  M('y25', 'a wrong delivery passes', V, "else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);\n        else if (got.reason) seen.deliveries.add(got.reason);", "else if (false) errors.push(`${where}: x`);\n        else if (got.reason) seen.deliveries.add(got.reason);"),
  M('y26', 'an event that asserts nothing passes', V, "if (!st.expect) errors.push(`${where}: an event that asserts nothing`);", "if (false) errors.push(`${where}: an event that asserts nothing`);"),
  M('y27', 'a wrong event answer passes', V, "else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);\n        else { if (got.reason) seen.ignored", "else if (false) errors.push(`${where}: x`);\n        else { if (got.reason) seen.ignored"),
  M('y28', 'a sweep that asserts nothing passes', V, "if (!st.expect) errors.push(`${where}: a sweep that asserts nothing`);", "if (false) errors.push(`${where}: a sweep that asserts nothing`);"),
  M('y29', 'a wrong sweep passes', V, "else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`); break; }", "else if (false) errors.push(`${where}: x`); break; }"),
  M('y30', 'a wrong sync passes', V, "if (st.expect && !subset(st.expect, sync)) errors.push(", "if (false) errors.push("),
  M('y31', 'an unknown peer in a sync passes', V, "if (!from || !to) { errors.push(`${where}: unknown peer`); break; }", "if (!from || !to) { break; }"),
  M('y32', 'a step at a peer that is not there passes', V, "if (!d) { errors.push(`${where}: peer ${st.peer} is not in the case`); return; }", "if (!d) { return; }"),
  M('y33', 'a peek that asserts nothing passes', V, "if (st.do === 'peek' && !st.expect) errors.push(", "if (false) errors.push("),
  M('y34', 'a wrong peek count passes', V, "if (e.count !== undefined && list.length !== e.count) errors.push(", "if (false) errors.push("),
  M('y35', 'a wrong peek item passes', V, "if (!subset(want, list[k])) errors.push(", "if (false) errors.push("),
  M('y36', 'an unknown peek passes', V, "if (!list) { errors.push(`${where}: unknown peek ${st.what}`); break; }", "if (!list) { break; }"),
  M('y37', 'an unknown world action passes', V, "else errors.push(`${where}: unknown world action ${st.op}`);", "else void 0;"),
  M('y38', 'a world action that does not change the device passes', V, "else if (st.op === 'device') { Object.assign(d.devices[st.device], st.set); d.bump(st.device); }", "else if (st.op === 'device') { Object.assign(d.devices[st.device], st.set); }"),
  M('y39', 'a subset that ignores arrays\' length passes', V, "if (Array.isArray(want)) return Array.isArray(have) && have.length === want.length &&", "if (Array.isArray(want)) return Array.isArray(have) &&"),
  M('y40', 'a subset that ignores scalars passes', V, "if (want === null || typeof want !== 'object') return want === have;", "if (want === null || typeof want !== 'object') return true;"),
  M('y41', 'the allowlist ceiling is not applied', V, "if (!(CEILING[name] ?? []).includes(p)) bad.push(", "if (false) bad.push("),
  M('y42', 'an Instance Admin in the table passes', V, "if (p === 'instance_admin') bad.push(", "if (false) bad.push("),
  M('y43', 'an unknown principal passes', V, "if (!PRINCIPALS.includes(p)) bad.push(", "if (false) bad.push("),
  M('y44', 'an operation nobody may ask for passes', V, "if (o.allow.length === 0) bad.push(", "if (false) bad.push("),
  M('y45', 'a principal listed twice passes', V, "if (new Set(o.allow).size !== o.allow.length) bad.push(", "if (false) bad.push("),
  M('y46', 'a read with no capability passes', V, "if (o.kind === 'read' && !o.capability) bad.push(", "if (false) bad.push("),
  M('y47', 'a capability on a change passes', V, "if (o.kind !== 'read' && o.capability) bad.push(", "if (false) bad.push("),
  M('y48', 'a change that is not the owner\'s passes', V, "if (o.kind === 'change' && o.allow.some((p) => p !== 'fleet_owner')) bad.push(", "if (false) bad.push("),
  M('y49', 'an unknown kind passes', V, "if (!['enrol', 'direct', 'read', 'change'].includes(o.kind)) bad.push(", "if (false) bad.push("),
  M('y50', 'an operation missing from the table passes', V, "for (const name of Object.keys(CEILING)) if (!(name in ops)) bad.push(", "for (const name of []) if (!(name in ops)) bad.push("),
  M('y51', 'an operation outside the contract passes', V, "if (!(name in CEILING)) bad.push(", "if (false) bad.push("),
  M('y52', 'an enrolee who does more passes', V, "if (p === 'enrolee' && name !== 'enrolment.complete') bad.push(", "if (false) bad.push("),
  M('y53', 'an assigned user who changes a device passes', V, "if (p === 'assigned_user' && ['change', 'enrol'].includes(o.kind)) bad.push(", "if (false) bad.push("),
  M('y54', 'a coverage gap in the rules passes', V, "if (!cited.has(r)) gaps.push(", "if (false) gaps.push("),
  M('y55', 'a coverage gap in the error codes passes', V, "if (!seen.codes.has(code)) gaps.push(", "if (false) gaps.push("),
  M('y56', 'a coverage gap in the operations passes', V, "if (!seen.ops.has(op)) gaps.push(", "if (false) gaps.push("),
  M('y57', 'a coverage gap in the statuses passes', V, "if (!seen.statuses.has(`${op}:${s}`)) gaps.push(", "if (false) gaps.push("),
  M('y58', 'a coverage gap in the job states passes', V, "if (!seen.states.has(s)) gaps.push(", "if (false) gaps.push("),
  M('y59', 'a coverage gap in the update phases passes', V, "if (!seen.phases.has(s)) gaps.push(", "if (false) gaps.push("),
  M('y60', 'a coverage gap in the outcome reasons passes', V, "if (!seen.reasons.has(s)) gaps.push(", "if (false) gaps.push("),
  M('y61', 'a coverage gap in the audit actions passes', V, "if (!seen.actions.has(s)) gaps.push(", "if (false) gaps.push("),
  M('y62', 'a coverage gap in the feature states passes', V, "if (!seen.featureStates.has(s)) gaps.push(", "if (false) gaps.push("),
  M('y63', 'a coverage gap in the availability passes', V, "if (!seen.availability.has(s)) gaps.push(", "if (false) gaps.push("),
  M('y64', 'a coverage gap in the delivery refusals passes', V, "if (!seen.deliveries.has(r)) gaps.push(", "if (false) gaps.push("),
  M('y65', 'a coverage gap in the ignored answers passes', V, "if (!seen.ignored.has(r)) gaps.push(", "if (false) gaps.push("),
  M('y66', 'a coverage gap in the device events passes', V, "if (!seen.events.has(k)) gaps.push(", "if (false) gaps.push("),
  M('y67', 'a coverage gap in the peeks passes', V, "if (!seen.peeks.has(w)) gaps.push(", "if (false) gaps.push("),
  M('y68', 'no planted literal passes', V, "if (new Set(planted).size < 1) gaps.push(", "if (false) gaps.push("),
  // the system unassignment: an account disable on the accepting peer
  M('sy1', 'the system job is made by a Fleet Owner', R, "this.makeJob('device.unassign', SYSTEM, dev, deviceId,", "this.makeJob('device.unassign', 'u-owner-a', dev, deviceId,"),
  M('sy2', 'the audit entry of the system names a peer', R, "this.writeAudit(SYSTEM, 'device_unassigned',", "this.writeAudit(this.instance, 'device_unassigned',"),
  M('sy3', 'the audit entry does not name the revocation', R, "target_user_id: userId, revocation_id: revocationId });", "target_user_id: userId });"),
  M('sy4', 'the device step is not pending after a disable', R, "dev.identity_sync = 'pending';\n      this.emitAssignment(deviceId, null);", "dev.identity_sync = 'none';\n      this.emitAssignment(deviceId, null);"),
  M('sy5', 'a disable federates no assignment', R, "this.emitAssignment(deviceId, null);\n      const job = this.makeJob('device.unassign', SYSTEM", "const job = this.makeJob('device.unassign', SYSTEM"),
  M('sy6', 'a disable leaves the revision of the device', R, "const job = this.makeJob('device.unassign', SYSTEM, dev, deviceId, { user_id: userId }, JOB_TTL_S);\n      this.bump(deviceId);", "const job = this.makeJob('device.unassign', SYSTEM, dev, deviceId, { user_id: userId }, JOB_TTL_S);"),
  M('sy7', 'a disable leaves the device assigned', R, "dev.assigned = null;\n      dev.identity_sync = 'pending';\n      this.emitAssignment(deviceId, null);", "dev.identity_sync = 'pending';\n      this.emitAssignment(deviceId, null);"),
  M('sy8', 'a device that is being updated is left to its account', R, "if (dev.assigned !== userId) continue;", "if (dev.assigned !== userId || dev.update) continue;"),
  M('sy9', 'a disable with the audit down unassigns without an entry', R, "if (this.auditDown) { deferred.push(deviceId); continue; }", ""),
  M('sy10', 'a disable with the audit down does not say what it deferred', R, "deferred.push(deviceId); continue;", "continue;"),
  M('sy11', 'the system job lives as long as a read', R, "{ user_id: userId }, JOB_TTL_S)", "{ user_id: userId }, READ_TTL_S)"),
  M('sy12', 'a disable does not disable the account here', R, "this.users[userId].disabled = true;\n    for", "for"),
  M('sy13', 'a disable that names no revocation is acted on', R, "|| typeof revocationId !== 'string') return { unassigned, deferred };", ") return { unassigned, deferred };"),
  M('sy14', 'a disable of an account that is not known is acted on', R, "if (this.users[userId] === undefined || typeof revocationId", "if (typeof revocationId"),
  M('sy15', 'a disable unassigns every device', R, "if (dev.assigned !== userId) continue;", "if (false) continue;"),
  M('sy16', 'the system has a session where a world names it', R, "enabled(u) { return u !== SYSTEM && this.users[u] !== undefined", "enabled(u) { return this.users[u] !== undefined"),
  M('sy17', 'an audit entry of the system may be any action', R, " || (e.actor_id === SYSTEM && e.action !== 'device_unassigned'))", ")"),
  M('sy18', 'an audit entry may name a revocation and not be the system\'s', R, "if ((e.actor_id === SYSTEM) !== (e.revocation_id !== undefined) ||", "if ("),
  M('sy19', 'a system job may be an update', R, "j.operation !== 'device.unassign' || j.enrolment_id !== undefined)) bad.push", "j.enrolment_id !== undefined)) bad.push"),
  M('sy20', 'a system job may be an enrolment', R, "(j.operation !== 'device.unassign' || j.enrolment_id !== undefined)) bad.push", "(j.operation !== 'device.unassign')) bad.push"),
  M('sy22', 'the step of the world asserts nothing', V, "if (!st.expect) errors.push(`${where}: an account disabled that asserts nothing`);", "if (false) errors.push(`${where}: an account disabled that asserts nothing`);"),
  M('sy23', 'a wrong answer of the disable passes', V, "else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);\n        } else errors.push", "else if (false) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);\n        } else errors.push"),
  M('sy24', 'a system operation that differs from the reference passes', V, "if (!same(profile.system_operations,", "if (false && !same(profile.system_operations,"),
  M('sy25', 'a system operation offered to a principal passes', V, "for (const m of systemOperationProblems(SYSTEM_OPERATIONS, OPERATIONS, doc)) fail(m);", ""),
  M('sy26', 'a system operation in the allowlist passes', V, "if (name in ops) bad.push(", "if (false) bad.push("),
  M('sy27', 'a system operation in the operation enum passes', V, "if ((document.components.schemas.Operation.enum ?? []).includes(name)) bad.push(", "if (false) bad.push("),
  M('sy28', 'a system operation named by a path passes', V, "if (JSON.stringify(document.paths).includes(name)) bad.push(", "if (false) bad.push("),
  M('sy29', 'a system operation callable by someone passes', V, "if (o.callable_by.length !== 0) bad.push(", "if (false) bad.push("),
  M('sy30', 'a system operation by another actor passes', V, "if (o.actor !== 'system' || o.needs_preview !== false) bad.push(", "if (o.needs_preview !== false) bad.push("),
  M('sy31', 'a system operation that asks for a preview passes', V, "if (o.actor !== 'system' || o.needs_preview !== false) bad.push(", "if (o.actor !== 'system') bad.push("),
  M('sy32', 'a system operation naming a job operation the contract lacks passes', V, "if (!JOB_OPERATIONS.includes(o.job_operation) || !AUDIT_ACTIONS.includes(o.audit_action)) bad.push(", "if (!AUDIT_ACTIONS.includes(o.audit_action)) bad.push("),
  M('sy33', 'a system operation naming an audit action the contract lacks passes', V, "if (!JOB_OPERATIONS.includes(o.job_operation) || !AUDIT_ACTIONS.includes(o.audit_action)) bad.push(", "if (!JOB_OPERATIONS.includes(o.job_operation)) bad.push("),
];

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = (cwd) => new Promise((done) => {
  const child = spawn('node', ['--test', '--test-reporter=spec', 'device-management-check.test.mjs'], { cwd });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 300000);
  child.on('close', (status, signal) => {
    clearTimeout(timer);
    const named = [...new Set([...out.matchAll(/^✖ (.+?) \(/gm)].map((m) => m[1]))].filter((n) => n !== 'failing tests:');
    done({ status, signal, named, out });
  });
});

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
for (const m of MUTANTS) {
  let text = readFileSync(join(ROOT, m.file), 'utf8');
  for (const [from, to] of m.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); process.exit(0); }

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-dm-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});


console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(MUTANTS.length);
const queue = MUTANTS.map((m, k) => [m, k]);
const worker = async (dir) => {
  while (queue.length) {
    const [m, k] = queue.shift();
    const path = join(dir, m.file);
    const backup = readFileSync(join(ROOT, m.file), 'utf8');
    let text = backup;
    for (const [from, to] of m.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${m.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${m.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests(dir);
    writeFileSync(path, backup);
    let line = `${m.id}: ${m.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(m.id); line += '  SURVIVED'; }
    else { inconclusive.push(m.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
    lines[k] = line;
  }
};
try {
  await Promise.all(copies.map(worker));
} finally {
  for (const d of copies) rmSync(d, { recursive: true, force: true });
}
console.log(lines.join('\n'));
const after = await runTests(ROOT);
console.log(`${killed} of ${MUTANTS.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === MUTANTS.length && after.status === 0 ? 0 : 1);
