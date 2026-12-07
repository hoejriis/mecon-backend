#!/usr/bin/env node
/**
 * Mutation check for the settings and fleet scopes contract checks: the reference model
 * (settings-scopes-reference.mjs) and the validator (validate-settings-scopes.mjs). A reference that no case catches
 * when broken proves nothing, so each authorization rule, each rule of the preview and apply, each line of the catalogue
 * that grants or withholds a permission and each check of the validator is broken once.
 * Run from contracts/:   node scripts/mutation-settings-scopes.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test settings-scopes-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
 * test; a crash, a syntax error or a timeout is "inconclusive", never a kill. Several copies run at once
 * (MUTATION_WORKERS, default 4). Any survivor, inconclusive mutant or failing control makes the exit code non-zero.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const R = 'settings-scopes-reference.mjs';
const V = 'validate-settings-scopes.mjs';
const M = (id, description, file, from, to) => ({ id, description, file, edits: [[from, to]] });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // the catalogue: each line that grants or withholds a permission
  M('c1', 'an Instance Admin may write a fleet\'s name', R, "'string', { min: 1, max: 64, default: 'fleet', read: OWN_OR_ADM, write: OWN }", "'string', { min: 1, max: 64, default: 'fleet', read: OWN_OR_ADM, write: [...OWN, 'instance_admin'] }"),
  M('c2', 'a Fleet Owner reads the Deployment\'s name', R, "default: 'deployment', read: ADM, write: ADM }", "default: 'deployment', read: [...ADM, 'fleet_owner'], write: ADM }"),
  M('c3', 'a Fleet Owner reads the location of a node', R, "'node.location', 'string', { max: 64, default: '', read: ADM, write: ADM }", "'node.location', 'string', { max: 64, default: '', read: ['instance_admin', 'fleet_owner'], write: ADM }"),
  M('c4', 'a Fleet Owner writes the label of a node', R, "default: '', read: ['instance_admin', 'fleet_owner'], write: ADM, cls: 'summary' }", "default: '', read: ['instance_admin', 'fleet_owner'], write: ['instance_admin', 'fleet_owner'], cls: 'summary' }"),
  M('c5', 'a Device User holding the connection renames the device', R, "'device.name', 'string', { max: 32, default: '', read: DEV_READ, write: OWN,", "'device.name', 'string', { max: 32, default: '', read: DEV_READ, write: DEV_PERSONAL,"),
  M('c6', 'the assigned user sees whether the device\'s Wi-Fi secret is set', R, "'wifi.psk', 'secret', { secret: true, read: OWN, write: OWN, device: true", "'wifi.psk', 'secret', { secret: true, read: DEV_READ, write: OWN, device: true"),
  M('c7', 'an Instance Admin reads a user\'s display name', R, "{ max: 64, default: '', read: U, write: U, cls: 'personal' }),\n  C('user', 'notifications.enabled'", "{ max: 64, default: '', read: [...U, 'instance_admin'], write: U, cls: 'personal' }),\n  C('user', 'notifications.enabled'"),
  M('c8', 'the lease expiry is writable', R, "{ min: 0, default: 0, read: U, readonly: true, cls: 'status' }", "{ min: 0, default: 0, read: U, write: U, cls: 'status' }"),
  M('c9', 'the fixed retention of a disabled account is writable', R, "default: 30, read: ADM, readonly: true, cls: 'status' }", "default: 30, read: ADM, write: ADM, cls: 'status' }"),
  M('c10', 'lowering the observation retention needs no confirmation', R, "'retention.observations_days', 'int', { min: 1, default: 365, read: ADM, write: ADM, confirm: 'decrease' }", "'retention.observations_days', 'int', { min: 1, default: 365, read: ADM, write: ADM }"),
  M('c11', 'sharing observations needs no confirmation', R, "default: false, read: OWN_OR_ADM, write: OWN, confirm: 'always' }", "default: false, read: OWN_OR_ADM, write: OWN }"),
  M('c12', 'switching a backup on is confirmed too', R, "confirm: 'to_false' }", "confirm: 'always' }"),
  M('c13', 'raising the coverage retention is confirmed', R, "'retention.coverage_days', 'int', { min: 1, default: 365, read: ADM, write: ADM, confirm: 'decrease' }", "'retention.coverage_days', 'int', { min: 1, default: 365, read: ADM, write: ADM, confirm: 'always' }"),
  M('c14', 'the brightness has no upper bound', R, "{ min: 0, max: 100, default: 50,", "{ min: 0, max: 1000, default: 50,"),
  M('c15', 'a backup may be every zero hours', R, "{ min: 1, max: 720, default: 24,", "{ min: 0, max: 720, default: 24,"),
  M('c16', 'a language is any two-letter string', R, "pattern: '^[a-z]{2}(-[A-Z]{2})?$'", "pattern: '^[A-Za-z]{2}(-[A-Z]{2})?$'"),
  M('c17', 'the connectivity of a node is the Admin\'s only', R, "values: ['connected', 'unreachable', 'unknown'], default: 'unknown', read: ['instance_admin', 'fleet_owner']", "values: ['connected', 'unreachable', 'unknown'], default: 'unknown', read: ADM"),
  M('c18', 'the radio preset of a device is a Backend value, not a device job', R, "values: ['preset-a', 'preset-b'], default: 'preset-a', read: DEV_READ, write: OWN, device: true", "values: ['preset-a', 'preset-b'], default: 'preset-a', read: DEV_READ, write: OWN"),
  M('c19', 'the telemetry of a device cannot be switched off', R, "values: ['on', 'reduced', 'off'], default: 'reduced', read: DEV_READ,", "values: ['on', 'reduced'], default: 'reduced', read: DEV_READ,"),
  M('c20', 'an application setting is readable by an Instance Admin', R, "{ values: ['light', 'dark', 'system'], default: 'system', read: U,", "{ values: ['light', 'dark', 'system'], default: 'system', read: [...U, 'instance_admin'],"),
  M('c21', 'the sound of a device is a managed key', R, "'sound.enabled', 'bool', { default: true, read: DEV_READ, write: DEV_PERSONAL, device: true, cls: 'personal' }", "'sound.enabled', 'bool', { default: true, read: DEV_READ, write: OWN, device: true, cls: 'managed' }"),
  M('c22', 'the Wi-Fi secret of a fleet has a default', R, "'defaults.wifi.psk', 'secret', { secret: true,", "'defaults.wifi.psk', 'secret', { default: 'x', secret: true,"),
  M('c23', 'the fleet\'s secret is writable by an Instance Admin', R, "'channel.fleet_secret', 'secret', { secret: true, read: OWN, write: OWN }", "'channel.fleet_secret', 'secret', { secret: true, read: OWN, write: [...OWN, 'instance_admin'] }"),
  M('c24', 'the node\'s backup credential is readable by an owner', R, "'backup.offhost_credential', 'secret', { secret: true, read: ADM,", "'backup.offhost_credential', 'secret', { secret: true, read: ['instance_admin', 'fleet_owner'],"),
  M('c25', 'the guest password is the owner\'s to write', R, "'repeater.guest_password', 'secret', { secret: true, read: ADM, write: ADM }", "'repeater.guest_password', 'secret', { secret: true, read: ADM, write: [...ADM, 'fleet_owner'] }"),
  M('c26', 'the retention of observations has no lowest value', R, "'retention.observations_days', 'int', { min: 1,", "'retention.observations_days', 'int', { min: -5,"),
  // standing: who is related to what, and which principals they hold
  M('s1', 'an Instance Admin has no relation to a user', R, "related = actor === subject || this.isAdmin(actor);", "related = actor === subject;"),
  M('s2', 'an installation is related to every account', R, "related = exists && inst.user === actor;", "related = exists;"),
  M('s3', 'a member of a fleet has no relation to its device', R, "|| this.isMember(actor, dev.fleet) || this.isAdmin(actor);", "|| this.isAdmin(actor);"),
  M('s4', 'holding a device\'s connection is no relation to it', R, "dev.assigned === actor || dev.connected_by === actor || this.owns(actor, dev.fleet)", "dev.assigned === actor || this.owns(actor, dev.fleet)"),
  M('s5', 'an Instance Admin has no relation to a device', R, "|| this.isMember(actor, dev.fleet) || this.isAdmin(actor);", "|| this.isMember(actor, dev.fleet);"),
  M('s6', 'whoever holds a device\'s connection is its assigned and connected user', R, "if (dev.assigned === actor && dev.connected_by === actor) held.add('assigned_user_connected');", "if (dev.connected_by === actor) held.add('assigned_user_connected');"),
  M('s7', 'the assigned user is connected whether or not they hold the connection', R, "if (dev.assigned === actor && dev.connected_by === actor) held.add('assigned_user_connected');", "if (dev.assigned === actor) held.add('assigned_user_connected');"),
  M('s8', 'the assigned user of a device is no principal', R, "if (dev.assigned === actor) held.add('assigned_user');", "if (false) held.add('assigned_user');"),
  M('s9', 'an owner of a fleet does not own its devices', R, "if (this.owns(actor, dev.fleet)) held.add('fleet_owner');", "if (false) held.add('fleet_owner');"),
  M('s10', 'an Instance Admin owns every fleet', R, "if (this.owns(actor, subject)) held.add('fleet_owner');", "if (this.owns(actor, subject) || this.isAdmin(actor)) held.add('fleet_owner');"),
  M('s11', 'a member of a fleet is related to no one', R, "related = exists && (this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor));", "related = exists && (this.owns(actor, subject) || this.isAdmin(actor));"),
  M('s12', 'an Instance Admin has no relation to a fleet', R, "related = exists && (this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor));", "related = exists && (this.owns(actor, subject) || this.isMember(actor, subject));"),
  M('s13', 'the Deployment exists whatever its id', R, "exists = subject === this.id;", "exists = true;"),
  M('s14', 'a user exists whoever is asked about', R, "exists = this.users[subject] !== undefined;", "exists = true;"),
  M('s15', 'every account is an Instance Admin of the Deployment', R, "if (this.isAdmin(actor)) held.add('instance_admin');\n    } else if (scope === 'infrastructure')", "held.add('instance_admin');\n    } else if (scope === 'infrastructure')"),
  M('s16', 'an owner of any fleet is related to every node', R, "const serving = node.serves.some((f) => this.owns(actor, f));", "const serving = Object.keys(this.fleets).some((f) => this.owns(actor, f));"),
  M('s17', 'an Instance Admin is no principal of a node', R, "        if (this.isAdmin(actor)) held.add('instance_admin');\n        if (serving) held.add('fleet_owner');", "        if (serving) held.add('fleet_owner');"),
  M('s18', 'an owner of a serving fleet holds no principal toward its node', R, "if (serving) held.add('fleet_owner');", "if (false) held.add('fleet_owner');"),
  M('s19', 'a node is related to its Admin only when it also serves the fleet', R, "related = this.isAdmin(actor) || serving;", "related = serving;"),
  M('s20', 'the user is no principal toward themselves', R, "if (actor === subject) held.add('self');", "if (false) held.add('self');"),
  M('s21', 'the user of an installation is no principal toward it', R, "if (related) held.add('self');", "if (false) held.add('self');"),
  M('o1', 'a subject the caller has no relation to is told forbidden', R, "if (!s.exists || !s.related) return { err: this.fail('not_found') };", "if (!s.exists) return { err: this.fail('not_found') };\n    if (!s.related) return { err: this.fail('forbidden') };"),
  M('o2', 'a subject that does not exist is told apart from one that is hidden', R, "if (!s.exists || !s.related) return { err: this.fail('not_found') };", "if (!s.exists) return { err: this.fail('invalid_value') };\n    if (!s.related) return { err: this.fail('not_found') };"),
  M('o3', 'a subject the caller has no relation to is read', R, "if (!s.exists || !s.related) return { err: this.fail('not_found') };", "if (!s.exists) return { err: this.fail('not_found') };"),
  // reads
  M('r1', 'a caller who may read nothing is given an empty list', R, "if (visible.length === 0) return this.fail('forbidden');", ""),
  M('r3', 'a caller reads every key of a scope they have a relation to', R, "const visible = forScope(scope).filter((c) => this.holds(o.s.held, c.read));", "const visible = forScope(scope);"),
  M('r4', 'a secret is read back as a value', R, "if (spec.secret) { out.secret = rec && rec.removed !== true ? { state: 'set', set_at: rec.set_at } : { state: 'unset' }; return out; }", "if (spec.secret) { out.secret = rec && rec.removed !== true ? { state: 'set', set_at: rec.set_at } : { state: 'unset' }; out.value = this.secretValues.get(`${spec.scope}/${subject}/${spec.key}`); return out; }"),
  M('r5', 'a key the device does not advertise is read with its value', R, "if (availability === 'unsupported') { out.reason = REASONS.device_does_not_advertise; return out; }", "if (availability === 'unsupported') { out.reason = REASONS.device_does_not_advertise; out.value = spec.default; return out; }"),
  M('r6', 'a key the device does not advertise is available', R, "if (spec.scope === 'device' && spec.device && !this.devices[subject].capabilities.includes(spec.key)) return 'unsupported';", "if (false) return 'unsupported';"),
  M('r7', 'a status key is shown as a value', R, "kind: spec.secret ? 'secret' : spec.readonly ? 'status' : 'value'", "kind: spec.secret ? 'secret' : 'value'"),
  M('r8', 'a key never written has no default', R, "return rec && rec.removed !== true ? rec.value : spec.default;", "return rec && rec.removed !== true ? rec.value : undefined;"),
  M('r10', 'a reset key is shown as an override', R, "out.source = rec && rec.removed !== true ? 'override' : 'default';", "out.source = rec ? 'override' : 'default';"),
  M('r11', 'a device key shows no acknowledgement', R, "      out.acknowledged = rec?.acknowledged ?? null;\n", ""),
  M('r12', 'a secret is set with no time', R, "{ state: 'set', set_at: rec.set_at } : { state: 'unset' }; return out; }", "{ state: 'set' } : { state: 'unset' }; return out; }"),
  M('r13', 'the status of a secret can be revealed', R, "if (reveal === true) return this.fail('secret_not_readable');", ""),
  M('r14', 'a secret\'s status is read by whoever may write it elsewhere', R, "if (!spec || !this.holds(o.s.held, spec.read)) return this.fail('forbidden');", "if (!spec) return this.fail('forbidden');"),
  M('r15', 'the status of a key that is not a secret is read', R, "if (!spec.secret) return this.fail('field_not_allowed');", ""),
  M('r16', 'the status of an unsupported secret is read', R, "if (v.availability === 'unsupported') return this.fail('unsupported');", ""),
  M('r17', 'the status of a secret has no time', R, "...(v.secret.set_at !== undefined ? { set_at: v.secret.set_at } : {}) });", "});"),
  M('r18', 'the revealing of a secret is refused before the authorization', R, "    const o = this.open(actor, scope, subject);\n    if (o.err) return o.err;\n    const spec = specOf(scope, key);\n    if (!spec || !this.holds(o.s.held, spec.read))", "    if (reveal === true) return this.fail('secret_not_readable');\n    const o = this.open(actor, scope, subject);\n    if (o.err) return o.err;\n    const spec = specOf(scope, key);\n    if (!spec || !this.holds(o.s.held, spec.read))"),
  // the checks of one key
  M('k1', 'a key that is not in the catalogue is allowed', R, "if (!spec) return { err: this.fail('field_not_allowed') };\n    if (spec.readonly)", "if (!spec) return { err: this.fail('invalid_value') };\n    if (spec.readonly)"),
  M('k2', 'a read-only key is written', R, "if (spec.readonly) return { err: this.fail('read_only') };", ""),
  M('k3', 'a read-only key is refused as forbidden', R, "if (spec.readonly) return { err: this.fail('read_only') };", "if (spec.readonly) return { err: this.fail('forbidden') };"),
  M('k4', 'a key is written by a caller who does not hold its writers', R, "if (!this.holds(held, spec.write)) {", "if (false) {"),
  M('k5', 'an assigned user who does not hold the connection is told forbidden', R, "if (spec.write.includes('assigned_user_connected') && held.has('assigned_user')) return { err: this.fail('not_connected') };", ""),
  M('k6', 'anyone who is assigned is told not_connected', R, "if (spec.write.includes('assigned_user_connected') && held.has('assigned_user')) return", "if (held.has('assigned_user')) return"),
  M('k7', 'a secret is written through a change set', R, "if (spec.secret) return { err: this.fail('use_secret_operation') };", ""),
  M('k8', 'a value is not checked', R, "return invalidValue(spec, change.value) ? this.fail('invalid_value') : null;", "return null;"),
  M('k9', 'a reset is checked as a value', R, "if (change.reset === true) return null;\n    return invalidValue", "return invalidValue"),
  M('k10', 'a key a device does not advertise is written', R, "return this.availability(spec, subject) === 'unsupported' ? this.fail('unsupported') : null;", "return null;"),
  M('k11', 'an unsupported key is refused as invalid', R, "return this.availability(spec, subject) === 'unsupported' ? this.fail('unsupported') : null;", "return this.availability(spec, subject) === 'unsupported' ? this.fail('invalid_value') : null;"),
  M('k12', 'an enumeration accepts any string', R, "if (spec.type === 'enum') return spec.values.includes(v) ? null : 'not one of the values';", "if (spec.type === 'enum') return typeof v === 'string' ? null : 'not one of the values';"),
  M('k13', 'a boolean accepts anything', R, "if (spec.type === 'bool') return typeof v === 'boolean' ? null : 'not a boolean';", "if (spec.type === 'bool') return null;"),
  M('k14', 'an integer may be a fraction', R, "if (!Number.isInteger(v)) return 'not an integer';", "if (typeof v !== 'number') return 'not an integer';"),
  M('k15', 'an integer may be below its minimum', R, "if (spec.min !== undefined && v < spec.min) return 'below the minimum';", ""),
  M('k16', 'an integer may be above its maximum', R, "if (spec.max !== undefined && v > spec.max) return 'above the maximum';", ""),
  M('k17', 'the minimum of an integer is exclusive', R, "if (spec.min !== undefined && v < spec.min) return 'below the minimum';", "if (spec.min !== undefined && v <= spec.min) return 'below the minimum';"),
  M('k18', 'the maximum of an integer is exclusive', R, "if (spec.max !== undefined && v > spec.max) return 'above the maximum';", "if (spec.max !== undefined && v >= spec.max) return 'above the maximum';"),
  M('k19', 'a string may be a number', R, "if (typeof v !== 'string') return 'not a string';", ""),
  M('k20', 'a string may be too short', R, "if (spec.min !== undefined && v.length < spec.min) return 'too short';", ""),
  M('k21', 'a string may be too long', R, "if (spec.max !== undefined && v.length > spec.max) return 'too long';", ""),
  M('k22', 'the longest string is one short', R, "if (spec.max !== undefined && v.length > spec.max) return 'too long';", "if (spec.max !== undefined && v.length >= spec.max) return 'too long';"),
  M('k23', 'a string may not match its pattern', R, "if (spec.pattern && !new RegExp(spec.pattern).test(v)) return 'does not match the pattern';", ""),
  M('k24', 'a confirmation is needed when nothing changes', R, "if (before === after) return false;", ""),
  M('k25', 'a fall is not a decrease', R, "if (spec.confirm === 'decrease') return after < before;", "if (spec.confirm === 'decrease') return after > before;"),
  M('k26', 'a switch on is a switch off', R, "if (spec.confirm === 'to_false') return after === false;", "if (spec.confirm === 'to_false') return after === true;"),
  M('k27', 'an always-confirmed key is never confirmed', R, "if (spec.confirm === 'always') return true;", ""),
  M('k28', 'a device key may be written directly', R, "export const NO_PREVIEW_FOR = (spec) => spec.device || spec.confirm !== 'never';", "export const NO_PREVIEW_FOR = (spec) => spec.confirm !== 'never';"),
  M('k29', 'a key that needs confirmation may be written directly', R, "export const NO_PREVIEW_FOR = (spec) => spec.device || spec.confirm !== 'never';", "export const NO_PREVIEW_FOR = (spec) => spec.device;"),
  // direct writes
  M('w1', 'a caller who may write nothing of the scope may try', R, "    if (!this.mayAttempt(o.s.held, scope)) return this.fail('forbidden');\n    const k = this.checkKey(actor, scope, subject, o.s.held, key);\n    if (k.err) return k.err;\n    const bad = this.checkValue(k.spec, body);", "    const k = this.checkKey(actor, scope, subject, o.s.held, key);\n    if (k.err) return k.err;\n    const bad = this.checkValue(k.spec, body);"),
  M('w2', 'a version is not compared', R, "if ((rec?.version ?? 0) !== body.expected_version) return this.fail('version_conflict');", ""),
  M('w3', 'a version is compared the wrong way', R, "if ((rec?.version ?? 0) !== body.expected_version) return this.fail('version_conflict');", "if ((rec?.version ?? 0) < body.expected_version) return this.fail('version_conflict');"),
  M('w4', 'a write is made when the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const written = this.put(", "    const written = this.put("),
  M('w5', 'a write is not audited', R, "const audit_id = this.writeAudit(actor, 'setting_changed', scope, subject, [key]);", "const audit_id = 'aud-0';"),
  M('w6', 'a write does not change the state of its subject', R, "    this.bump(scope, subject);\n    return this.ok(200, { key, scope, subject_id: subject, version: written.version,", "    return this.ok(200, { key, scope, subject_id: subject, version: written.version,"),
  M('w7', 'a reset is answered as an override', R, "source: body.reset === true ? 'default' : 'override', audit_id,", "source: 'override', audit_id,"),
  M('w8', 'a put does not raise the version', R, "removed: change.reset === true, version: (prev?.version ?? 0) + 1, acknowledged", "removed: change.reset === true, version: (prev?.version ?? 0), acknowledged"),
  M('w9', 'a put forgets what the device acknowledged', R, "removed: change.reset === true, version: (prev?.version ?? 0) + 1, acknowledged: prev?.acknowledged ?? null };", "removed: change.reset === true, version: (prev?.version ?? 0) + 1, acknowledged: null };"),
  M('w10', 'a put is not federated', R, "    this.emit(scope, subject, spec.key, { value: rec.value, ...(rec.removed ? { removed: true } : {}) }, basedOn);\n", ""),
  M('w11', 'a reset is federated as a plain put', R, "{ value: rec.value, ...(rec.removed ? { removed: true } : {}) }, basedOn);", "{ value: rec.value }, basedOn);"),
  M('w12', 'a reset is a put of nothing', R, "value: change.reset === true ? spec.default : change.value,", "value: change.reset === true ? undefined : change.value,"),
  M('w13', 'a reset is not marked', R, "removed: change.reset === true, version: (prev?.version ?? 0) + 1, acknowledged", "removed: false, version: (prev?.version ?? 0) + 1, acknowledged"),
  M('w14', 'an event names no subject', R, "data: { scope, subject_id: subject, key, ...data, based_on:", "data: { scope, key, ...data, based_on:"),
  M('w15', 'an event names the wrong entity', R, "const entity = `${scope}/${subject}/${key}`;\n    const stamp", "const entity = `${scope}/${key}`;\n    const stamp"),
  M('w16', 'a version conflict is a conflict of another kind', R, "return this.fail('version_conflict');\n    if (this.auditDown) return this.fail('unavailable');\n    const written", "return this.fail('preview_required');\n    if (this.auditDown) return this.fail('unavailable');\n    const written"),
  // secrets
  M('p1', 'a secret is provisioned by a caller who may write nothing', R, "    if (!this.mayWriteAny(o.s.held, scope)) return this.fail('forbidden');\n    const spec = specOf(scope, key);\n    if (!spec || !spec.secret)", "    const spec = specOf(scope, key);\n    if (!spec || !spec.secret)"),
  M('p2', 'a key that is not a secret is provisioned', R, "if (!spec || !spec.secret) return this.fail('field_not_allowed');", "if (!spec) return this.fail('field_not_allowed');"),
  M('p3', 'a secret is provisioned by anyone related to the subject', R, "    if (!this.holds(o.s.held, spec.write)) return this.fail('forbidden');\n    if (body.action === 'set' &&", "    if (body.action === 'set' &&"),
  M('p4', 'an empty secret is accepted', R, "|| body.value.length < 1 ||", "||"),
  M('p5', 'a secret may be longer than allowed', R, "|| body.value.length > MAX_SECRET_LENGTH))", "))"),
  M('p6', 'a clear may carry a value', R, "if (body.action === 'clear' && body.value !== undefined) return this.fail('invalid_value');", ""),
  M('p7', 'a secret is provisioned to a device that does not advertise it', R, "    const unsupported = this.checkSupported(spec, subject);\n    if (unsupported) return unsupported;\n    const prev = this.stored(scope, subject, key);", "    const prev = this.stored(scope, subject, key);"),
  M('p8', 'clearing a secret that is not set is audited', R, "if (body.action === 'clear' && !wasSet) return this.ok(200, { key, scope, subject_id: subject, state: 'unset', replaced: false, delivery: 'stored' });", ""),
  M('p9', 'a secret is provisioned when the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const set = body.action === 'set';", "    const set = body.action === 'set';"),
  M('p10', 'the federated state of a secret carries its value', R, "this.emit(scope, subject, key, set ? { value: { state: 'set', set_at: this.now } }", "this.emit(scope, subject, key, set ? { value: { state: 'set', set_at: this.now, value: body.value } }"),
  M('p11', 'the audit entry of a secret names its value', R, "out.audit_id = this.writeAudit(actor, 'secret_provisioned', scope, subject, [key]);", "out.audit_id = this.writeAudit(actor, 'secret_provisioned', scope, subject, [key], { note: body.value });"),
  M('p12', 'the job of a device secret carries its value', R, "keys: [key], state: 'queued', peer_id: this.instance, created_at: this.now }); }", "keys: [key], state: 'queued', peer_id: this.instance, created_at: this.now, value: body.value }); }"),
  M('p13', 'replacing a secret is not said', R, "replaced: set && wasSet,", "replaced: false,"),
  M('p14', 'clearing a secret is said to replace it', R, "replaced: set && wasSet,", "replaced: wasSet,"),
  M('p15', 'a device secret is stored, not queued', R, "delivery: spec.device ? 'queued' : 'stored' };", "delivery: 'stored' };"),
  M('p16', 'a cleared secret is not a removal', R, "const rec = { removed: !set, version", "const rec = { removed: false, version"),
  M('p17', 'a cleared secret is not federated as a removal', R, "{ value: { state: 'unset' }, removed: true });", "{ value: { state: 'unset' } });"),
  M('p18', 'a secret does not change its subject\'s state', R, "    out.audit_id = this.writeAudit(actor, 'secret_provisioned', scope, subject, [key]);\n    this.bump(scope, subject);", "    out.audit_id = this.writeAudit(actor, 'secret_provisioned', scope, subject, [key]);"),
  M('p19', 'a secret has no time when set', R, "...(set ? { set_at: this.now } : {}) };\n    this.store", "};\n    this.store"),
  // preview
  M('v1', 'a caller who may write nothing may preview', R, "    if (!this.mayAttempt(o.s.held, scope)) return this.fail('forbidden');\n    const list = body.changes;", "    const list = body.changes;"),
  M('v2', 'an empty change set is previewed', R, "if (!Array.isArray(list) || list.length < 1) return this.fail('invalid_value');", ""),
  M('v3', 'a change set may name a key twice', R, "if (new Set(list.map((c) => c.key)).size !== list.length) return this.fail('invalid_value');", ""),
  M('v4', 'a change that is not allowed is skipped', R, "      const k = this.checkKey(actor, scope, subject, o.s.held, change.key);\n      if (k.err) return k.err;\n      const bad = this.checkValue(k.spec, change);", "      const k = this.checkKey(actor, scope, subject, o.s.held, change.key);\n      if (k.err) continue;\n      const bad = this.checkValue(k.spec, change);"),
  M('v5', 'an unchanged value is a change', R, "effect: before === after && !resend ? 'unchanged' : change.reset === true ? 'reset' : 'set',", "effect: change.reset === true ? 'reset' : 'set',"),
  M('v6', 'a reset is previewed as a set', R, "effect: before === after && !resend ? 'unchanged' : change.reset === true ? 'reset' : 'set',", "effect: before === after && !resend ? 'unchanged' : 'set',"),
  M('v7', 'a preview shows the wrong value before', R, "const before = this.effective(k.spec, subject);", "const before = k.spec.default;"),
  M('v8', 'a reset shows the value it replaces', R, "const after = change.reset === true ? k.spec.default : change.value;", "const after = change.reset === true ? before : change.value;"),
  M('v9', 'a preview does not say whether a change is confirmed', R, "requires_confirmation: needsConfirmation(k.spec, before, after), delivery:", "requires_confirmation: false, delivery:"),
  M('v10', 'a device change is shown as a Backend one', R, "delivery: k.spec.device ? 'device_job' : 'backend',", "delivery: 'backend',"),
  M('v11', 'a reset is not marked in the preview', R, "...(change.reset === true ? { reset: true } : {}),\n      });", "\n      });"),
  M('v12', 'a preview that needs confirmation has no token', R, "if (requires) p.confirm_token = `ct_${sha(`${id}|${actor}|${canon(changes)}`).slice(0, 32)}`;", ""),
  M('v13', 'a token does not depend on its preview', R, "p.confirm_token = `ct_${sha(`${id}|${actor}|${canon(changes)}`).slice(0, 32)}`;", "p.confirm_token = `ct_${sha(`${actor}|${canon(changes)}`).slice(0, 32)}`;"),
  M('v14', 'a token does not depend on its maker', R, "p.confirm_token = `ct_${sha(`${id}|${actor}|${canon(changes)}`).slice(0, 32)}`;", "p.confirm_token = `ct_${sha(`${id}|${canon(changes)}`).slice(0, 32)}`;"),
  M('v15', 'a token does not depend on the changes', R, "p.confirm_token = `ct_${sha(`${id}|${actor}|${canon(changes)}`).slice(0, 32)}`;", "p.confirm_token = `ct_${sha(`${id}|${actor}`).slice(0, 32)}`;"),
  M('v16', 'a preview lives twice as long', R, "expires_at: this.now + PREVIEW_TTL_S, changes, requires_confirmation: requires, consumed: false };", "expires_at: this.now + 2 * PREVIEW_TTL_S, changes, requires_confirmation: requires, consumed: false };"),
  M('v17', 'a preview does not record the revision', R, "const p = { id, actor, scope, subject, rev: this.revOf(scope, subject), expires_at: this.now + PREVIEW_TTL_S, changes,", "const p = { id, actor, scope, subject, rev: 0, expires_at: this.now + PREVIEW_TTL_S, changes,"),
  M('v18', 'a preview writes something', R, "    this.previews.set(id, p);\n    return this.ok(200, { preview_id: id, scope, subject_id: subject, subject_rev: p.rev,", "    this.previews.set(id, p);\n    this.bump(scope, subject);\n    return this.ok(200, { preview_id: id, scope, subject_id: subject, subject_rev: p.rev,"),
  M('v20', 'a preview may be made of what the caller may only try', R, "mayAttempt(held, scope) { return this.mayWriteAny(held, scope) || (scope === 'device' && held.has('assigned_user')); }", "mayAttempt(held, scope) { return this.mayWriteAny(held, scope) || held.has('assigned_user') || held.size > 0; }"),
  M('v21', 'an assigned user may not try at all', R, "mayAttempt(held, scope) { return this.mayWriteAny(held, scope) || (scope === 'device' && held.has('assigned_user')); }", "mayAttempt(held, scope) { return this.mayWriteAny(held, scope); }"),
  M('v22', 'writing anything of a scope needs no writer', R, "mayWriteAny(held, scope) { return forScope(scope).some((c) => this.holds(held, c.write)); }", "mayWriteAny(held, scope) { return forScope(scope).some((c) => this.holds(held, c.write) || this.holds(held, c.read)); }"),
  // apply
  M('a1', 'an apply needs no key', R, "if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');", ""),
  M('a2', 'an empty key is a key', R, "if (typeof idem !== 'string' || idem.length < 1) return this.fail('bad_request');", "if (typeof idem !== 'string') return this.fail('bad_request');"),
  M('a3', 'a preview is anyone\'s', R, "if (!p || p.actor !== actor) return this.fail('preview_not_found');", "if (!p) return this.fail('preview_not_found');"),
  M('a4', 'a preview that is not the caller\'s is forbidden', R, "if (!p || p.actor !== actor) return this.fail('preview_not_found');", "if (!p) return this.fail('preview_not_found');\n    if (p.actor !== actor) return this.fail('forbidden');"),
  M('a7', 'an apply does not check each key again', R, "      const k = this.checkKey(actor, p.scope, p.subject, o.s.held, c.key);\n      if (k.err) return k.err;\n      const unsupported = this.checkSupported(k.spec, p.subject);\n      if (unsupported) return unsupported;\n    }", "      const k = this.checkKey(actor, p.scope, p.subject, o.s.held, c.key);\n      if (k.err) return k.err;\n    }"),
  M('a8', 'an apply does not check the writers of each key again', R, "      const k = this.checkKey(actor, p.scope, p.subject, o.s.held, c.key);\n      if (k.err) return k.err;\n      const unsupported = this.checkSupported(k.spec, p.subject);", "      const k = { spec: specOf(p.scope, c.key) };\n      const unsupported = this.checkSupported(k.spec, p.subject);"),
  M('a9', 'a replay is not recognised', R, "if (seen) return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');", ""),
  M('a10', 'a key used for another preview is a replay', R, "if (seen) return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');", "if (seen) return this.ok(200, seen.body);"),
  M('a11', 'a key used for another preview is not a conflict', R, "if (seen) return seen.preview === previewId ? this.ok(200, seen.body) : this.fail('idempotency_conflict');", "if (seen && seen.preview === previewId) return this.ok(200, seen.body);"),
  M('a12', 'a key is shared by all accounts', R, "const seen = this.idem.get(`${actor}|${idem}`);", "const seen = this.idem.get(`|${idem}`);"),
  M('a13', 'a used preview is applied again', R, "if (p.consumed) return this.fail('preview_consumed');\n    if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope", "if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope"),
  M('a14', 'an expired preview is applied', R, "    if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope", "    if (this.revOf(p.scope"),
  M('a15', 'a preview is good at its expiry', R, "if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope", "if (this.now > p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope"),
  M('a16', 'a preview expires a second early', R, "if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope", "if (this.now + 1 >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf(p.scope"),
  M('a17', 'a stale preview is applied', R, "if (this.revOf(p.scope, p.subject) !== p.rev) return this.fail('stale_preview');", ""),
  M('a18', 'a stale preview is told it expired', R, "if (this.revOf(p.scope, p.subject) !== p.rev) return this.fail('stale_preview');", "if (this.revOf(p.scope, p.subject) !== p.rev) return this.fail('preview_expired');"),
  M('a19', 'a preview that needs confirmation is applied without it', R, "      if (token === undefined) return this.fail('confirmation_required');\n      if (token !== p.confirm_token) return this.fail('confirmation_invalid');\n    }\n    const changed", "    }\n    const changed"),
  M('a20', 'a missing token is told invalid', R, "if (token === undefined) return this.fail('confirmation_required');", ""),
  M('a21', 'any token will do', R, "      if (token !== p.confirm_token) return this.fail('confirmation_invalid');\n    }\n    const changed", "    }\n    const changed"),
  M('a22', 'confirmation is asked of every preview', R, "    if (p.requires_confirmation) {\n      if (token === undefined)", "    if (true) {\n      if (token === undefined)"),
  M('a23', 'an apply is made when the audit is down', R, "if (changed.length > 0 && this.auditDown) return this.fail('unavailable');", ""),
  M('a24', 'an apply that changes nothing needs the audit', R, "if (changed.length > 0 && this.auditDown) return this.fail('unavailable');", "if (this.auditDown) return this.fail('unavailable');"),
  M('a25', 'an unchanged change is applied', R, "if (c.effect === 'unchanged') { results.push({ key: c.key, result: 'unchanged' }); continue; }", ""),
  M('a26', 'a device change is answered applied', R, "results.push({ key: c.key, result: 'queued', job_id: job.id, peer_id: this.instance, version: rec.version });", "results.push({ key: c.key, result: 'applied', job_id: job.id, peer_id: this.instance, version: rec.version });"),
  M('a27', 'a device change makes no job', R, "        this.jobs.push(job);\n        results.push({ key: c.key, result: 'queued'", "        results.push({ key: c.key, result: 'queued'"),
  M('a28', 'a Backend change is answered queued', R, "} else results.push({ key: c.key, result: 'applied', version: rec.version });", "} else results.push({ key: c.key, result: 'queued', version: rec.version });"),
  M('a29', 'an apply is not audited', R, "audit_id = this.writeAudit(actor, 'changes_applied', p.scope, p.subject, changed.map((c) => c.key), { preview_id: p.id });", "audit_id = 'aud-0';"),
  M('a30', 'an apply audits every key, changed or not', R, "changed.map((c) => c.key), { preview_id: p.id });", "p.changes.map((c) => c.key), { preview_id: p.id });"),
  M('a31', 'an audit entry does not name its preview', R, "changed.map((c) => c.key), { preview_id: p.id });", "changed.map((c) => c.key));"),
  M('a32', 'an apply does not change the state of its subject', R, "      audit_id = this.writeAudit(actor, 'changes_applied', p.scope, p.subject, changed.map((c) => c.key), { preview_id: p.id });\n      this.bump(p.scope, p.subject);", "      audit_id = this.writeAudit(actor, 'changes_applied', p.scope, p.subject, changed.map((c) => c.key), { preview_id: p.id });"),
  M('a33', 'a used preview is not marked', R, "    p.consumed = true;\n    const body = { preview_id: p.id,", "    const body = { preview_id: p.id,"),
  M('a34', 'a replay is not remembered', R, "    this.idem.set(`${actor}|${idem}`, { preview: previewId, body });", ""),
  M('a35', 'the answer of an apply names the wrong revision', R, "subject_rev: this.revOf(p.scope, p.subject), results };", "subject_rev: p.rev, results };"),
  M('a36', 'an apply of a reset puts the old value', R, "const rec = this.put(p.scope, p.subject, spec, c.reset === true ? { reset: true } : { value: c.after });", "const rec = this.put(p.scope, p.subject, spec, { value: c.after });"),
  M('a37', 'an apply writes what the caller sends now', R, "{ reset: true } : { value: c.after });", "{ reset: true } : { value: c.before });"),
  M('a38', 'what a device acknowledges does not change its state', R, "    rec.acknowledged = rec.value;\n    this.bump('device', deviceId);", "    rec.acknowledged = rec.value;"),
  M('a39', 'a device acknowledges nothing', R, "    rec.acknowledged = rec.value;\n    this.bump", "    this.bump"),
  // invitations
  M('i1', 'an invitation of an unknown kind is accepted', R, "if (!(body.kind in INVITATION_KINDS)) return this.fail('invalid_value');", ""),
  M('i2', 'an invitation to the wrong Deployment is made', R, "return subject === this.id ? { ok: true, mayInvite: this.isAdmin(actor) } : { ok: false };", "return { ok: true, mayInvite: this.isAdmin(actor) };"),
  M('i3', 'anyone may invite into the Deployment', R, "{ ok: true, mayInvite: this.isAdmin(actor) }", "{ ok: true, mayInvite: true }"),
  M('i4', 'an Instance Admin who does not own a fleet invites into it', R, "return { ok: true, mayInvite: this.owns(actor, subject) };", "return { ok: true, mayInvite: this.owns(actor, subject) || this.isAdmin(actor) };"),
  M('i5', 'a member of a fleet invites into it', R, "return { ok: true, mayInvite: this.owns(actor, subject) };", "return { ok: true, mayInvite: this.owns(actor, subject) || this.isMember(actor, subject) };"),
  M('i6', 'an outsider is told forbidden', R, "if (!f || !(this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor))) return { ok: false };", "if (!f) return { ok: false };"),
  M('i7', 'a role other than the kind\'s is granted', R, "if (body.role !== INVITATION_KINDS[body.kind]) return this.fail('role_not_grantable');", ""),
  M('i8', 'the Instance Admin role is the kind\'s of a deployment invitation', R, "export const INVITATION_KINDS = { deployment_account: 'device_user',", "export const INVITATION_KINDS = { deployment_account: 'instance_admin',"),
  M('i9', 'a co-owner is invited whether or not they are enabled', R, "if (body.kind === 'co_owner' && !this.features.co_owners) return this.fail('not_enabled', REASONS.co_owners);", ""),
  M('i10', 'an invitation to a new account may name an existing one', R, "if (body.kind === 'deployment_account' && this.users[body.invitee]) return this.fail('already_member');", ""),
  M('i11', 'an account that does not exist is invited as a co-owner', R, "if (!newPerson && (!u || u.disabled === true)) return this.fail('invalid_value');", "if (!newPerson && u?.disabled === true) return this.fail('invalid_value');"),
  M('i12', 'a disabled account is invited into a fleet', R, "if (!newPerson && (!u || u.disabled === true)) return this.fail('invalid_value');", "if (!newPerson && !u) return this.fail('invalid_value');"),
  M('i13', 'an owner is invited as a member', R, "if (!newPerson && (this.owns(body.invitee, body.subject_id) || (body.kind === 'fleet_membership' && this.isMember(body.invitee, body.subject_id)))) return this.fail('already_member');", "if (!newPerson && (body.kind === 'fleet_membership' && this.isMember(body.invitee, body.subject_id))) return this.fail('already_member');"),
  M('i14', 'a member is invited as a member again', R, "(body.kind === 'fleet_membership' && this.isMember(body.invitee, body.subject_id)))) return this.fail('already_member');", "false)) return this.fail('already_member');"),
  M('i15', 'two invitations of one kind to one account are pending', R, "i.state === 'pending' && i.kind === body.kind && i.subject_id === body.subject_id && i.invitee === body.invitee)) return this.fail('invitation_state');", "false)) return this.fail('invitation_state');"),
  M('i16', 'an invitation of another kind blocks a new one', R, "i.state === 'pending' && i.kind === body.kind && i.subject_id", "i.state === 'pending' && i.subject_id"),
  M('i17', 'an invitation of another fleet blocks a new one', R, "i.kind === body.kind && i.subject_id === body.subject_id && i.invitee === body.invitee)) return", "i.kind === body.kind && i.invitee === body.invitee)) return"),
  M('i18', 'a finished invitation blocks a new one', R, "[...this.invitations.values()].some((i) => i.state === 'pending' &&", "[...this.invitations.values()].some((i) => true &&"),
  M('i19', 'an invitation is made when the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const inv = { id: this.next('inv')", "    const inv = { id: this.next('inv')"),
  M('i20', 'an invitation never expires', R, "expires_at: this.now + INVITATION_TTL_S };\n    this.invitations.set", "expires_at: this.now + 1e12 };\n    this.invitations.set"),
  M('i21', 'an invitation is not audited', R, "inv.audit_id = this.writeAudit(actor, 'invitation_created', body.kind === 'deployment_account' ? 'deployment' : 'fleet', body.subject_id, [], { target_id: inv.id });", "inv.audit_id = 'aud-0';"),
  M('i22', 'a deployment invitation is audited as a fleet\'s', R, "inv.audit_id = this.writeAudit(actor, 'invitation_created', body.kind === 'deployment_account' ? 'deployment' : 'fleet',", "inv.audit_id = this.writeAudit(actor, 'invitation_created', 'fleet',"),
  M('i23', 'anyone lists the invitations of a subject', R, "    if (!st.mayInvite) return this.fail('forbidden');\n    return this.ok(200, { invitations:", "    return this.ok(200, { invitations:"),
  M('i24', 'a list of invitations names every subject\'s', R, ".filter((i) => i.subject_id === subject).map((i) => ({ ...i })) });", ".map((i) => ({ ...i })) });"),
  M('i25', 'anyone accepts an invitation', R, "if (!inv || inv.invitee !== actor) return this.fail('not_found');", "if (!inv) return this.fail('not_found');"),
  M('i26', 'an invitation is accepted twice', R, "if (inv.state !== 'pending') return this.fail('invitation_state');\n    if (this.now >= inv.expires_at)", "if (this.now >= inv.expires_at)"),
  M('i27', 'an expired invitation is accepted', R, "if (this.now >= inv.expires_at) { inv.state = 'expired'; return this.fail('invitation_state'); }", ""),
  M('i28', 'an invitation is good at its expiry', R, "if (this.now >= inv.expires_at) { inv.state = 'expired'; return this.fail('invitation_state'); }", "if (this.now > inv.expires_at) { inv.state = 'expired'; return this.fail('invitation_state'); }"),
  M('i29', 'an expired invitation is not marked', R, "{ inv.state = 'expired'; return this.fail('invitation_state'); }", "{ return this.fail('invitation_state'); }"),
  M('i30', 'an invitation is accepted when the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    const f = this.fleets[inv.subject_id];", "    const f = this.fleets[inv.subject_id];"),
  M('i31', 'a co-owner joins as a member', R, "if (inv.kind === 'co_owner') f.owners.push(actor); else f.members.push(actor);", "f.members.push(actor);"),
  M('i32', 'a member joins as an owner', R, "if (inv.kind === 'co_owner') f.owners.push(actor); else f.members.push(actor);", "f.owners.push(actor);"),
  M('i33', 'an acceptance is not marked', R, "    inv.state = 'accepted';", ""),
  M('i34', 'an acceptance does not change the state of the fleet', R, "    inv.state = 'accepted';\n    this.bump('fleet', inv.subject_id);", "    inv.state = 'accepted';"),
  M('i35', 'an acceptance is not audited', R, "this.writeAudit(actor, 'invitation_accepted', 'fleet', inv.subject_id, [], { target_id: inv.id });", ""),
  M('i36', 'anyone revokes an invitation', R, "    if (!st.mayInvite) return this.fail('forbidden');\n    if (inv.state !== 'pending') return this.fail('invitation_state');\n    if (this.auditDown) return this.fail('unavailable');\n    inv.state = 'revoked';", "    if (inv.state !== 'pending') return this.fail('invitation_state');\n    if (this.auditDown) return this.fail('unavailable');\n    inv.state = 'revoked';"),
  M('i37', 'a revoked invitation is revoked again', R, "    if (inv.state !== 'pending') return this.fail('invitation_state');\n    if (this.auditDown) return this.fail('unavailable');\n    inv.state = 'revoked';", "    if (this.auditDown) return this.fail('unavailable');\n    inv.state = 'revoked';"),
  M('i38', 'an invitation is revoked when the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    inv.state = 'revoked';", "    inv.state = 'revoked';"),
  M('i39', 'a revocation is not marked', R, "    inv.state = 'revoked';", ""),
  M('i40', 'a revocation is not audited', R, "this.writeAudit(actor, 'invitation_revoked', inv.kind === 'deployment_account' ? 'deployment' : 'fleet', inv.subject_id, [], { target_id: inv.id });", ""),
  M('i41', 'an unknown invitation is forbidden', R, "    const inv = this.invitations.get(id);\n    if (!inv) return this.fail('not_found');\n    const st", "    const inv = this.invitations.get(id);\n    if (!inv) return this.fail('forbidden');\n    const st"),
  M('i42', 'an outsider is told the invitation is forbidden', R, "    const st = this.inviteStanding(actor, inv.kind, inv.subject_id);\n    if (!st.ok) return this.fail('not_found');\n    if (!st.mayInvite) return this.fail('forbidden');\n    if (inv.state !== 'pending')", "    const st = this.inviteStanding(actor, inv.kind, inv.subject_id);\n    if (!st.mayInvite) return this.fail('forbidden');\n    if (inv.state !== 'pending')"),
  // owner operations
  M('a6', 'an apply does not check the relation again', R, "    const o = this.open(actor, p.scope, p.subject);\n    if (o.err) return o.err;\n    for (const c of p.changes) {", "    const o = { s: this.standing(actor, p.scope, p.subject) };\n    for (const c of p.changes) {"),
  M('n19', 'a preview of another fleet is accepted', R, "|| p.subject !== fleetId || canon(p.args) !== canon(args)) return this.fail('preview_not_found');", "|| canon(p.args) !== canon(args)) return this.fail('preview_not_found');"),
  M('n22', 'a preview of another account is accepted', R, "if (!p || p.actor !== actor || p.subject !== fleetId", "if (!p || p.subject !== fleetId"),
  M('n1', 'a member removes an owner', R, "      if (!owner) return { err: this.fail('forbidden') };\n      if (!this.features.co_owners)", "      if (!this.features.co_owners)"),
  M('n2', 'an owner is removed when co-owners are not enabled', R, "      if (!this.features.co_owners) return { err: this.fail('not_enabled', REASONS.co_owners) };", ""),
  M('n3', 'someone who is not an owner is removed', R, "      if (!f.owners.includes(args.user_id)) return { err: this.fail('invalid_value') };", ""),
  M('n4', 'the last owner is removed', R, "      if (f.owners.length === 1) return { err: this.fail('last_owner') };", ""),
  M('n5', 'a fleet with two owners cannot lose one', R, "      if (f.owners.length === 1) return { err: this.fail('last_owner') };", "      if (f.owners.length <= 2) return { err: this.fail('last_owner') };"),
  M('n6', 'the last owner is refused before the authorization', R, "    const owner = this.owns(actor, fleetId);\n    if (op === 'remove') {", "    const owner = this.owns(actor, fleetId);\n    if (op === 'remove' && f.owners.length === 1) return { err: this.fail('last_owner') };\n    if (op === 'remove') {"),
  M('n7', 'a removal leaves the owner it was meant to remove', R, "return { owners: f.owners.filter((u) => u !== args.user_id), action: 'owner_removed' };", "return { owners: f.owners, action: 'owner_removed' };"),
  M('n8', 'a member transfers a fleet', R, "    if (!owner && !this.isAdmin(actor)) return { err: this.fail('forbidden') };\n    if (args.to_user_id", "    if (args.to_user_id"),
  M('n9', 'any Instance Admin gives themselves a fleet', R, "if (args.to_user_id === actor && !owner) return { err: this.fail('self_grant') };", ""),
  M('n10', 'an owner is refused as the new owner', R, "if (args.to_user_id === actor && !owner) return", "if (args.to_user_id === actor) return"),
  M('n11', 'a disabled account becomes an owner', R, "if (!to || to.disabled === true || f.owners.includes(args.to_user_id)) return { err: this.fail('invalid_value') };", "if (!to || f.owners.includes(args.to_user_id)) return { err: this.fail('invalid_value') };"),
  M('n12', 'an account that does not exist becomes an owner', R, "if (!to || to.disabled === true || f.owners.includes(args.to_user_id)) return", "if (to?.disabled === true || f.owners.includes(args.to_user_id)) return"),
  M('n13', 'an owner is made an owner again', R, "if (!to || to.disabled === true || f.owners.includes(args.to_user_id)) return", "if (!to || to.disabled === true) return"),
  M('n14', 'someone who is not an owner is replaced', R, "if (!f.owners.includes(args.from_user_id)) return { err: this.fail('invalid_value') };", ""),
  M('n15', 'a transfer keeps the owner it replaces', R, "return { owners: [...f.owners.filter((u) => u !== args.from_user_id), args.to_user_id], action: 'ownership_transferred' };", "return { owners: [...f.owners, args.to_user_id], action: 'ownership_transferred' };"),
  M('n16', 'an outsider is told an owner operation is forbidden', R, "if (!f || !(this.owns(actor, fleetId) || this.isMember(actor, fleetId) || this.isAdmin(actor))) return { err: this.fail('not_found') };", "if (!f) return { err: this.fail('not_found') };"),
  M('n17', 'a preview of an owner operation is not previewed', R, "    if (body.dry_run === true) {", "    if (body.dry_run === true && false) {"),
  M('n18', 'an owner operation needs no preview', R, "    if (body.preview_id === undefined) return this.fail('preview_required');", ""),
  M('n24', 'an owner preview is used twice', R, "    if (p.consumed) return this.fail('preview_consumed');\n    if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf('fleet', fleetId)", "    if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf('fleet', fleetId)"),
  M('n25', 'an expired owner preview is used', R, "    if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf('fleet', fleetId)", "    if (this.revOf('fleet', fleetId)"),
  M('n26', 'an owner preview is good at its expiry', R, "    if (this.now >= p.expires_at) return this.fail('preview_expired');\n    if (this.revOf('fleet', fleetId)", "    if (this.now > p.expires_at) return this.fail('preview_expired');\n    if (this.revOf('fleet', fleetId)"),
  M('n27', 'a stale owner preview is used', R, "    if (this.revOf('fleet', fleetId) !== p.rev) return this.fail('stale_preview');", ""),
  M('n28', 'an owner operation needs no confirmation', R, "    if (body.confirm_token === undefined) return this.fail('confirmation_required');\n    if (body.confirm_token !== p.confirm_token) return this.fail('confirmation_invalid');", ""),
  M('n29', 'an owner operation takes any token', R, "    if (body.confirm_token !== p.confirm_token) return this.fail('confirmation_invalid');", ""),
  M('n30', 'a missing token for an owner operation is told invalid', R, "    if (body.confirm_token === undefined) return this.fail('confirmation_required');\n    if (body.confirm_token !== p.confirm_token)", "    if (body.confirm_token !== p.confirm_token)"),
  M('n31', 'an owner operation is made when the audit is down', R, "    if (this.auditDown) return this.fail('unavailable');\n    this.fleets[fleetId].owners = plan.owners;", "    this.fleets[fleetId].owners = plan.owners;"),
  M('n32', 'an owner operation is not marked used', R, "    this.fleets[fleetId].owners = plan.owners;\n    p.consumed = true;", "    this.fleets[fleetId].owners = plan.owners;"),
  M('n33', 'an owner operation does not change the state of the fleet', R, "    p.consumed = true;\n    this.bump('fleet', fleetId);\n    const audit_id", "    p.consumed = true;\n    const audit_id"),
  M('n34', 'an owner operation is not audited', R, "const audit_id = this.writeAudit(actor, plan.action, 'fleet', fleetId, [], { target_id: op === 'remove' ? args.user_id : args.to_user_id });", "const audit_id = 'aud-0';"),
  M('n35', 'an owner operation audits the wrong target', R, "{ target_id: op === 'remove' ? args.user_id : args.to_user_id });", "{ target_id: op === 'remove' ? args.user_id : args.from_user_id });"),
  M('n37', 'an owner preview shows the owners after as before', R, "owners_before: [...this.fleets[fleetId].owners], owners_after: plan.owners,", "owners_before: plan.owners, owners_after: plan.owners,"),
  M('n38', 'an owner token does not depend on its arguments', R, "p.confirm_token = `ct_${sha(`${id}|${actor}|${op}|${canon(args)}`).slice(0, 32)}`;", "p.confirm_token = `ct_${sha(`${id}|${actor}`).slice(0, 32)}`;"),
  M('n39', 'an owner preview does not record the revision', R, "scope: 'fleet', subject: fleetId, rev: this.revOf('fleet', fleetId), expires_at:", "scope: 'fleet', subject: fleetId, rev: 0, expires_at:"),
  M('n40', 'an owner operation answers no owners', R, "return this.ok(200, { fleet_id: fleetId, owners: [...plan.owners], audit_id,", "return this.ok(200, { fleet_id: fleetId, owners: [], audit_id,"),
  // audit
  M('s22', 'a disabled account keeps its session', R, "session(actor) { return this.users[actor] && this.users[actor].disabled !== true ? actor : null; }", "session(actor) { return this.users[actor] ? actor : null; }"),
  M('s23', 'an account the Backend does not know has a session', R, "session(actor) { return this.users[actor] && this.users[actor].disabled !== true ? actor : null; }", "session(actor) { return actor && !(this.users[actor]?.disabled === true) ? actor : null; }"),
  M('o5', 'a request with no session is looked up before it is refused', R, "    if (!this.session(actor)) return { err: this.fail('unauthenticated') };\n    const s = this.standing(actor, scope, subject);", "    const s = this.standing(actor, scope, subject);"),
  M('n20', 'a preview of an owner operation is not tied to its arguments', R, "|| p.subject !== fleetId || canon(p.args) !== canon(args)) return this.fail('preview_not_found');", "|| p.subject !== fleetId) return this.fail('preview_not_found');"),
  M('d4', 'an owner of any fleet reads every fleet\'s audit entries', R, "return this.owns(actor, e.fleet_id) ||", "return this.ownedFleets(actor).length > 0 ||"),
  M('pr1', 'a received put does not change the state of its subject', R, "    this.bump(scope, subject);\n    return { received: true, conflict, applied: wins };", "    return { received: true, conflict, applied: wins };"),
  M('pr2', 'a conflict is not recorded', R, "      this.writeAudit(stampOf(ev.stamp).origin, 'setting_conflict', scope, subject, [key], { stamp: ev.stamp, applied_stamp: held });\n", ""),
  M('pr3', 'a put based on exactly what is held is a conflict', R, "compareStamps(ev.data.based_on, held) < 0)) {", "compareStamps(ev.data.based_on, held) <= 0)) {"),
  M('pr4', 'a put based on nothing is no conflict', R, "(ev.data.based_on === null || compareStamps(ev.data.based_on, held) < 0)", "(compareStamps(ev.data.based_on ?? '0@', held) < 0 && ev.data.based_on !== null)"),
  M('pr5', 'the earlier stamp wins', R, "const wins = held === undefined || compareStamps(ev.stamp, held) > 0;", "const wins = held === undefined || compareStamps(ev.stamp, held) < 0;"),
  M('pr6', 'a put received twice is applied twice', R, "if (this.seenStamps.has(ev.stamp) || stampOf(ev.stamp).origin === this.instance) return { received: false };", "if (stampOf(ev.stamp).origin === this.instance) return { received: false };"),
  M('pr7', 'a peer receives its own put', R, "if (this.seenStamps.has(ev.stamp) || stampOf(ev.stamp).origin === this.instance) return { received: false };", "if (this.seenStamps.has(ev.stamp)) return { received: false };"),
  M('pr8', 'a receiver does not move its counter', R, "    this.lamport = Math.max(this.lamport, stampOf(ev.stamp).lamport);\n", ""),
  M('pr11', 'a put carries no base', R, "based_on: basedOn === undefined ? this.applied.get(entity) ?? null : basedOn } });", "based_on: null } });"),
  M('pr13', 'a peer does not remember the stamp of its own put', R, "    this.applied.set(entity, stamp);\n  }\n  /** A put received", "  }\n  /** A put received"),
  M('pr14', 'a put that loses still overwrites the value', R, "    if (wins) {\n      const prev", "    if (true) {\n      const prev"),
  M('pr15', 'a received put does not keep the winner\'s stamp', R, "      this.applied.set(ev.entity, ev.stamp);\n    }\n    this.bump", "    }\n    this.bump"),
  M('jb1', 'a peer that does not own a job delivers it', R, "if (!job || job.peer_id !== this.instance) return { delivered: false, reason: 'not_owner' };", "if (!job) return { delivered: false, reason: 'not_owner' };"),
  M('jb2', 'a job is delivered without a connection', R, "    if (this.devices[job.subject_id].connection_peer !== this.instance) return { delivered: false, reason: 'no_connection' };\n", ""),
  M('jb3', 'a job is delivered twice', R, "    if (job.state !== 'queued') return { delivered: false, reason: 'already_sent' };\n", ""),
  M('jb4', 'a job has no owner', R, "state: 'queued', version: rec.version, peer_id: this.instance, created_at: this.now };", "state: 'queued', version: rec.version, created_at: this.now };"),
  M('jb5', 'a queued answer names another peer', R, "peer_id: this.instance, version: rec.version });", "peer_id: 'peer-a', version: rec.version });"),
  M('jb6', 'a secret job has no owner', R, "out.peer_id = this.instance; this.jobs.push({ id: out.job_id, scope, subject_id: subject, keys: [key], state: 'queued', peer_id: this.instance, created_at: this.now }); }", "this.jobs.push({ id: out.job_id, scope, subject_id: subject, keys: [key], state: 'queued', created_at: this.now }); }"),
  M('jb7', 'a delivery does not mark the job', R, "    job.state = 'sent';\n", ""),
  M('xp1', 'a delivery refusal nobody asserts passes', V, "for (const r of ['not_owner', 'no_connection', 'already_sent', 'expired']) if (!seen.reasons.has(r)) fail(", "for (const r of []) if (!seen.reasons.has(r)) fail("),
  M('xp2', 'a conflict nobody asserts passes', V, "if (!caseText.includes('setting_conflict')) fail(", "if (false) fail("),
  M('xp3', 'a wrong delivery passes', V, "else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);\n        else if (got.reason)", "else if (false) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`);\n        else if (got.reason)"),
  M('xp4', 'a wrong sync passes', V, "if (st.expect && !subset(st.expect, sync)) errors.push(", "if (false) errors.push("),
  M('sc1', 'the settings keep a clock of their own that a received put does not move', R, "const stamp = `${++this.lamport}@${this.instance}:${++this.seq}`;", "const stamp = `${++this.seq}@${this.instance}:${this.seq}`;"),
  M('sc2', 'the stamp does not count the sequence of the events of the origin', R, "const stamp = `${++this.lamport}@${this.instance}:${++this.seq}`;", "const stamp = `${++this.lamport}@${this.instance}:${(++this.seq, 1)}`;"),
  M('sc3', 'the order of two stamps ignores the sequence', R, "export const compareStamps = (a, b) => cmpStamp(stampOf(a), stampOf(b));", "export const compareStamps = (a, b) => cmpStamp({ ...stampOf(a), origin_seq: 0 }, { ...stampOf(b), origin_seq: 0 });"),
  M('sc4', 'the order of two stamps ignores the origin', R, "export const compareStamps = (a, b) => cmpStamp(stampOf(a), stampOf(b));", "export const compareStamps = (a, b) => cmpStamp({ ...stampOf(a), origin: '' }, { ...stampOf(b), origin: '' });"),
  M('sc5', 'a stamp that is not a federation stamp is read', R, "const m = /^(\\d+)@([A-Za-z0-9_-]+):(\\d+)$/.exec(s);", "const m = /^(\\d+)@([A-Za-z0-9_-]+):?(\\d*)$/.exec(s);"),
  M('jx1', 'a job never expires', R, "this.now >= job.created_at + JOB_TTL_S) {", "false) {"),
  M('jx2', 'a job expires a second late', R, "this.now >= job.created_at + JOB_TTL_S) {", "this.now > job.created_at + JOB_TTL_S) {"),
  M('jx3', 'an expiry is not audited', R, "        this.writeAudit(this.instance, 'job_expired', job.scope, job.subject_id, job.keys, { target_id: job.id });\n", ""),
  M('jx4', 'a job that was sent expires', R, "job.peer_id === this.instance && job.state === 'queued' && this.now", "job.peer_id === this.instance && this.now"),
  M('jx5', 'an expired job is delivered', R, "    if (job.state === 'expired') return { delivered: false, reason: 'expired' };\n", ""),
  M('jx6', 'a delivery does not look at the expiry', R, "    this.sweepJobs();\n    if (job.state", "    if (job.state"),
  M('jx7', 'a value whose job expired is no change', R, "effect: before === after && !resend ? 'unchanged' : change.reset === true ? 'reset' : 'set',", "effect: before === after ? 'unchanged' : change.reset === true ? 'reset' : 'set',"),
  M('jx8', 'the lifetime of a job is another number', R, "export const JOB_TTL_S = 604800;", "export const JOB_TTL_S = 86400;"),
  M('jx9', 'the read of a key does not show its job', R, "      if (job) out.job = { id: job.id, peer_id: job.peer_id, state: job.state };\n", ""),
  M('jx10', 'a job has no creation time', R, "keys: [c.key], state: 'queued', version: rec.version, peer_id: this.instance, created_at: this.now };", "keys: [c.key], state: 'queued', version: rec.version, peer_id: this.instance, created_at: 0 };"),
  M('xs1', 'a wrong sweep passes', V, "else if (!subset(st.expect, got)) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`); break; }", "else if (false) errors.push(`${where}: expected ${JSON.stringify(st.expect)}, got ${JSON.stringify(got)}`); break; }"),
  M('ad1', 'an Instance Admin reads one more fleet key', R, "C('fleet', 'alerts.default_level', 'enum', { values: ['info', 'warning', 'critical'], default: 'warning', read: OWN, write: OWN }),", "C('fleet', 'alerts.default_level', 'enum', { values: ['info', 'warning', 'critical'], default: 'warning', read: OWN_OR_ADM, write: OWN }),"),
  M('ad2', 'an Instance Admin does not read the owners of a fleet', R, "C('fleet', 'fleet.owners', 'string', { default: '', read: OWN_OR_ADM, readonly: true, cls: 'status' }),", "C('fleet', 'fleet.owners', 'string', { default: '', read: OWN, readonly: true, cls: 'status' }),"),
  M('ad3', 'an Instance Admin does not read the sharing state of a fleet', R, "default: false, read: OWN_OR_ADM, write: OWN, confirm: 'always' }", "default: false, read: OWN, write: OWN, confirm: 'always' }"),
  M('ad5', 'an Instance Admin holds nothing toward a fleet it does not own', R, "      if (this.isAdmin(actor)) held.add('instance_admin');\n    } else if (scope === 'deployment') {", "    } else if (scope === 'deployment') {"),
  M('ad6', 'the owners of a fleet are not the owners', R, "return this.fleets[subject].owners.join(',');", "return this.fleets[subject].owners[0];"),
  M('ad7', 'an Instance Admin has no fleet in its capabilities', R, "if (this.owns(actor, f) || this.isAdmin(actor)) scopes.push({ scope: 'fleet', subject_id: f, read: true, write: this.owns(actor, f) });", "if (this.owns(actor, f)) scopes.push({ scope: 'fleet', subject_id: f, read: true, write: true });"),
  M('ad8', 'an Instance Admin may write a fleet in its capabilities', R, "read: true, write: this.owns(actor, f) });", "read: true, write: true });"),
  M('ad9', 'a Fleet Owner may not invite a person with no account', R, "const newPerson = !u && body.kind === 'fleet_membership';", "const newPerson = false;"),
  M('ad10', 'a Fleet Owner may invite a person with no account as a co-owner', R, "const newPerson = !u && body.kind === 'fleet_membership';", "const newPerson = !u;"),
  M('ad11', 'an owner\'s invitation of a new person grants an instance role', R, "export const INVITATION_KINDS = { deployment_account: 'device_user', fleet_membership: 'device_user',", "export const INVITATION_KINDS = { deployment_account: 'device_user', fleet_membership: 'instance_admin',"),
  M('ad12', 'a Fleet Owner may invite a person with no account into a fleet they do not own', R, "    if (!f || !(this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor))) return { ok: false };", "    if (!f) return { ok: false };"),
  M('xq1', 'a catalogue where an Instance Admin reads another fleet key passes', V, "if (c.scope === 'fleet' && c.read.includes('instance_admin') !== ['fleet.name', 'fleet.owners', 'sharing.observations'].includes(c.key)) bad.push(", "if (false) bad.push("),
  M('xq2', 'a catalogue where an Instance Admin writes a fleet key passes', V, "if (c.scope === 'fleet' && c.write.includes('instance_admin')) bad.push(", "if (false) bad.push("),
  M('xq3', 'a README that does not state an answer passes', V, "if (!readme.includes(d.question) || !readme.includes(`\"${d.answer}\"`)) fail(", "if (false) fail("),
  M('il1', 'there is no cap on pending invitations', R, "if (mine.filter((i) => i.state === 'pending' && this.now < i.expires_at).length >= pendingMax) return", "if (false) return"),
  M('il2', 'there is no cap on invitations in a day', R, "if (day.length >= dailyMax) return", "if (false) return"),
  M('il3', 'the caps count invitations to existing accounts too', R, "if (!this.users[body.invitee] && body.kind === 'fleet_membership') {\n      // the Deployment", "if (body.kind === 'fleet_membership') {\n      // the Deployment"),
  M('il4', 'the caps are shared by all owners', R, "i.created_by === actor && i.kind === 'fleet_membership' && !this.users[i.invitee]);", "i.kind === 'fleet_membership' && !this.users[i.invitee]);"),
  M('il5', 'an expired invitation still counts as pending', R, "i.state === 'pending' && this.now < i.expires_at).length >= pendingMax", "i.state === 'pending').length >= pendingMax"),
  M('il6', 'a revoked invitation still counts as pending', R, "i.state === 'pending' && this.now < i.expires_at).length >= pendingMax", "this.now < i.expires_at).length >= pendingMax"),
  M('il7', 'an invitation made a day ago exactly still counts', R, "i.created_at > this.now - INVITE_WINDOW_S).map", "i.created_at >= this.now - INVITE_WINDOW_S).map"),
  M('il8', 'Retry-After counts from the newest invitation of the day', R, "day[day.length - dailyMax] + INVITE_WINDOW_S - this.now", "day[day.length - 1] + INVITE_WINDOW_S - this.now"),
  M('il9', 'the operator\'s lower limit on pending invitations is ignored', R, "const pendingMax = this.effective(specOf('deployment', 'invitations.pending_max'), this.id);", "const pendingMax = INVITE_PENDING_MAX;"),
  M('il10', 'the operator\'s lower limit on a day is ignored', R, "const dailyMax = this.effective(specOf('deployment', 'invitations.daily_max'), this.id);", "const dailyMax = INVITE_DAILY_MAX;"),
  M('il11', 'an operator may raise the pending limit past its maximum', R, "'int', { min: 1, max: INVITE_PENDING_MAX, default: INVITE_PENDING_MAX,", "'int', { min: 1, max: 100, default: INVITE_PENDING_MAX,"),
  M('il12', 'an operator may raise the daily limit past its maximum', R, "'int', { min: 1, max: INVITE_DAILY_MAX, default: INVITE_DAILY_MAX,", "'int', { min: 1, max: 500, default: INVITE_DAILY_MAX,"),
  M('il13', 'a refusal for the limit is not retryable', R, "retryable: code === 'unavailable' || code === 'invitation_limit' }", "retryable: code === 'unavailable' }"),
  M('il14', 'one more pending invitation is allowed', R, "this.now < i.expires_at).length >= pendingMax) return", "this.now < i.expires_at).length > pendingMax) return"),
  M('il15', 'one more invitation a day is allowed', R, "if (day.length >= dailyMax) return", "if (day.length > dailyMax) return"),
  M('il16', 'a refusal for the limit carries no Retry-After', R, "day[day.length - dailyMax] + INVITE_WINDOW_S - this.now);", "undefined);"),
  M('il17', 'the daily window is twelve hours', R, "export const INVITE_WINDOW_S = 86400;", "export const INVITE_WINDOW_S = 43200;"),
  M('xl1', 'a Retry-After that is wrong passes', V, "if (e.retry_after_s !== r.retry_after_s) errors.push(", "if (false) errors.push("),
  M('d1', 'an Instance Admin reads every fleet\'s audit entries', R, "|| (this.isAdmin(actor) && e.action === 'ownership_transferred');", "|| this.isAdmin(actor);"),
  M('d2', 'an Instance Admin does not see an ownership transfer', R, "|| (this.isAdmin(actor) && e.action === 'ownership_transferred');", ";"),
  M('d3', 'an Instance Admin sees an owner removal', R, "e.action === 'ownership_transferred');", "e.action.startsWith('owner'));"),
  M('d5', 'an owner reads the audit of another fleet', R, "return this.owns(actor, e.fleet_id) ||", "return this.ownedFleets(actor).length > 0 ||"),
  M('d7', 'the audit of a user is read by the user', R, "const may = { user: false, application: false,", "const may = { user: true, application: false,"),
  M('d8', 'the audit of an installation is read by its user', R, "const may = { user: false, application: false,", "const may = { user: false, application: true,"),
  M('d9', 'an owner reads the audit of a node', R, "infrastructure: this.isAdmin(actor), fleet:", "infrastructure: this.isAdmin(actor) || o.s.held.has('fleet_owner'), fleet:"),
  M('d10', 'a member reads the audit of a fleet', R, "fleet: this.owns(actor, subject) || this.isAdmin(actor),", "fleet: this.owns(actor, subject) || this.isMember(actor, subject) || this.isAdmin(actor),"),
  M('d11', 'an assigned user reads the audit of a device', R, "device: o.s.held.has('fleet_owner') };", "device: o.s.held.has('fleet_owner') || o.s.held.has('assigned_user') };"),
  M('d12', 'the audit of the Deployment is read by anyone', R, "deployment: this.isAdmin(actor), infrastructure:", "deployment: true, infrastructure:"),
  M('d13', 'the cursor is ignored', R, "Number(e.id.replace('aud-', '')) > from &&", "true &&"),
  M('d14', 'the cursor includes its own entry', R, "Number(e.id.replace('aud-', '')) > from &&", "Number(e.id.replace('aud-', '')) >= from &&"),
  M('d15', 'the audit of another subject is read', R, "this.audit.filter((e) => e.scope === scope && e.subject_id === subject &&", "this.audit.filter((e) => e.scope === scope &&"),
  M('d16', 'a fleet entry has no fleet', R, "if (scope === 'device' || scope === 'fleet') entry.fleet_id = this.fleetOf(scope, subject);", ""),
  M('d17', 'a device entry has the device as its fleet', R, "fleetOf(scope, subject) { return scope === 'device' ? this.devices[subject].fleet : scope === 'fleet' ? subject : null; }", "fleetOf(scope, subject) { return subject; }"),
  M('d18', 'an entry has no time', R, "at: this.now, actor_id: actor,", "actor_id: actor,"),
  M('d19', 'an entry names a request that is not its own', R, "request_id: `req-${++this.counters.req}`, ...extra };", "request_id: 'req-1', ...extra };"),
  // capabilities
  M('q1', 'the capabilities of an Admin leave out the Deployment', R, "scopes.push({ scope: 'deployment', subject_id: this.id, read: this.isAdmin(actor), write: this.isAdmin(actor) });", "scopes.push({ scope: 'deployment', subject_id: this.id, read: false, write: false });"),
  M('q2', 'every account may write the Deployment', R, "read: this.isAdmin(actor), write: this.isAdmin(actor) });", "read: this.isAdmin(actor), write: true });"),
  M('q3', 'the capabilities of a node say an owner may write it', R, "scopes.push({ scope: 'infrastructure', subject_id: id, read: true, write: s.held.has('instance_admin') });", "scopes.push({ scope: 'infrastructure', subject_id: id, read: true, write: true });"),
  M('q4', 'the capabilities list every node', R, "      if (s.held.size > 0) scopes.push({ scope: 'infrastructure'", "      if (true) scopes.push({ scope: 'infrastructure'"),
  M('q5', 'the capabilities of a device ignore the connection', R, "scopes.push({ scope: 'device', subject_id: id, read: true, write: this.mayWriteAny(s.held, 'device') });", "scopes.push({ scope: 'device', subject_id: id, read: true, write: true });"),
  M('q6', 'the capabilities list every device', R, "      if (s.held.size > 0) scopes.push({ scope: 'device'", "      if (true) scopes.push({ scope: 'device'"),
  M('q7', 'the capabilities list every installation', R, "if (inst.user === actor) scopes.push({ scope: 'application'", "if (true) scopes.push({ scope: 'application'"),
  M('q8', 'the capabilities list no fleet', R, "if (this.owns(actor, f) || this.isAdmin(actor)) scopes.push({ scope: 'fleet', subject_id: f, read: true, write: this.owns(actor, f) });", "if (false) scopes.push({ scope: 'fleet', subject_id: f, read: true, write: this.owns(actor, f) });"),
  M('q9', 'the capabilities hide a feature that is not enabled', R, "(name === 'co_owners' && !this.features.co_owners ? { name, state: 'not_enabled', reason: REASONS.co_owners } : { name, state: 'available' })", "({ name, state: 'available' })"),
  M('q10', 'the capabilities give no reason', R, "{ name, state: 'not_enabled', reason: REASONS.co_owners }", "{ name, state: 'not_enabled' }"),
  M('q11', 'the capabilities of a subject give a key a write flag that ignores support', R, "&& this.availability(c, subject) === 'available', availability:", ", availability:"),
  M('q12', 'the capabilities of a subject list keys the caller may not use', R, "keys: forScope(scope).filter((c) => this.holds(o.s.held, c.read) || this.holds(o.s.held, c.write)).map(", "keys: forScope(scope).map("),
  M('q14', 'the capabilities of an unknown subject are given', R, "      const o = this.open(actor, scope, subject);\n      if (o.err) return o.err;\n      body.subject = {", "      const o = { s: this.standing(actor, scope, subject) };\n      body.subject = {"),
  M('q15', 'the capabilities name another contract version', R, "contract: `mecon-settings-scopes/${CONTRACT_VERSION}`,", "contract: `mecon-settings-scopes/0.0.0`,"),
  M('q16', 'the capabilities say an admin owns fleets', R, "owned_fleets: this.ownedFleets(actor) }, scopes, features };", "owned_fleets: this.isAdmin(actor) ? Object.keys(this.fleets) : this.ownedFleets(actor) }, scopes, features };"),
  // the failure answer and the invariants
  M('e1', 'every error is retryable', R, "retryable: code === 'unavailable' || code === 'invitation_limit' }", "retryable: true }"),
  M('e2', 'an error carries a status of another code', R, "return { status: ERRORS[code], error:", "return { status: ERRORS.forbidden, error:"),
  M('e3', 'the request id repeats', R, "request_id: `req-${++this.counters.req}`, retryable: code", "request_id: `req-1`, retryable: code"),
  M('e4', 'the invariant does not look for a secret', R, "for (const s of planted) if (visible.includes(s)) bad.push(", "for (const s of []) if (visible.includes(s)) bad.push("),
  M('e5', 'the invariant does not look for a fleet without an owner', R, "if (f.owners.length < 1) bad.push(`fleet ${id} has no owner`);", ""),
  M('e6', 'the invariant does not look at the jobs', R, "[this.audit, this.events, [...this.previews.values()], this.jobs, [...this.invitations.values()]]", "[this.audit, this.events, [...this.previews.values()], [...this.invitations.values()]]"),
  M('e7', 'the invariant does not look at the audit', R, "JSON.stringify([this.audit, this.events,", "JSON.stringify([[], this.events,"),
  M('e8', 'the invariant does not look at the events', R, "JSON.stringify([this.audit, this.events,", "JSON.stringify([this.audit, [],"),
  M('e9', 'the invariant does not look at the audit actions', R, "if (!AUDIT_ACTIONS.includes(e.action)) bad.push(", "if (false) bad.push("),
  M('e10', 'a preview is not shown to the invariant', R, "[...this.previews.values()], this.jobs,", "[], this.jobs,"),
  M('e11', 'an invitation is not shown to the invariant', R, "this.jobs, [...this.invitations.values()]]", "this.jobs, []]"),
  M('e12', 'a world is merged without cloning', R, "if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);", "if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;"),
  M('e13', 'a world merge replaces objects', R, "&& !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);", "&& !Array.isArray(v) ? clone(v) : clone(v);"),
  M('e14', 'a world merge concatenates arrays', R, "&& !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : clone(v);", "&& !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? mergeWorld(out[k], v) : Array.isArray(v) && Array.isArray(out[k]) ? [...out[k], ...v] : clone(v);"),
  M('e15', 'the preview lifetime is another number', R, "export const PREVIEW_TTL_S = 300;", "export const PREVIEW_TTL_S = 301;"),
  M('e16', 'the invitation lifetime is another number', R, "export const INVITATION_TTL_S = 604800;", "export const INVITATION_TTL_S = 604801;"),
  M('e17', 'the longest secret is another number', R, "export const MAX_SECRET_LENGTH = 256;", "export const MAX_SECRET_LENGTH = 255;"),
  // the validator
  M('x1', 'a request with no expectation passes', V, "if (!e) { errors.push(`${where}: a request with no expectation`); return; }", "if (!e) return;"),
  M('x2', 'a case that ends on an action passes', V, "if (!last.expect) errors.push(`${c.id}: the case does not end on an assertion`);", ""),
  M('x3', 'a status the document does not declare passes', V, "if (!ctx.ops[op].statuses.includes(r.status)) errors.push(`${where}: status ${r.status} is not declared for ${op}`);\n      else seen.statuses.add", "seen.statuses.add"),
  M('x4', 'a wrong status passes', V, "if (r.status !== e.status) errors.push(`${where}: status ${r.status}, expected ${e.status}`);", ""),
  M('x5', 'a wrong error code passes', V, "if (e.code !== r.error.code) errors.push(`${where}: error ${r.error.code}, expected ${e.code}`);\n        else seen.codes.add(e.code);", "seen.codes.add(r.error.code);"),
  M('x7', 'a body that does not match its schema passes', V, "if (!schema(r.body)) errors.push(`${where}: answer does not match ${OK_SCHEMA[op]}: ${JSON.stringify(schema.errors)}`);", ""),
  M('x8', 'a wrong body passes', V, "if (e.body && !subset(e.body, r.body)) errors.push(", "if (false) errors.push("),
  M('x9', 'a wrong set of keys passes', V, "if (e.keys && JSON.stringify([...e.keys].sort()) !== JSON.stringify(r.body.settings.map((s) => s.key).sort())) errors.push(", "if (false) errors.push("),
  M('x10', 'a wrong view passes', V, "if (!got || !subset(want, got)) errors.push(`${where}: view of", "if (false) errors.push(`${where}: view of"),
  M('x11', 'a wrong subject key passes', V, "if (!got || !subset(want, got)) errors.push(`${where}: subject key", "if (false) errors.push(`${where}: subject key"),
  M('x12', 'a retryable that is wrong passes', V, "if (e.retryable !== undefined && e.retryable !== r.error.retryable) errors.push(", "if (false) errors.push("),
  M('x13', 'an error body that does not match passes', V, "if (!check.Error(r.error)) errors.push(", "if (false) errors.push("),
  M('x14', 'an expected error that did not happen passes', V, "if (e.code) errors.push(`${where}: expected error ${e.code}, got ${r.status}`);", ""),
  M('x15', 'a secret literal in an answer passes', V, "if (planted.some((s) => JSON.stringify(r).includes(s))) errors.push(", "if (false) errors.push("),
  M('x16', 'the invariants are not checked', V, "for (const p of Object.values(peers)) for (const m of p.invariants(planted)) errors.push(`${where}: ${m}`);", ""),
  M('x17', 'a request body the schema refuses passes', V, "else if (!st.schema_invalid && !valid) errors.push(", "else if (false) errors.push("),
  M('x18', 'a request marked invalid that is valid passes', V, "if (st.schema_invalid && valid) errors.push(", "if (false) errors.push("),
  M('x19', 'a peek that is wrong passes', V, "if (e.count !== undefined && list.length !== e.count) errors.push(", "if (false) errors.push("),
  M('x20', 'a peeked item that is wrong passes', V, "if (!subset(want, list[k])) errors.push(", "if (false) errors.push("),
  M('x21', 'a federated event that does not match its schema passes', V, "if (!check.SettingEntity(ev)) errors.push(", "if (false) errors.push("),
  M('x22', 'an audit entry that does not match its schema passes', V, "if (!check.AuditEntry(a)) errors.push(", "if (false) errors.push("),
  M('x23', 'an audit entry that does not match the standalone schema passes', V, "if (!check.AuditStandalone(x)) errors.push(", "if (false) errors.push("),
  M('x24', 'a rule nobody exercises passes', V, "for (const r of ruleIds) if (!cited.has(r)) fail(", "for (const r of []) if (!cited.has(r)) fail("),
  M('x25', 'a rule that does not exist passes', V, "if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);", ""),
  M('x26', 'an error code nobody asserts passes', V, "for (const code of Object.keys(ERRORS)) if (!seen.codes.has(code)) fail(", "for (const code of []) if (!seen.codes.has(code)) fail("),
  M('x27', 'an operation nobody calls passes', V, "if (!seen.ops.has(op)) fail(`no case calls ${op}`);", ""),
  M('x28', 'a declared status nobody produces passes', V, "for (const s of ops[op].statuses) if (!seen.statuses.has(`${op}:${s}`)) fail(", "for (const s of []) if (!seen.statuses.has(`${op}:${s}`)) fail("),
  M('x29', 'a key nobody names passes', V, "for (const c of CATALOGUE) if (!caseText.includes(`\"${c.key}\"`)) fail(", "for (const c of []) if (!caseText.includes(`\"${c.key}\"`)) fail("),
  M('x30', 'a feature state nobody shows passes', V, "for (const s of ['available', 'not_enabled']) if (!seen.featureStates.has(s)) fail(", "for (const s of []) if (!seen.featureStates.has(s)) fail("),
  M('x31', 'an id used twice passes', V, "if (ids.has(c.id)) fail(`${c.id}: id repeats`);", ""),
  M('x32', 'a case file that does not match its schema passes', V, "if (!caseSchema(cf)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }", ""),
  M('x33', 'a case file of another contract passes', V, "if (cf.contract !== contract) fail(`cases/${f} names ${cf.contract}, the document is ${contract}`);", ""),
  M('x34', 'a profile that is not the reference\'s catalogue passes', V, "fail(`profile.json catalogue entry ${c.scope}/${c.key} differs from the reference`);", "void 0;"),
  M('x35', 'a profile with a key fewer passes', V, "if (profile.catalogue.length !== CATALOGUE.length) fail(", "if (false) fail("),
  M('x36', 'a profile with other errors passes', V, "if (!same(profile.errors, ERRORS)) fail(", "if (false) fail("),
  M('x37b', 'a profile catalogue that widens a permission passes', V, "for (const m of catalogueProblems(fromProfile)) fail(`catalogue: profile.json: ${m}`);", ""),
  M('x38', 'a decision citing a rule that does not exist passes', V, "for (const dc of profile.decisions) for (const r of dc.rules) if (!ruleIds.has(r)) fail(", "for (const dc of profile.decisions) for (const r of []) if (!ruleIds.has(r)) fail("),
  M('x39', 'a rule id used twice passes', V, "for (const r of profile.rules) { if (ruleIds.has(r.id)) fail(`rule id repeats: ${r.id}`); ruleIds.add(r.id); }", "for (const r of profile.rules) { ruleIds.add(r.id); }"),
  M('x40', 'a README that omits a rule passes', V, "for (const r of profile.rules) if (!readme.includes(`\\`${r.id}\\``)) fail(", "for (const r of []) if (!readme.includes(`\\`${r.id}\\``)) fail("),
  M('x41', 'a README that omits a file passes', V, "for (const f of allFiles) if (!readme.includes(`\\`${f}\\``)) fail(", "for (const f of []) if (!readme.includes(`\\`${f}\\``)) fail("),
  M('x42', 'a README that omits a decision passes', V, "for (const dc of profile.decisions) if (!readme.includes(`\\`${dc.id}\\``)) fail(", "for (const dc of []) if (!readme.includes(`\\`${dc.id}\\``)) fail("),
  M('x43', 'a README that omits an open choice passes', V, "for (const o of profile.open_choices) if (!readme.includes(o.question)) fail(", "for (const o of []) if (!readme.includes(o.question)) fail("),
  M('x44', 'a README with no open choices section passes', V, "if (!/## Open choices for the owner\\n\\n(None|[^|\\n]*\\n\\n\\|)/.test(readme)) fail(", "if (false) fail("),
  M('x45', 'a private name passes', V, "if (PRIVATE_NAMES.test(text)) fail(`${name}: contains a private name`);", ""),
  M('x46', 'an issue number passes', V, "if (/#\\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);", ""),
  M('x47', 'a host name passes', V, "&& !HOST_OK.test(h)) fail(", "&& false) fail("),
  M('x48', 'a literal token passes', V, "if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(", "if (false) fail("),
  M('x49', 'an invalid example the schema accepts passes', V, "if (v(bad)) fail(`the schema must refuse ${name}`);", ""),
  M('x50', 'an invalid audit example the document accepts passes', V, "if (name.startsWith('audit') && check.AuditEntry(bad)) fail(", "if (false) fail("),
  M('x51', 'a golden setting entity the schema refuses passes', V, "if (!check.SettingEntity(ex[n])) fail(", "if (false) fail("),
  M('x52', 'a golden audit entry the schemas refuse passes', V, "if (!check.AuditStandalone(ex.audit_entry) || !check.AuditEntry(ex.audit_entry)) fail(", "if (false) fail("),
  M('x53', 'a fixture nobody references passes', V, "for (const f of fixtureFiles) if (f !== 'examples.json' && !refs.has(f)) fail(", "for (const f of []) if (f !== 'examples.json' && !refs.has(f)) fail("),
  M('x54', 'a fixture that is not the body of a case passes', V, "if (JSON.stringify(body) !== JSON.stringify(fixtures[name])) fail(", "if (false) fail("),
  M('x55', 'a fixture the schema refuses passes', V, "if (!ajv.compile(fixRef(schema))(body)) fail(", "if (false) fail("),
  M('x56', 'a fixture that is gone passes', V, "if (!existsSync(path) && !write) { fail(`the document references fixtures/${f}, which does not exist`); continue; }", "if (!existsSync(path) && !write) { continue; }"),
  M('x57', 'a fixture no case produces passes', V, "if (!(name in fixtures)) { fail(`no case produces the fixture ${name}`); continue; }", "if (!(name in fixtures)) { continue; }"),
  M('x58', 'a fixture the document does not reference passes', V, "for (const name of Object.keys(fixtures)) if (!refs.has(`${name}.json`)) fail(", "for (const name of []) if (!refs.has(`${name}.json`)) fail("),
  M('x59', 'a document whose scopes differ passes', V, "if (!same(enumOf('Scope'), SCOPES)) fail(", "if (false) fail("),
  M('x60', 'a document whose error codes differ passes', V, "if (!same(enumOf('Error', 'code'), Object.keys(ERRORS))) fail(", "if (false) fail("),
  M('x61', 'a document whose audit actions differ passes', V, "if (!same(enumOf('AuditEntry', 'action'), AUDIT_ACTIONS)) fail(", "if (false) fail("),
  M('x62', 'a document whose features differ passes', V, "if (!same(doc.components.schemas.Feature.properties.name.enum, FEATURES)) fail(", "if (false) fail("),
  M('x63', 'a document whose invitation kinds differ passes', V, "if (!same(doc.components.schemas.CreateInvitationRequest.properties.kind.enum, Object.keys(INVITATION_KINDS))) fail(", "if (false) fail("),
  M('x64', 'a document of another version passes', V, "if (doc.info.version !== CONTRACT_VERSION) fail(`openapi.yaml version", "if (false) fail(`openapi.yaml version"),
  M('x65', 'a profile of another version passes', V, "if (profile.version !== CONTRACT_VERSION) fail(", "if (false) fail("),
  M('x66', 'a profile whose parameters differ passes', V, "if (!same(profile.parameters, {", "if (false && !same(profile.parameters, {"),
  M('x67', 'a profile building on nothing passes', V, "if (!existsSync(v)) fail(`builds_on", "if (false) fail(`builds_on"),
  M('x68', 'a world of another contract passes', V, "if (worldFile.contract !== contract) fail(", "if (false) fail("),
  M('x69', 'a catalogue key listed twice passes', V, "if (seen.has(id)) bad.push(`${id} is listed twice`);", ""),
  M('x70', 'a catalogue key in a scope that does not exist passes', V, "if (!SCOPES.includes(c.scope)) bad.push(", "if (false) bad.push("),
  M('x71', 'a catalogue with an unknown principal passes', V, "if (!PRINCIPALS.includes(p)) bad.push(", "if (false) bad.push("),
  M('x72', 'a key nobody reads passes', V, "if (c.read.length === 0) bad.push(", "if (false) bad.push("),
  M('x73', 'a read-only key that is writable passes', V, "if (c.readonly && c.write.length) bad.push(", "if (false) bad.push("),
  M('x74', 'a key nobody writes passes', V, "if (!c.readonly && c.write.length === 0) bad.push(", "if (false) bad.push("),
  M('x75', 'a writer who cannot read passes', V, "if (!c.read.includes(p) && !(p === 'assigned_user_connected' && c.read.includes('assigned_user'))) bad.push(", "if (false) bad.push("),
  M('x76', 'a secret with a default passes', V, "if (c.secret && (c.default !== undefined || c.type !== 'secret' || c.readonly)) bad.push(", "if (false) bad.push("),
  M('x77', 'a key of type secret that is not one passes', V, "if (!c.secret && c.type === 'secret') bad.push(", "if (false) bad.push("),
  M('x78', 'a secret that takes confirmation passes', V, "if (c.secret && c.confirm !== 'never') bad.push(", "if (false) bad.push("),
  M('x79', 'a default that is not valid passes', V, "if (!c.secret && invalidValue(c, c.default)) bad.push(", "if (false) bad.push("),
  M('x80', 'a principal wider than the scope passes', V, "if (!allowed.includes(p)) bad.push(`${id}: ${p} is wider than the scope allows`);", ""),
  M('x81', 'a Fleet Owner who writes infrastructure passes', V, "if (c.scope === 'infrastructure' && c.write.includes('fleet_owner')) bad.push(", "if (false) bad.push("),
  M('x82', 'a Fleet Owner who reads more than a summary passes', V, "if (c.scope === 'infrastructure' && c.read.includes('fleet_owner') && c.cls !== 'summary') bad.push(", "if (false) bad.push("),
  M('x83', 'a Device User who writes a managed key passes', V, "if (c.scope === 'device' && c.write.includes('assigned_user_connected') && c.cls !== 'personal') bad.push(", "if (false) bad.push("),
  M('x84', 'a Device User who writes without the connection passes', V, "if (c.scope === 'device' && c.write.includes('assigned_user')) bad.push(", "if (false) bad.push("),
  M('x85', 'a key held on a device outside its scope passes', V, "if (c.device && c.scope !== 'device') bad.push(", "if (false) bad.push("),
  M('x86', 'a writable device key not held on the device passes', V, "if (c.scope === 'device' && !c.readonly && !c.device) bad.push(", "if (false) bad.push("),
  M('x87', 'an unknown confirmation mode passes', V, "if (!CONFIRM_OK.includes(c.confirm)) bad.push(", "if (false) bad.push("),
  M('x88', 'a decrease on a string passes', V, "if (c.confirm === 'decrease' && c.type !== 'int') bad.push(", "if (false) bad.push("),
  M('x89', 'a to_false on a number passes', V, "if (c.confirm === 'to_false' && c.type !== 'bool') bad.push(", "if (false) bad.push("),
  M('x90', 'a scope with no key passes', V, "for (const s of SCOPES) if (!catalogue.some((c) => c.scope === s)) bad.push(", "for (const s of []) if (!catalogue.some((c) => c.scope === s)) bad.push("),
  M('x91', 'the secret literals are not planted', V, "if (new Set(planted).size < 3) fail(", "if (false) fail("),
  M('x92', 'a read of an unsupported key nobody shows passes', V, "if (!seen.unsupportedView) fail(", "if (false) fail("),
  M('x93', 'a peek of the jobs nobody reads passes', V, "for (const w of ['events', 'jobs', 'audit']) if (!seen.peeks.has(w)) fail(", "for (const w of []) if (!seen.peeks.has(w)) fail("),
  M('x94', 'a world action that is unknown passes', V, "else errors.push(`${where}: unknown world action ${st.op}`);", "else void 0;"),
  M('x95', 'a peek that asserts nothing passes', V, "if (st.do === 'peek' && !st.expect) errors.push(", "if (false) errors.push("),
  M('x96', 'the operation of a step that the document lacks passes', V, "if (!ctx.ops[op]) { errors.push(`${where}: operation ${op} is not in the document`); return; }", ""),
  M('x97', 'a Deployment whose invariant is broken passes', V, "for (const p of Object.values(peers)) for (const m of p.invariants(planted)) errors.push(", "for (const p of Object.values(peers)) for (const m of []) errors.push("),
  M('x98', 'a request body marked invalid on a step with none passes', V, "} else if (st.schema_invalid) errors.push(", "} else if (false) errors.push("),
  M('x99', 'a request body that is checked against the wrong schema passes', V, "const REQUEST_SCHEMA = { writeSetting: 'WriteSettingRequest', previewChanges: 'PreviewRequest',", "const REQUEST_SCHEMA = { writeSetting: 'WriteSettingRequest', previewChanges: 'Preview',"),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-settings-scopes.mjs', 'settings-scopes-check.test.mjs', 'federation-reference.mjs', 'scripts/settings-scopes/world.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = (cwd) => new Promise((done) => {
  const child = spawn('node', ['--test', '--test-reporter=spec', 'settings-scopes-check.test.mjs'], { cwd });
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
  const dir = mkdtempSync(join(tmpdir(), `mut-ss-${k}-`));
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
const lines = new Array(SELECTED.length);
const queue = SELECTED.map((m, k) => [m, k]);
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
console.log(`${killed} of ${SELECTED.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === SELECTED.length && after.status === 0 ? 0 : 1);
