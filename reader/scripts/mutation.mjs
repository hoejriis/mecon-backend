#!/usr/bin/env node
/**
 * Mutation check for the Reader's security-sensitive rules (send safety, CSRF, probe allowlist, Web Push).
 *
 * Each mutant breaks one rule in the source; the unit tests must then fail. The file is restored
 * afterwards whatever happens. Run from reader/:   node scripts/mutation.mjs
 *
 * Needs the installed dev dependencies (vitest). No new dependencies. A mutant counts as killed
 * only when vitest reports at least one failed test. A crash, a collection or compile error or a
 * timeout is "inconclusive", never a kill. Any survivor, inconclusive mutant or failing baseline
 * makes the exit code non-zero.
 *
 * MUTATION_TIMEOUT_MINUTES=30 raises the 10-minute limit on one vitest run, for a slower runner.
 *
 * MUTATION_ONLY=fws,flt3 runs only some mutants: a token of letters only is a prefix (fws runs every
 * fws mutant), any other token is one exact id. The control still runs the whole suite.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from '../../contracts/scripts/lib/select-changed.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// One vitest run's limit. A slower runner sets MUTATION_TIMEOUT_MINUTES (whole minutes, at least 10).
const TIMEOUT_MS = Math.max(10, Number.parseInt(process.env.MUTATION_TIMEOUT_MINUTES ?? '', 10) || 10) * 60 * 1000;

// Test files that guard these rules. Each mutant runs this set (a superset of what it needs).
const T = {
  client: ['src/api/client.test.ts', 'src/api/m2client.test.ts', 'src/test/auth.test.tsx'],
  send: ['src/messaging', 'src/test/chats.test.tsx', 'src/test/localPaths.test.tsx'],
  device: ['src/device', 'src/messaging'],
  gate: ['src/offline', 'src/device', 'src/messaging'],
  probe: ['src/device'],
  ble: ['src/ble/adapter.test.ts'],
  cold: ['src/test/coldStart.test.tsx'],
  chats: ['src/messaging', 'src/test/chats.test.tsx'],
  paths: ['src/messaging/localPath.test.ts', 'src/test/localPaths.test.tsx'],
  refetch: ['src/messaging', 'src/api/client.test.ts'],
  push: ['src/push', 'src/sw/sw.push.test.ts', 'src/test/push.test.tsx', 'src/api/pushclient.test.ts'],
  contacts: ['src/api/contacts.test.ts', 'src/test/contacts.test.tsx'],
  channels: ['src/api/channels.test.ts', 'src/test/channels.test.tsx', 'src/writes'],
  settings: ['src/test/settingsMenu.test.tsx'],
  compact: ['src/styles/compact.test.ts', 'src/devices/ManagedDevices.test.tsx', 'src/test/chats.test.tsx'],
  tabs: ['src/components/TabBar.test.tsx', 'src/test/fleet.test.tsx'],
  fleet: ['src/fleet', 'src/test/fleet.test.tsx', 'src/components/TabBar.test.tsx'],
  fleetInv: ['src/fleet', 'src/test/fleet.test.tsx', 'src/api/deviceManagement.test.ts'],
  fleetDev: ['src/test/fleetDevice.test.tsx', 'src/test/fleet.test.tsx', 'src/fleet', 'src/api/deviceManagement.test.ts'],
  fleetChg: ['src/test/fleetChanges.test.tsx', 'src/test/fleetDevice.test.tsx', 'src/fleet', 'src/api/deviceManagement.test.ts'],
  fleetAdd: ['src/test/fleetAdd.test.tsx', 'src/fleet/enrol.test.ts', 'src/api/deviceManagement.test.ts'],
  fleetBulk: ['src/test/fleetBulk.test.tsx', 'src/fleet/bulk.test.ts'],
  fleetInfra: ['src/test/fleetInfra.test.tsx', 'src/api/adminApi.test.ts'],
  writes: ['src/api/contacts.test.ts', 'src/test/contacts.test.tsx', 'src/api/channels.test.ts', 'src/test/channels.test.tsx', 'src/writes'],
};

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>, tests:string[]}>} */
const MUTANTS = [
  // Capability check for Backend sends
  { id: 'cap1', description: 'need() accepts state "unknown" as available', file: 'src/api/client.ts', tests: T.client,
    edits: [["if (state !== 'available') throw new CapabilityError(name, state);", "if (state !== 'available' && state !== 'unknown') throw new CapabilityError(name, state);"]] },
  { id: 'cap2', description: 'need() never throws', file: 'src/api/client.ts', tests: T.client,
    edits: [["if (state !== 'available') throw new CapabilityError(name, state);", "if (false as boolean) throw new CapabilityError(name, state);"]] },
  { id: 'cap3', description: 'need() accepts state "unavailable" as available', file: 'src/api/client.ts', tests: T.client,
    edits: [["if (state !== 'available') throw new CapabilityError(name, state);", "if (state !== 'available' && state !== 'unavailable') throw new CapabilityError(name, state);"]] },
  { id: 'cap4', description: 'need() checks only the first capability asked for', file: 'src/api/client.ts', tests: T.client,
    edits: [["if (state !== 'available') throw new CapabilityError(name, state);", "if (state !== 'available') throw new CapabilityError(name, state);\n      break;"]] },

  // MessagingContext: Backend send and send-again
  { id: 'msg1', description: 'send-again skips the sendState check on the Backend path', file: 'src/messaging/MessagingContext.tsx', tests: T.send,
    edits: [["        if (sendState !== 'available') return { ok: false, reason: 'Sending through the Backend is not available.' };\n        // Again in the same region scope", "        // Again in the same region scope"]] },
  { id: 'msg2', description: 'send skips the sendState check on the Backend path', file: 'src/messaging/MessagingContext.tsx', tests: T.send,
    edits: [["        if (sendState !== 'available') return { ok: false, reason: 'Sending through the Backend is not available.' };\n        consume();", "        consume();"]] },
  { id: 'msg3', description: 'send-again re-sends an attempt that was already sent again', file: 'src/messaging/MessagingContext.tsx', tests: T.send,
    edits: [["if (!old || old.supersededBy) return", "if (!old) return"]] },

  // Path offers
  { id: 'path1', description: 'availablePaths offers backend while offline', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["if (i.sendState === 'available' && i.online) out.push('backend');", "if (i.sendState === 'available') out.push('backend');"]] },
  { id: 'path2', description: 'availablePaths offers backend when send is not available', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["if (i.sendState === 'available' && i.online) out.push('backend');", "if (i.online) out.push('backend');"]] },
  { id: 'path3', description: 'availablePaths offers a local path for a device that is not connected', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["    const d = i.devices.find((x) => x.path === path);\n    if (!d || !d.connected || !d.capabilities.includes(need) || !ownsIdentity(d, i.identity)) continue;\n    // Only a target", "    const d = i.devices.find((x) => x.path === path);\n    if (!d || !d.capabilities.includes(need) || !ownsIdentity(d, i.identity)) continue;\n    // Only a target"]] },
  { id: 'path4', description: 'availablePaths offers a local path for a device without the send capability', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["    const d = i.devices.find((x) => x.path === path);\n    if (!d || !d.connected || !d.capabilities.includes(need) || !ownsIdentity(d, i.identity)) continue;\n    // Only a target", "    const d = i.devices.find((x) => x.path === path);\n    if (!d || !d.connected || !ownsIdentity(d, i.identity)) continue;\n    // Only a target"]] },
  { id: 'path5', description: 'availablePaths offers a local path for an unmapped destination', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["if (m && (m.ok || (i.target.kind === 'contact' && m.code === 'ambiguous'))) out.push(path);", "if (m || !m) out.push(path);"]] },

  // Device identity
  { id: 'own1', description: 'ownsIdentity always returns true', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["  if (!identity || !d.ownKey || identity.public_key_prefix === '') return false;\n  return d.ownKey.toLowerCase().startsWith(identity.public_key_prefix.toLowerCase());", "  return true;"]] },
  { id: 'own2', description: 'ownsIdentity accepts an empty identity prefix', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["if (!identity || !d.ownKey || identity.public_key_prefix === '') return false;", "if (!identity || !d.ownKey) return false;"]] },
  { id: 'own3', description: 'DeviceSession.authorize skips the device-ownership check', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (!own || want === '' || !own.startsWith(want)) throw new BleError('wrong_device'", "if (false as boolean) throw new BleError('wrong_device'"]] },
  { id: 'own4', description: 'DeviceSession.authorize accepts an empty identity prefix', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (!own || want === '' || !own.startsWith(want)) throw new BleError('wrong_device'", "if (!own || !own.startsWith(want)) throw new BleError('wrong_device'"]] },

  // Destination token
  { id: 'tok1', description: 'verifyToken accepts a token this session did not mint', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (!token || typeof token !== 'object' || !this.minted.has(token)) return bad(", "if (!token) return bad("]] },
  { id: 'tok2', description: 'verifyToken accepts a token of another kind', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (token.kind !== kind) return bad(", "if (false as boolean) return bad("]] },
  { id: 'tok3', description: 'verifyToken accepts a token mapped for another target', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (!auth.targetId || token.targetId !== auth.targetId) return bad(", "if (false as boolean) return bad("]] },
  { id: 'tok4', description: 'verifyToken does not re-match against the device\'s current tables', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (!now.ok || !sameDestination(now.destination, token.destination)) return bad(", "if (!now.ok) return bad("]] },
  { id: 'tok5', description: 'verifyToken always succeeds', file: 'src/device/session.ts', tests: T.device,
    edits: [["    if (!token || typeof token !== 'object' || !this.minted.has(token)) return bad('the destination was not chosen by the device mapping for this target');\n    if (token.kind !== kind) return bad('the destination is for another kind of message');\n    if (!auth.targetId || token.targetId !== auth.targetId) return bad('the destination was mapped for another target');\n    const now = this.resolve(token.dest, token.pick);\n    if (!now.ok || !sameDestination(now.destination, token.destination)) return bad('the device no longer matches this target to that destination');\n    return now.destination;", "    return token!.destination;"]] },
  { id: 'tok6', description: 'authorize accepts a lease operation that does not match the send kind', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (auth.op !== (kind === 'direct' ? 'send.direct' : 'send.channel')) throw", "if (false as boolean) throw"]] },

  // Offline lease gate
  { id: 'sync1', description: 'draft write-through runs are not serialised: a run does not wait for the previous one', file: 'src/offline/OfflineSync.tsx', tests: T.gate,
    edits: [["      await prior;\n", ""]] },
  { id: 'sync2', description: 'every draft change queues its own run behind a hung cache write (unbounded)', file: 'src/offline/OfflineSync.tsx', tests: T.gate,
    edits: [["    if (queued.current) return; // the waiting run", "    if (false) return; // the waiting run"]] },
  { id: 'sync3', description: 'a hung previous cache write is never reported', file: 'src/offline/OfflineSync.tsx', tests: T.gate,
    edits: [["if (!settled) console.warn('[reader] draft cache write waiting", "if (false) console.warn('[reader] draft cache write waiting"]] },
  { id: 'lse1', description: 'a key refresh keeps the keys it had (a revoked key stays trusted)', file: 'src/offline/leaseManager.ts', tests: T.gate,
    edits: [["await this.cache.putLeaseKeys(keys.keys);", "await this.cache.putLeaseKeys([...(await this.cache.getLeaseKeys<LeaseKey>()), ...keys.keys]);"]] },
  { id: 'gate1', description: 'DeviceSession.authorize ignores the offline guard decision', file: 'src/device/session.ts', tests: T.gate,
    edits: [["if (!decision.allowed) throw new OfflineSendBlocked(decision);", "void decision;"]] },
  { id: 'gate2', description: 'offlineSendGuard allows every send', file: 'src/offline/gate.ts', tests: T.gate,
    edits: [["return (current ?? new OfflineGate()).guard(q);", "return { allowed: true, basis: 'lease', reason: '' };"]] },
  { id: 'gate3', description: 'offline guard allows a send the lease does not permit', file: 'src/offline/gate.ts', tests: T.gate,
    edits: [["return { allowed: r.allowed, basis: r.allowed ? 'lease' : 'no-lease', reason: r.reason };", "return { allowed: true, basis: 'lease', reason: r.reason };"]] },
  { id: 'gate4', description: 'offline guard allows a send while locked (no lease attached)', file: 'src/offline/gate.ts', tests: T.gate,
    edits: [["if (!this.#leases) return { allowed: false, basis: 'locked', reason: 'Offline and locked: unlock first.' };", "if (!this.#leases) return { allowed: true, basis: 'lease', reason: '' };"]] },
  { id: 'gate5', description: 'offline mode treats a lease that is not valid as valid', file: 'src/offline/gate.ts', tests: T.gate,
    edits: [["if (s.lease?.state === 'valid') return", "if (s.lease) return"]] },
  { id: 'gate6', description: 'the local-send preflight ignores the offline guard', file: 'src/messaging/localSend.ts', tests: T.gate,
    edits: [["  if (!d.allowed) return { ok: false, reason: d.reason };\n  return { ok: true, auth, mapping: m.token };", "  return { ok: true, auth, mapping: m.token };"]] },

  // CSRF
  { id: 'csrf1', description: 'after csrf_failed the client retries without fetching the rotated token', file: 'src/api/client.ts', tests: T.client,
    edits: [["    await getSession();\n    return attempt();", "    return attempt();"]] },
  { id: 'csrf2', description: 'the client retries after any 403, not only csrf_failed', file: 'src/api/client.ts', tests: T.client,
    edits: [["if (err.code !== 'csrf_failed') return first;", "void err;"]] },
  { id: 'csrf3', description: 'the client sends no CSRF token on a state-changing request', file: 'src/api/client.ts', tests: T.client,
    edits: [["headers: { ...init.headers, ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}) },", "headers: { ...init.headers },"]] },
  { id: 'csrf4', description: 'reset() keeps the CSRF token after sign-out', file: 'src/api/client.ts', tests: T.client,
    edits: [["    reset() {\n      csrfToken = null;\n", "    reset() {\n"]] },
  { id: 'csrf5', description: 'reset() keeps the capabilities after sign-out', file: 'src/api/client.ts', tests: T.client,
    edits: [["      csrfToken = null;\n      capabilities = null;", "      csrfToken = null;"]] },

  // Probe allowlist
  { id: 'probe1', description: 'probe allowlist admits a send-text command frame', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["Object.freeze([CMD.APP_START, CMD.DEVICE_QUERY])", "Object.freeze([CMD.APP_START, CMD.DEVICE_QUERY, CMD.SEND_TXT_MSG])"]] },
  { id: 'probe2', description: 'probe allowlist admits a send-channel-text command frame', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["Object.freeze([CMD.APP_START, CMD.DEVICE_QUERY])", "Object.freeze([CMD.APP_START, CMD.DEVICE_QUERY, CMD.SEND_CHANNEL_TXT_MSG])"]] },
  { id: 'probe3', description: 'probe admits any command code', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["  throw new BleError('bad_argument', `probe refused a write: command code ${code}`);", "  return { label: `frame:${code}` };"]] },
  { id: 'probe4', description: 'interface request is not checked against the read-only op list', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["MECON_READ_OPS.includes(e.op) &&", "true &&"]] },
  { id: 'probe5', description: 'interface request may carry arguments or auth fields', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["    keys.every((k) => k === 'v' || k === 'id' || k === 'op') && // no args, no auth: a read with nothing attached\n    keys.length === 3;", "    keys.length >= 3;"]] },
  { id: 'probe6', description: 'an interface request that fails the check is let through', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["  if (!ok) throw new BleError('bad_argument', `probe refused interface op", "  if (false as boolean) throw new BleError('bad_argument', `probe refused interface op"]] },
  { id: 'probe7', description: 'an interface request may be split over several frames', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["if (p.length < 5 || p[2] !== 0 || p[3] !== 1) throw", "if (p.length < 5) throw"]] },
  { id: 'probe8', description: 'a text line not on the CLI read-only list is let through', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["if (!CLI_READ_ONLY_LINES.includes(line)) return refuse(", "if (false as boolean) return refuse("]] },
  { id: 'probe9', description: 'a serial frame whose declared length does not match its bytes is let through', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["if (len > MAX_FRAME_SIZE || bytes.length !== SERIAL_HEADER_SIZE + len) return refuse(", "if (len > MAX_FRAME_SIZE) return refuse("]] },
  { id: 'probe10', description: 'a text line with a control or non-ASCII byte is let through', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["if (b < 0x20 || b > 0x7e) return refuse(", "if (false as boolean) return refuse("]] },
  { id: 'probe11', description: 'the BLE write guard does not classify frames', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["      const c = classifyProbeFrame(frame);", "      const c = { label: 'unchecked' };"]] },
  { id: 'probe12', description: 'the serial write guard does not classify bytes', file: 'src/device/guard.ts', tests: T.probe,
    edits: [["      const c = classifyProbeWrite(bytes);", "      const c = { label: 'unchecked' };"]] },
  // Exchange timers (reply timer after the write, bounded write, named op)
  // A link that drops mid-send leaves the outcome unknown: never "not sent", which would make a resend look safe
  { id: 'lnk1', description: 'a send whose link dropped mid-write is marked not sent instead of unknown', file: 'src/ble/adapter.ts', tests: [...T.ble, 'src/messaging/localSend.test.ts'],
    edits: [["else await this.settleUnknown(a, code);", "else this.touchAttempt(a, { notSent: true, reason: code });"]] },
  { id: 'tmr1', description: 'reply timer started before the write (the old behaviour)', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["    try {\n      // The reply timer starts only", "    arm();\n    try {\n      // The reply timer starts only"],
      ["      if (this.inflight === me) arm();", "      if (false as boolean) arm();"]] },
  { id: 'tmr2', description: 'the write has no timeout', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["await this.withTimeout(this.transport.write(frame), this.writeTimeoutMs, 'write_timeout', `write of ${op} not completed (pairing not finished?)`);", "await this.transport.write(frame);"]] },
  { id: 'tmr3', description: 'response_timeout drops the op name', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["        fail(new BleError('response_timeout', `no answer to ${op}`));\n      }, this.responseTimeoutMs);", "        fail(new BleError('response_timeout'));\n      }, this.responseTimeoutMs);"]] },
  { id: 'tmr4', description: 'the write timeout reports response_timeout instead of write_timeout', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["this.writeTimeoutMs, 'write_timeout',", "this.writeTimeoutMs, 'response_timeout',"]] },
  { id: 'tmr5', description: 'the response timeout logs nothing', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["        console.warn(`[reader] response_timeout: no answer to ${op} within ${this.responseTimeoutMs} ms`);\n", ""]] },
  { id: 'tmr8', description: 'the reply bound is one total for a multi-frame reply, not a silence bound', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["found.push(f.contact);\n          arm();", "found.push(f.contact);"], ["    this.contactStream?.alive();\n", ""]] },
  { id: 'ctc1', description: 'the contact list is awaited inside connect again', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["    void this.loadContacts().catch(() => undefined);", "    await this.loadContacts().catch(() => undefined);"]] },
  { id: 'ctc2', description: 'a failed contact load tears the connection down', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["      if (epoch === this.linkEpoch) this.set({ contactsState: 'failed' });", "      if (epoch === this.linkEpoch) this.set({ contactsState: 'failed' });\n      await this.transport.disconnect();"]] },
  { id: 'ctc3', description: 'a failed contact load is reported as loaded', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["      if (epoch === this.linkEpoch) this.set({ contactsState: 'failed' });", "      if (epoch === this.linkEpoch) this.set({ contactsState: 'loaded' });"]] },
  { id: 'ctc4', description: 'a direct destination maps while the contacts are still loading', file: 'src/device/session.ts', tests: T.device,
    edits: [["if (cs === 'loading' || cs === 'idle') return", "if (false as boolean) return"]] },
  { id: 'ctm1', description: 'the adapter connect step waits only 10 s', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["opts.connectTimeoutMs ?? 20000", "opts.connectTimeoutMs ?? 10000"]] },
  { id: 'yld1', description: 'a send, sync or reply waits for the contact load again (the load holds the request line to its end)', file: 'src/ble/adapter.ts', tests: [...T.ble, ...T.device],
    edits: [["      this.mustNotBeError(err);\n    });\n    await done;", "      this.mustNotBeError(err);\n      await done;\n    });"]] },
  { id: 'yld2', description: 'contact frames that arrive while another request is in flight are not given to the load (never resumed after yielding)', file: 'src/ble/adapter.ts', tests: [...T.ble, ...T.device],
    edits: [["if (this.contactStream && (f.kind ===", "if (this.contactStream && !this.inflight && (f.kind ==="]] },
  { id: 'yld6', description: 'the load\'s silence bound restarts only on contact frames, not on any frame from the device', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["    this.contactStream?.alive();\n", ""]] },
  { id: 'yld3', description: 'a refresh during a load starts a second GET_CONTACTS', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["    if (this.contactsRun) return this.contactsRun;\n", ""]] },
  { id: 'yld4', description: 'a dropped link leaves the contact stream registered', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["    this.contactStream?.fail(new BleError('disconnected'));\n", ""]] },
  { id: 'yld5', description: 'the load is read by whatever request is in flight instead of by frame kind (a refused send ends it)', file: 'src/ble/adapter.ts', tests: T.ble,
    edits: [["    const cur = this.inflight;\n    if (!cur) {\n      this.strayFrames++;\n      return;\n    }\n    const v = cur.onFrame(f);", "    const cur = this.inflight;\n    if (!cur) {\n      this.strayFrames++;\n      return;\n    }\n    if (f.kind === 'error' && this.contactStream) this.contactStream.fail(new BleError('device_error'));\n    const v = cur.onFrame(f);"]] },
  { id: 'tmr9', description: 'BLE detection waits 3 s per step, not as long as the probe', file: 'src/device/detect.ts', tests: T.probe,
    edits: [["const timeout = opts.stepTimeoutMs ?? 8000;", "const timeout = opts.stepTimeoutMs ?? 3000;"]] },
  { id: 'bwr1', description: 'BLE detection starts a step\'s reply bound at the start of its write, not after the write completed', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["    const mark = frames.length;\n    try {\n      for (const u of unit) await writeBounded(u);", "    const mark = frames.length;\n    const started = Date.now();\n    try {\n      for (const u of unit) await writeBounded(u);"], ["const deadline = Date.now() + timeout;\n    let i = mark;", "const deadline = started + timeout;\n    let i = mark;"]] },
  { id: 'bwr2', description: 'BLE detection does not bound its writes (a write that waits for pairing forever hangs detection)', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["for (const u of unit) await writeBounded(u);", "for (const u of unit) await link.write(u);"]] },
  { id: 'bwr3', description: 'BLE detection bounds its writes by the reply wait (8 s) instead of the pairing-length bound', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["const writeMs = opts.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;", "const writeMs = opts.writeTimeoutMs ?? timeout;"]] },
  { id: 'bwr4', description: 'BLE detection never re-sends an unanswered hello after the query answers', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["if (env === null && !lost && !stalled && q) {", "if (false as boolean) {"]] },
  { id: 'bwr5', description: 'BLE detection re-sends the hello also after a Companion error frame (stock firmware)', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["if (env === null && !lost && !stalled && q) {", "if (!(env && 'env' in env) && !lost && !stalled && q) {"]] },
  { id: 'bwr6', description: 'BLE detection re-sends an unanswered hello up to three times (no single-retry limit)', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["if (env === null && !lost && !stalled && q) {", "for (let n = 0; n < 3 && env === null && !lost && !stalled && q; n++) {"]] },
  { id: 'bwr7', description: 'BLE detection re-sends the hello even when the device query was not answered', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["if (env === null && !lost && !stalled && q) {", "if (env === null && !lost && !stalled) {"]] },
  { id: 'bwr8', description: 'BLE detection carries on with its remaining steps after a write timeout (a write is still pending underneath)', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["    if (lost || stalled) return null;", "    if (lost) return null;"]] },
  { id: 'bwr9', description: 'a re-sent hello wipes the capabilities the device query added (messaging and contacts are lost)', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["        d.capabilities = [...d.capabilities, ...fromQuery.filter((c) => !d.capabilities.includes(c))];\n", ""]] },
  { id: 'bwr10', description: 'the re-sent hello reuses MECON transfer id 1', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["helloStep('rd-ble-2', 2,", "helloStep('rd-ble-2', 1,"]] },
  { id: 'bwr11', description: 'BLE detection reassembles all answers in one reassembler regardless of transfer id', file: 'src/device/detect.ts', tests: [...T.probe, 'src/device/bleSession.test.ts'],
    edits: [["    const xid = f[1] ?? 0;\n    let r = reasms.get(xid);", "    const xid = 0;\n    let r = reasms.get(xid);"]] },
  { id: 'tmr6', description: 'request() starts its reply timer before the writes (the old behaviour)', file: 'src/device/session.ts', tests: T.device,
    edits: [["    try {\n      // Each write is bounded", "    timer = setTimeout(() => fail(new BleError('response_timeout', `no answer to ${op}`)), timeoutMs);\n    try {\n      // Each write is bounded"],
      ["      timer = setTimeout(() => {\n        console.warn(`[reader] response_timeout: no answer to ${op} within ${timeoutMs} ms`);\n        fail(new BleError('response_timeout', `no answer to ${op}`));\n      }, timeoutMs);\n      return await answer;", "      return await answer;"]] },
  { id: 'tmr7', description: 'request() does not bound its writes', file: 'src/device/session.ts', tests: T.device,
    edits: [["              wt = setTimeout(() => {\n                console.warn(`[reader] write_timeout during", "              wt = setTimeout(() => {\n                if (true as boolean) return;\n                console.warn(`[reader] write_timeout during"]] },
  // Cold start with a hung session read
  { id: 'cold1', description: 'the app-start session read has no timeout', file: 'src/auth/AuthContext.tsx', tests: T.cold,
    edits: [["setTimeout(() => readCtl.abort(), SESSION_READ_TIMEOUT_MS)", "setTimeout(() => undefined, SESSION_READ_TIMEOUT_MS)"]] },
  { id: 'cold2', description: 'offline at start waits for the session read instead of showing the offline screen', file: 'src/App.tsx', tests: T.cold,
    edits: [["const offlineAtStart = status === 'loading' && !navigator.onLine;", "const offlineAtStart = false as boolean;"]] },

  // Live-event refetch gate
  { id: "rf1", description: "gate ignores a fetch already in flight", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["!this.fn || this.inflight || this.hidden()", "!this.fn || this.hidden()"]] },
  { id: "rf2", description: "gate never arms the trailing timer", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["if (this.timer === undefined) {", "if (false as boolean) {"]] },
  { id: "rf3", description: "gate does not serve a dirty mark when a fetch ends", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["    this.pump();\n  }\n\n  private cancelTimer", "  }\n\n  private cancelTimer"]] },
  { id: "rf4", description: "gate fetches while the page is hidden", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["this.inflight || this.hidden()) return;", "this.inflight) return;"]] },
  { id: "rf5", description: "gate window is zero", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["this.windowMs = o.windowMs ?? REFETCH_WINDOW_MS;", "this.windowMs = 0;"]] },
  { id: "rf6", description: "a 429 is not marked dirty (no retry)", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["      this.dirty = true;\n      // Too many failures in a row: stop retrying; the next event or a visible poke starts again.\n      if (out.failed && ++this.failures >= MAX_CONSECUTIVE_FAILURES) this.halted = true;\n      const after", "      // Too many failures in a row: stop retrying; the next event or a visible poke starts again.\n      if (out.failed && ++this.failures >= MAX_CONSECUTIVE_FAILURES) this.halted = true;\n      const after"]] },
  { id: "rf7", description: "Retry-After is ignored", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["Math.max(this.notBefore, this.now() + after)", "this.notBefore"]] },
  { id: "rf9", description: "a superseded fetch still settles the gate", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["if (g !== this.gen || this.disposed) return;", "if (this.disposed) return;"]] },
  { id: "rf10", description: "an explicit prompt waits for the window", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["      this.dirty = true;\n      return;\n    }\n    this.start(fn);\n  }\n\n  /** A resync", "      this.dirty = true;\n      return;\n    }\n    this.request(fn);\n  }\n\n  /** A resync"]] },
  { id: "rf11", description: "becoming visible does not serve the dirty mark", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["      convGate.poke();\n", ""]] },
  { id: "rf12", description: "a 429 on the conversation list becomes an error state", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["        if (isTooManyRequests(e) && mode !== 'more') {\n          // The Backend asked", "        if (false as boolean) {\n          // The Backend asked"]] },
  { id: "rf13", description: "a 429 on a messages fetch becomes an error state", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["        if (isTooManyRequests(e) && mode !== 'more') {\n          setMessages", "        if (false as boolean) {\n          setMessages"]] },
  { id: "rf14", description: "Retry-After is read as milliseconds, not seconds", file: 'src/api/client.ts', tests: T.refetch,
    edits: [["? ra * 1000 : null", "? ra : null"]] },
  { id: "rf15", description: "the event handler fetches the list without the gate", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["convGate.request(() => fetchConversations('first'));", "void fetchConversations('first');"]] },
  { id: "rf16", description: "the event handler fetches messages without the gate", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["      if (id) messagesGate(id).request(() => fetchMessages(id, 'first'));\n    } else if", "      if (id) void fetchMessages(id, 'first');\n    } else if"]] },
  { id: "rf17", description: "a resync fetches the list outside the gate", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["convGate.reset(() => fetchConversations('reset'));", "void fetchConversations('reset');"]] },
  { id: "rf18", description: "opening Chats goes through the window", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["loadConversations: () => convGate.prompt(", "loadConversations: () => convGate.request("]] },
  { id: "cm1", description: "load-more shares the refresh counter (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["const n = mode === 'more' ? ++seq.current.convMore : ++seq.current.conv;", "const n = ++seq.current.conv;"],
      ["const current = () => (mode === 'more' ? seq.current.convMore : seq.current.conv);", "const current = () => seq.current.conv;"]] },
  { id: "cm2", description: "a reset does not invalidate a conversations load-more", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["      if (mode === 'reset') seq.current.convMore++;\n", ""]] },
  { id: "cm3", description: "load-more shares the refresh counter (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["const key = mode === 'more' ? `${id}\\u0000more` : id;", "const key = id;"]] },
  { id: "cm5", description: "conversations load-more sets loadingMore with no cursor", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["conversationsRef.current.nextCursor : null;\n      if (mode === 'more' && !cursor) return;", "conversationsRef.current.nextCursor : null;"]] },
  { id: "cm6", description: "a conversations refresh ends a load-more in progress", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["            nextCursor: keepCursor ? c.nextCursor : page.next_cursor,\n            loadingMore: mode === 'first' ? c.loadingMore : false,\n            busy: mode === 'first' ? c.busy : false,\n            error: null,", "            nextCursor: keepCursor ? c.nextCursor : page.next_cursor,\n            loadingMore: false,\n            busy: mode === 'first' ? c.busy : false,\n            error: null,"]] },
  { id: "cm7", description: "a messages refresh ends a load-more in progress", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["              nextCursor: keepCursor ? c.nextCursor : page.next_cursor,\n              loadingMore: mode === 'first' ? c.loadingMore : false,", "              nextCursor: keepCursor ? c.nextCursor : page.next_cursor,\n              loadingMore: false,"]] },
  { id: "lm1", description: "a load-more answered 429 is not retried (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["if (mode !== 'more' || attempt > 0 || !isTooManyRequests(e) || n !== current()) throw e;", "if (true as boolean) throw e;"]] },
  { id: "lm2", description: "a load-more answered 429 is not retried (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["if (mode !== 'more' || attempt > 0 || !isTooManyRequests(e) || msgSeq.current.get(key) !== n) throw e;", "if (true as boolean) throw e;"]] },
  { id: "lm3", description: "the load-more retry ignores Retry-After", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["Math.min(Math.max(e.retryAfterMs ?? windowMs, 0), MAX_RETRY_DELAY_MS)", "windowMs"]] },
  { id: "lm4", description: "the load-more retry does not cap Retry-After", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["Math.min(Math.max(e.retryAfterMs ?? windowMs, 0), MAX_RETRY_DELAY_MS)", "Math.max(e.retryAfterMs ?? windowMs, 0)"]] },
  { id: "lm5", description: "the load-more retry waits nothing without Retry-After", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["e.retryAfterMs ?? windowMs", "e.retryAfterMs ?? 0"]] },
  { id: "lm6", description: "the first 429 of a load-more shows an error (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["            await sleep(loadMoreRetryDelay(e, refetchWindowMs));\n            if (n !== current()) return DROPPED;", "            setConversations((c) => ({ ...c, ...failure(e) }));\n            await sleep(loadMoreRetryDelay(e, refetchWindowMs));\n            if (n !== current()) return DROPPED;"]] },
  { id: "lm7", description: "the first 429 of a load-more shows an error (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["            await sleep(loadMoreRetryDelay(e, refetchWindowMs));\n            if (msgSeq.current.get(key) !== n) return DROPPED;", "            setMessages((m) => ({ ...m, [id]: { ...(m[id] ?? idle<Message>()), ...failure(e) } }));\n            await sleep(loadMoreRetryDelay(e, refetchWindowMs));\n            if (msgSeq.current.get(key) !== n) return DROPPED;"]] },
  { id: "lm8", description: "the load-more retry loops on 429 without a bound (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["mode !== 'more' || attempt > 0 || !isTooManyRequests(e) || n !== current()", "mode !== 'more' || !isTooManyRequests(e) || n !== current()"]] },
  { id: "lm9", description: "the load-more retry loops on 429 without a bound (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["mode !== 'more' || attempt > 0 || !isTooManyRequests(e) || msgSeq.current.get(key) !== n", "mode !== 'more' || !isTooManyRequests(e) || msgSeq.current.get(key) !== n"]] },
  { id: "lm10", description: "a superseded load-more retry still fetches (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["            await sleep(loadMoreRetryDelay(e, refetchWindowMs));\n            if (n !== current()) return DROPPED;", "            await sleep(loadMoreRetryDelay(e, refetchWindowMs));"]] },
  { id: "lm11", description: "a superseded load-more retry still fetches (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["            await sleep(loadMoreRetryDelay(e, refetchWindowMs));\n            if (msgSeq.current.get(key) !== n) return DROPPED;", "            await sleep(loadMoreRetryDelay(e, refetchWindowMs));"]] },
  { id: "lm12", description: "a load-more answered 429 twice stays quiet (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["        if (isTooManyRequests(e) && mode !== 'more') {\n          // The Backend asked", "        if (isTooManyRequests(e)) {\n          // The Backend asked"]] },
  { id: "lm13", description: "a load-more answered 429 twice stays quiet (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["        if (isTooManyRequests(e) && mode !== 'more') {\n          setMessages", "        if (isTooManyRequests(e)) {\n          setMessages"]] },
  { id: "lm15", description: "sign-out does not cancel a pending conversations load-more retry", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["    seq.current.convMore++;\n    setConversations(idle());", "    setConversations(idle());"]] },
  { id: "lm16", description: "the busy line never shows (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.chats,
    edits: [["            setConversations((c) => ({ ...c, busy: true }));\n", ""]] },
  { id: "lm17", description: "the busy line never shows (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.chats,
    edits: [["            setMessages((m) => ({ ...m, [id]: { ...(m[id] ?? idle<Message>()), busy: true } }));\n", ""]] },
  { id: "lm18", description: "the busy line stays after the retry starts (conversations)", file: 'src/messaging/MessagingContext.tsx', tests: T.chats,
    edits: [["            busy: mode === 'first' ? c.busy : false,\n            error: null,", "            busy: true,\n            error: null,"]] },
  { id: "lm19", description: "the busy line stays after the retry starts (messages)", file: 'src/messaging/MessagingContext.tsx', tests: T.chats,
    edits: [["              busy: mode === 'first' ? c.busy : false,\n              error: null,", "              busy: true,\n              error: null,"]] },
  { id: "lm20", description: "the busy line is not shown for the conversations list", file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["{available && conversations.nextCursor && conversations.busy && (", "{false as boolean && ("]] },
  { id: "lm21", description: "the busy line is not shown for messages", file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["{page?.nextCursor && page.busy && (", "{false as boolean && ("]] },
  { id: "er1", description: "a failed gated fetch is not counted as a failure (retried forever)", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["failed: true };", "failed: false };"]] },
  { id: "er2", description: "a 5xx on the conversation list is not retried", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["          ...failure(e),\n        }));\n        return retry;", "          ...failure(e),\n        }));"]] },
  { id: "er3", description: "a 5xx on a messages fetch is not retried", file: 'src/messaging/MessagingContext.tsx', tests: T.refetch,
    edits: [["          };\n        });\n        return retry;\n      }", "          };\n        });\n      }"]] },
  { id: "er4", description: "the failure cap never trips", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [[">= MAX_CONSECUTIVE_FAILURES) this.halted = true;", ">= 1e9) this.halted = true;"]] },
  { id: "er5", description: "a new event does not clear a halt", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["    this.dirty = true;\n    this.resume();\n    this.pump();", "    this.dirty = true;\n    this.pump();"]] },
  { id: "er6", description: "becoming visible does not clear a halt", file: 'src/messaging/refetchGate.ts', tests: T.refetch,
    edits: [["  poke(): void {\n    this.resume();\n", "  poke(): void {\n"]] },
  // Relay: sent via a repeater
  { id: 'rly1', description: 'a held relayed attempt shows the raw token instead of the plain reason', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["if (relay) {\n        const until", "if (false as boolean) {\n        const until"]] },
  { id: 'rly2', description: 'a held relayed attempt never shows when it gives up', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["s.expires_at ? ` It gives up", "false as boolean ? ` It gives up"]] },
  { id: 'rly3', description: 'relay_lost is shown as the raw token', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["if (detail.startsWith('relay_lost:')) {", "if (false as boolean) {"]] },
  { id: 'rly4', description: 'no_eligible_relay is shown as the raw token', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["if (detail.startsWith('no_eligible_relay:')) {", "if (false as boolean) {"]] },
  { id: 'rly5', description: 'relay_no_longer_eligible is shown as the raw token', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["if (detail.startsWith('relay_no_longer_eligible:')) {", "if (false as boolean) {"]] },
  { id: 'rly6', description: 'a transmitted relayed attempt does not say it was sent via the repeater', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["        relayNote: relay ? `Sent via ${relay}.` : undefined,\n        label: 'Transmitted',", "        label: 'Transmitted',"]] },
  { id: 'rly7', description: 'a queued relayed attempt does not say it is going via the repeater', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["tone: 'pending', relayNote: relay ? `Going via ${relay}.` : undefined }", "tone: 'pending' }"]] },
  { id: 'rly8', description: 'the history shows a heard or relay label on an inbound message', file: 'src/routes/ChatsPage.tsx', tests: T.send,
    edits: [["if (m.direction !== 'outbound') return null;", "if (false as boolean) return null;"]] },
  { id: 'rly9', description: 'a relayed message without heard does not name the repeater', file: 'src/routes/ChatsPage.tsx', tests: T.send,
    edits: [["return m.relay_origin ? `Sent via ${m.relay_origin.label}` : null;", "return null;"]] },
  { id: 'rly10', description: 'a relayed message keeps the plain Sent lead instead of Sent via the repeater', file: 'src/routes/ChatsPage.tsx', tests: T.send,
    edits: [["const lead = m.relay_origin ? `Sent via ${m.relay_origin.label}` : 'Sent';", "const lead = 'Sent';"]] },
  { id: 'rly11', description: 'contact_not_held is shown as the raw token', file: 'src/messaging/attemptStatus.ts', tests: T.send,
    edits: [["if (detail.startsWith('contact_not_held:')) {", "if (false as boolean) {"]] },
  // Web Push: sign-out clean-up, re-registration, the notification click, CSRF on DELETE and PATCH
  { id: 'wp1', description: 'sign-out does not clean up push', file: 'src/auth/AuthContext.tsx', tests: T.push,
    edits: [['    await pushOnSignOut(api, browserPushEnv());\n', '']] },
  { id: 'wp2', description: 'a start does not register the subscription again', file: 'src/auth/AuthContext.tsx', tests: T.push,
    edits: [['    void syncPush(api, browserPushEnv()).catch(() => undefined);\n', '']] },
  { id: 'wp3', description: 'sign-out leaves the browser subscribed', file: 'src/push/webPush.ts', tests: T.push,
    edits: [['    try {\n      await sub.unsubscribe();\n    } catch {', '    try {\n      void sub;\n    } catch {']] },
  { id: 'wp4', description: 'turning off deletes the first subscription, not the current one', file: 'src/push/webPush.ts', tests: T.push,
    edits: [['  const current = list.items.find((s) => s.current);', '  const current = list.items[0];']] },
  { id: 'wp5', description: 'a notification click opens any URL', file: 'src/sw/sw.js', tests: T.push,
    edits: [["return typeof url === 'string' && /^\\/(chats|settings)(\\/|$)/.test(url) ? url : '/chats';", "return typeof url === 'string' ? url : '/chats';"]] },
  { id: 'wp6', description: 'a focused tab showing the conversation still gets a sounding notification', file: 'src/sw/sw.js', tests: T.push,
    edits: [['if (c.focused && new URL(c.url).pathname === n.options.data.url) quiet = true;', 'if (c.focused && new URL(c.url).pathname === n.options.data.url) quiet = false;']] },
  { id: 'wp13', description: 'the silent notification is left open', file: 'src/sw/sw.js', tests: T.push,
    edits: [['  for (const shown of await self.registration.getNotifications({ tag: n.options.tag })) shown.close();', '']] },
  { id: 'wp7', description: 'write() sends DELETE and PATCH as POST', file: 'src/api/client.ts', tests: T.push,
    edits: [["        method: init.method ?? 'POST',", "        method: 'POST',"]] },
  { id: 'wp8', description: 'the push key is read without the capability check', file: 'src/api/client.ts', tests: T.push,
    edits: [["    async getPushKey() {\n      need('web_push');", '    async getPushKey() {']] },
  { id: 'wp9', description: 'a stale key is never retried', file: 'src/push/webPush.ts', tests: T.push,
    edits: [["if (!retried && e instanceof ApiError && e.status === 422 && e.code === 'invalid') {", "if (false as boolean) {"]] },
  { id: 'wp10', description: 'an iPhone outside the home screen is reported supported', file: 'src/push/webPush.ts', tests: T.push,
    edits: [["  if (env.isIos && !env.isStandalone) return 'needs-install';\n", '']] },
  { id: 'wp11', description: 'a delete answered 404 is an error', file: 'src/api/client.ts', tests: T.push,
    edits: [['if (!res.ok && res.status !== 404) throw await readError(res);', 'if (!res.ok) throw await readError(res);']] },
  { id: 'wp12', description: 'the Settings panel sends no expected revision', file: 'src/push/PushSettings.tsx', tests: T.push,
    edits: [['await api.updatePushPreferences({ ...body, expected_revision: state.prefs.revision });', 'await api.updatePushPreferences({ ...body });']] },
  // Contact writes (Backend path): capability gate, Idempotency-Key, ambiguity, revision, follow loop
  { id: 'cw1', description: 'a contact device write sends no Idempotency-Key', file: 'src/api/client.ts', tests: T.contacts,
    edits: [["          'Idempotency-Key': key,\n", ""]] },
  { id: 'cw2', description: 'add and remove contact skip the contact_channel_writes check', file: 'src/api/client.ts', tests: T.contacts,
    edits: [["    need('contact_channel_writes');\n    const ctl = new AbortController();", "    const ctl = new AbortController();"]] },
  { id: 'cw3', description: 'updateContact skips the contact_channel_writes check', file: 'src/api/client.ts', tests: T.contacts,
    edits: [["    async updateContact(contactId, update) {\n      need('contact_channel_writes');", "    async updateContact(contactId, update) {"]] },
  { id: 'cw4', description: 'a 5xx on a contact device write is a refusal, not ambiguous', file: 'src/api/client.ts', tests: T.contacts,
    edits: [["if (res.status >= 500) throw new AmbiguousSendError(new ApiError(res.status, null, 'Server error on a device write'));", "if (res.status >= 500) throw new ApiError(res.status, null, 'Server error on a device write');"]] },
  { id: 'cw5', description: 'a network error on a contact device write is a refusal, not ambiguous', file: 'src/api/client.ts', tests: T.contacts,
    edits: [["      if (e instanceof ApiError) throw e;\n      throw new AmbiguousSendError(e);\n    } finally {", "      throw e;\n    } finally {"]] },
  { id: 'cw6', description: 'a 2xx without a device write is taken as an outcome', file: 'src/api/client.ts', tests: T.contacts,
    edits: [["if (!parsed || typeof parsed !== 'object' || !parsed.device_write || typeof parsed.device_write.id !== 'string') {", "if (false as boolean) {"]] },
  { id: 'cw7', description: 'Check again mints a new Idempotency-Key', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["if (rec.req !== null) void run(rec.key, rec.req);", "if (rec.req !== null) void run(newWriteKey(), rec.req);"]] },
  { id: 'cw8', description: 'an ambiguous contact write is shown as refused', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["if (e instanceof AmbiguousSendError) patch(key, { phase: 'unknown' });\n        else ", ""]] },
  { id: 'cw9', description: 'an ambiguous contact write is resent automatically with a new key', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["if (e instanceof AmbiguousSendError) patch(key, { phase: 'unknown' });", "if (e instanceof AmbiguousSendError) { patch(key, { phase: 'unknown' }); setTimeout(() => void run(newWriteKey(), req), 1000); }"]] },
  { id: 'cw10', description: 'write controls are shown without contact_channel_writes', file: 'src/routes/ContactsPage.tsx', tests: T.contacts,
    edits: [["const writes = available && session?.capabilities.contact_channel_writes === 'available';", "const writes = available;"]] },
  { id: 'cw11', description: 'a label or favourite PATCH omits expected_revision', file: 'src/routes/ContactsPage.tsx', tests: T.contacts,
    edits: [["        ...(typeof c.revision === 'number' ? { expected_revision: c.revision } : {}),\n", ""]] },
  { id: 'cw12', description: 'a revision_conflict does not read the list again', file: 'src/routes/ContactsPage.tsx', tests: T.contacts,
    edits: [["check the contact and try again.`);\n        loadContacts();", "check the contact and try again.`);"]] },
  { id: 'cw13', description: 'the queued-write follow loop has no deadline', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["if (Date.now() >= deadline) {", "if (deadline < 0) {"]] },
  { id: 'cw14', description: 'the follow loop keeps going after unmount', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["      following.current = false;\n      clearTimeout(timer);", "      clearTimeout(timer);"]] },
  { id: 'cw15', description: 'with several Companions the first is chosen for the user', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["(idents.find((i) => i.id === picked) ?? null)", "(idents.find((i) => i.id === picked) ?? idents[0] ?? null)"]] },
  { id: 'cw16', description: 'an identity that may not use its Companion is offered for a write', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["return items.filter((i) => i.can_send && i.device_id !== null);", "return items.filter((i) => i.device_id !== null);"]] },
  { id: 'cw17', description: 'an identity without a device is offered for a write', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["return items.filter((i) => i.can_send && i.device_id !== null);", "return items.filter((i) => i.can_send);"]] },

  // Channel writes: the capability gate, CSRF and the Idempotency-Key, the write-only key, the
  // Backend's sharing grant, the leave confirmation, the device outcome with its slot.
  { id: 'ch1', description: 'the channel catalogue is read without the contact_channel_writes check', file: 'src/api/client.ts', tests: T.channels,
    edits: [["    async listChannelCatalogue() {\n      need('contact_channel_writes');", "    async listChannelCatalogue() {"]] },
  { id: 'ch2', description: 'an invite is minted without the contact_channel_writes check', file: 'src/api/client.ts', tests: T.channels,
    edits: [["    async createChannelInvite(channelId, req) {\n      need('contact_channel_writes');", "    async createChannelInvite(channelId, req) {"]] },
  { id: 'ch3', description: 'an invite is minted without the CSRF token', file: 'src/api/client.ts', tests: T.channels,
    edits: [["res = await write(`/channels/${encodeURIComponent(channelId)}/invites`, {", "res = await send(`/channels/${encodeURIComponent(channelId)}/invites`, {"]] },
  { id: 'ch4', description: 'a channel key is put in the URL of the add', file: 'src/api/client.ts', tests: T.channels,
    edits: [["return deviceWrite<ChannelWrite>('/channels', 'POST', key, req);", "return deviceWrite<ChannelWrite>(req.source.kind === 'key' ? `/channels?key=${req.source.key}` : '/channels', 'POST', key, req);"]] },
  { id: 'ch5', description: 'a lost invite answer is a refusal, not ambiguous', file: 'src/api/client.ts', tests: T.channels,
    edits: [["if (res.status >= 500) throw new AmbiguousSendError(new ApiError(res.status, null, 'Server error on an invite'));", "if (res.status >= 500) throw new ApiError(res.status, null, 'Server error on an invite');"]] },
  { id: 'ch6', description: 'an answer that is not an invite link is shown as an invite', file: 'src/api/client.ts', tests: T.channels,
    edits: [["if (!invite || typeof invite.invite !== 'string' || !INVITE_LINK.test(invite.invite)) {", "if (!invite || typeof invite.invite !== 'string') {"]] },
  { id: 'ch7', description: 'channel write controls are shown without contact_channel_writes', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["const writes = available && session?.capabilities.contact_channel_writes === 'available';", "const writes = available;"]] },
  { id: 'ch8', description: 'the key input is not cleared after the add is submitted', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["    setName('');\n    setKey('');", "    setName('');"]] },
  { id: 'ch9', description: 'a key that is not 32 lower-case hex digits is sent', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["if (trimmedName !== '' && !nameTooLong && CHANNEL_KEY.test(keyHex)) {", "if (trimmedName !== '' && !nameTooLong && keyHex !== '') {"]] },
  { id: 'ch10', description: 'the key is not lower-cased before it is sent', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["const keyHex = key.trim().toLowerCase();", "const keyHex = key.trim();"]] },
  { id: 'ch11', description: 'a channel name over 32 UTF-8 bytes is sent', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["const nameTooLong = utf8Bytes(trimmedName) > CHANNEL_NAME_MAX_BYTES;", "const nameTooLong = trimmedName.length > CHANNEL_NAME_MAX_BYTES;"]] },
  { id: 'ch12', description: 'Share is offered for a channel the Backend does not grant sharing', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["const mayShare = ch.can_share === true;", "const mayShare = true;"]] },
  { id: 'ch13', description: 'Leave sends at once, without the confirmation naming the Companion', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["                setPicked('');\n                setMsg(null);\n                setMode('leave');", "                if (idents[0]) onLeave(ch, idents[0]);"]] },
  { id: 'ch14', description: 'the applied slot of a channel write is not shown', file: 'src/writes/deviceWrites.tsx', tests: T.channels,
    edits: [["{write.slot != null && <span className=\"attempt-detail\"> In slot {write.slot}.</span>}", ""]] },
  { id: 'ch15', description: 'a refused or applied write keeps its request (and a channel key) in memory', file: 'src/writes/deviceWrites.tsx', tests: T.writes,
    edits: [["patch(key, { phase: 'accepted', write: w, req: null });", "patch(key, { phase: 'accepted', write: w });"]] },
  { id: 'ch16', description: 'the invite shows no use limit', file: 'src/routes/ChannelsPage.tsx', tests: T.channels,
    edits: [["{invite.max_uses === 1 ? 'Single use.' : `Up to ${invite.max_uses} uses.`}", ""]] },
  { id: 'dpf1', description: 'a device path that needs a contact picked is chosen over the Backend', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["avail.find((p): p is LocalPath => p !== 'backend' && ready.includes(p));", "avail.find((p): p is LocalPath => p !== 'backend');"]] },
  { id: 'dpf2', description: 'a ready device path is not preferred over the Backend', file: 'src/messaging/localPath.ts', tests: T.send,
    edits: [["  if (direct) return direct;\n", ""]] },
  { id: 'dpf3', description: 'a device default that goes away is silently replaced by the Backend', file: 'src/routes/SendPathControls.tsx', tests: T.send,
    edits: [["const wanted = picked ?? heldPath ?? defaultPath(", "const wanted = picked ?? defaultPath("]] },
  { id: 'dpf4', description: "a device hold follows the user to another sender", file: 'src/routes/SendPathControls.tsx', tests: T.send,
    edits: [["const heldPath = held && held.sender === senderId ? held.path : null;", "const heldPath = held ? held.path : null;"]] },
  { id: 'dpf5', description: "the summary does not say that a device send goes in the device's own region", file: 'src/routes/ChatsPage.tsx', tests: T.send,
    edits: [["{path.route && path.route.path !== 'backend' && (", "{false && ("]] },

  // Composer text budget: a text over a known budget is refused before it is sent, never cut or split
  { id: 'bud1', description: 'Send stays enabled for a text over the budget', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [[" || line.over || scopeBlocked}", " || scopeBlocked}"]] },
  // Region scope: never widened or dropped by the Reader
  { id: 'scp1', description: 'a scope wider than the default is sent without the confirmation', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["((scope.needsConfirm && !pick?.widerConfirmed) || options.scopeRefused || scope.pickGone)", "(options.scopeRefused || scope.pickGone)"]] },
  { id: 'scp2', description: 'send again drops the scope of the first send', file: 'src/messaging/MessagingContext.tsx', tests: T.send,
    edits: [["next = startAttempt(old.draftId, { identity_id, target, content, ...(scope_id ? { scope_id } : {}) });", "next = startAttempt(old.draftId, { identity_id, target, content });"]] },
  { id: 'scp3', description: 'a chosen scope is dropped instead of refused where the extensions are not served', file: 'src/messaging/MessagingContext.tsx', tests: T.send,
    edits: [["      if (scopeId && caps?.send_extensions !== 'available') {\n        return { ok: false, reason: 'This Backend cannot send in a chosen region.' };\n      }\n", ""]] },
  { id: 'scp4', description: 'the chosen scope is not sent', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["{ scopeId: onBackend ? (scope.chosen?.id ?? null) : null }", "{ scopeId: null }"]] },
  { id: 'scp5', description: 'a scope the Backend refused does not block the send', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["((scope.needsConfirm && !pick?.widerConfirmed) || options.scopeRefused || scope.pickGone)", "((scope.needsConfirm && !pick?.widerConfirmed) || scope.pickGone)"]] },
  { id: 'scp6', description: 'a pick that is no longer offered does not block the send', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [[" || options.scopeRefused || scope.pickGone);", " || options.scopeRefused);"]] },
  { id: 'scp7', description: 'a pick that is no longer offered falls back to the default', file: 'src/messaging/regionScope.ts', tests: T.chats,
    edits: [["const chosen = scopes.find((s) => s.id === picked) ?? null;", "const chosen = scopes.find((s) => s.id === picked) ?? fallback;"]] },
  // A thread that changes height (a phone keyboard): at the newest message it stays there; reading older history, it keeps its place
  { id: 'rsz1', description: 'a reader in older history is moved to the newest message when the thread changes height', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["      if (atBottom.current) el.scrollTop = el.scrollHeight;", "      el.scrollTop = el.scrollHeight;"]] },
  { id: 'rsz2', description: 'the thread is not watched for height changes', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["    ro.observe(el);\n", ""]] },
  { id: 'snd1', description: 'Send is enabled before anyone is chosen to send', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["disabled={!chosen || text.trim() === ''", "disabled={text.trim() === ''"]] },
  { id: 'snd2', description: 'a receive-only identity is offered as a sender', file: 'src/messaging/sender.ts', tests: T.chats,
    edits: [["i.send_authorization !== 'receive_only' && ", ""]] },
  { id: 'snd3', description: 'with no primary marked, the first identity is chosen anyway', file: 'src/messaging/sender.ts', tests: T.chats,
    edits: [["(extensions ? null : (i.offered[0] ?? null))", "(i.offered[0] ?? null)"]] },
  { id: 'snd4', description: "the device's identity is chosen even when it is not offered", file: 'src/messaging/sender.ts', tests: T.chats,
    edits: [["byId(i.ownedByDevice?.id ?? null)", "i.ownedByDevice"]] },
  { id: 'bud2', description: 'a submit of a text over the budget is not refused', file: 'src/routes/ChatsPage.tsx', tests: T.chats,
    edits: [["if (!path.route || !chosen || line.over || scopeBlocked) return;", "if (!path.route || !chosen || scopeBlocked) return;"]] },
  { id: 'bud3', description: 'the budget counts characters, not UTF-8 bytes', file: 'src/messaging/textBudget.ts', tests: T.chats,
    edits: [["return utf8.encode(text).length;", "return text.length;"]] },
  { id: 'bud4', description: 'one byte over the budget is let through', file: 'src/messaging/textBudget.ts', tests: T.chats,
    edits: [["if (left >= 0) return", "if (left >= -1) return"]] },
  { id: 'bud5', description: "a device path uses the Backend's budget instead of the firmware's", file: 'src/messaging/textBudget.ts', tests: T.chats,
    edits: [["if (i.path === 'backend') {", "if (i.path !== null) {"]] },
  { id: 'mis1', description: "the sender's own device is reported as not its own", file: 'src/messaging/localPath.ts', tests: T.paths,
    edits: [["    if (ownsIdentity(d, chosen)) continue;\n", ""]] },
  { id: 'mis2', description: "a device's identity is named although two offered identities share its prefix", file: 'src/messaging/localPath.ts', tests: T.paths,
    edits: [["deviceIdentity: owners.length === 1 ? owners[0]! : null", "deviceIdentity: owners[0] ?? null"]] },
  { id: 'mis3', description: "the composer does not offer the device's own identity as a choice", file: 'src/routes/ChatsPage.tsx', tests: T.paths,
    edits: [["initial: undefined, offered: sendable });", "initial: undefined });"]] },
  // Fleet tab: shown only for a session role that is available; hidden and unrouted otherwise
  { id: 'flt1', description: 'Fleet shows whatever the session roles say', file: 'src/tabs.ts', tests: T.tabs,
    edits: [["TABS.filter((t) => !t.roles || hasRole(capabilities, t.roles))", "TABS.filter(() => true)"]] },
  { id: 'flt2', description: 'any role state other than unavailable shows Fleet', file: 'src/tabs.ts', tests: T.tabs,
    edits: [["capabilities?.[r] === 'available'", "capabilities?.[r] !== 'unavailable'"]] },
  // Settings menu: role-gated sections, hidden and redirected otherwise
  { id: 'set1', description: 'Fleet Settings shows to every session', file: 'src/routes/SettingsPage.tsx', tests: T.settings,
    edits: [["{ id: 'fleet', label: 'Fleet Settings', roles: ['fleet'] }", "{ id: 'fleet', label: 'Fleet Settings' }"]] },
  { id: 'set2', description: 'User Admin and System Settings show to every session', file: 'src/routes/SettingsPage.tsx', tests: T.settings,
    edits: [["{ id: 'users', label: 'User Admin', roles: ['admin'] }", "{ id: 'users', label: 'User Admin' }"], ["{ id: 'system', label: 'System Settings', roles: ['admin'] }", "{ id: 'system', label: 'System Settings' }"]] },
  { id: 'set3', description: 'a forbidden role counts as available for Settings sections', file: 'src/tabs.ts', tests: T.settings,
    edits: [["return roles.some((r) => capabilities?.[r] === 'available');", "return roles.some((r) => capabilities?.[r] === 'available' || capabilities?.[r] === 'forbidden');"]] },
  { id: 'set4', description: 'a gated Settings route renders instead of redirecting', file: 'src/routes/SettingsPage.tsx', tests: T.settings,
    edits: [["if (!section || (section.roles && !hasRole(session?.capabilities, section.roles))) return <Navigate to=\"/settings\" replace />;", "if (!section) return <Navigate to=\"/settings\" replace />;"]] },
  // Compact rows (Issue #182, UX-25). jsdom does no layout: these are caught by the stylesheet and row tests, and
  // e2e/compact.spec.ts measures the same rows in a browser.
  { id: 'cmp1', description: 'a row name is not truncated with an ellipsis', file: 'src/styles/app.css', tests: T.compact,
    edits: [['.row-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight', '.row-title { flex: 1 1 auto; min-width: 0; overflow: hidden; font-weight']] },
  { id: 'cmp2', description: 'a row line may wrap', file: 'src/styles/app.css', tests: T.compact,
    edits: [['gap: var(--space-2); white-space: nowrap; min-width: 0; margin: 0; }', 'gap: var(--space-2); min-width: 0; margin: 0; }']] },
  { id: 'cmp3', description: 'a conversation row drops the single-line rule', file: 'src/routes/ChatsPage.tsx', tests: T.compact,
    edits: [['className="conv row-line">\n              <span className="conv-title row-title">{c.title}', 'className="conv">\n              <span className="conv-title row-title">{c.title}']] },
  { id: 'cmp4', description: "a device's further facts go back to a line each", file: 'src/devices/ManagedDevices.tsx', tests: T.compact,
    edits: [['<p className="row-sub">', '<p className="state-body">']] },
  { id: 'flt3', description: 'a direct /fleet renders the workspace when the session does not show the tab', file: 'src/routes/FleetPage.tsx', tests: T.tabs,
    edits: [["if (!visibleTabs(session?.capabilities).some((t) => t.id === 'fleet')) return <FleetRefused />;", "if (false as boolean) return <FleetRefused />;"]] },
  // Fleet workspace, slice 1: the read-only inventory
  { id: 'fws1', description: 'the Fleet gate passes for any visible tab, not the Fleet tab', file: 'src/routes/FleetPage.tsx', tests: T.fleet,
    edits: [["some((t) => t.id === 'fleet')) return <FleetRefused />;", "some((t) => t.id !== 'fleet')) return <FleetRefused />;"]] },
  { id: 'fws2', description: 'device reads run ten at a time', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [['export const GET_DEVICE_CONCURRENCY = 4;', 'export const GET_DEVICE_CONCURRENCY = 10;']] },
  { id: 'fws3', description: 'mapBounded ignores its limit', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [['Array.from({ length: Math.min(limit, items.length) }, worker)', 'Array.from({ length: items.length }, worker)']] },
  { id: 'fws4', description: 'a fact an older Backend does not report shows a value', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["  if (!facts) return NOT_REPORTED;\n  switch (fact) {", "  if (!facts) return 'Online';\n  switch (fact) {"]] },
  { id: 'fws5', description: 'a Backend that does not serve device management is shown as an empty fleet', file: 'src/fleet/useFleetInventory.ts', tests: T.fleet,
    edits: [["if (e instanceof DmNotServedError) setInventory({ status: 'not_served' });", "if (e instanceof DmNotServedError) setInventory({ status: 'ready', source: 'capabilities', caps: { contract: '', caller: { user_id: '', is_admin: false, owned_fleets: [] }, features: [], devices: [] }, details: {} });"]] },
  { id: 'fws6', description: 'a refused capabilities read is shown as an empty fleet', file: 'src/fleet/useFleetInventory.ts', tests: T.fleet,
    edits: [["else if (e instanceof ApiError && e.status === 403) setInventory({ status: 'refused', ...errorText(e) });", "else if (e instanceof ApiError && e.status === 403) setInventory({ status: 'ready', source: 'capabilities', caps: { contract: '', caller: { user_id: '', is_admin: false, owned_fleets: [] }, features: [], devices: [] }, details: {} });"]] },
  { id: 'fws7', description: 'a refused device read is shown as unknown, not as a refusal', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [['if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {', 'if (false as boolean) {']] },
  { id: 'fws8', description: 'a descending sort sorts ascending', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["const sign = dir === 'ascending' ? 1 : -1;", 'const sign = 1;']] },
  { id: 'fws9', description: 'versions are sorted as text, not as numbers', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["{ numeric: true, sensitivity: 'base' }", "{ sensitivity: 'base' }"]] },
  { id: 'fws10', description: 'the fleet selector does not filter', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [['    if (q.fleet !== null && row.caps.fleet_id !== q.fleet) return false;\n', '']] },
  { id: 'fws11', description: 'a device assigned to the caller in another fleet is listed as theirs', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["owned.has(d.fleet_id) || d.principals.includes('fleet_owner')", 'true']] },
  { id: 'fws12', description: 'the fleet selector shows for a single fleet', file: 'src/routes/FleetPage.tsx', tests: T.fleet,
    edits: [['        {fleets.length > 1 && (', '        {fleets.length > 0 && (']] },
  { id: 'fws13', description: 'a device read is made when the capabilities do not allow it', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["if (read === 'available') return { kind: 'loading' };", "if (read !== 'unsupported') return { kind: 'loading' };"]] },
  { id: 'fws14', description: 'a stale value is shown as current', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["const stale = detail.kind === 'stale' ? ' (stale)' : '';", "const stale = '';"]] },
  { id: 'fws15', description: 'the last known state is shown as current connectivity', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["`${view.online ? 'Online' : 'Offline'} when last known${stale}`", "`${view.online ? 'Online' : 'Offline'}${stale}`"]] },
  { id: 'fws16', description: 'an Instance Admin who owns no fleet is told the fleets are empty', file: 'src/routes/FleetPage.tsx', tests: T.fleet,
    edits: [['  if (ownsNone) {', '  if (false as boolean) {']] },
  { id: 'fws17', description: 'one failed device read stops the other reads', file: 'src/fleet/useFleetInventory.ts', tests: T.fleet,
    edits: [['land(id, failedDetail(e, last.current[id]));', 'throw e;']] },
  { id: 'fws18', description: 'a device read that failed with no earlier view is shown as not offered, not unknown', file: 'src/fleet/inventory.ts', tests: T.fleet,
    edits: [["if (previous && (previous.kind === 'ready' || previous.kind === 'stale')) return { kind: 'stale', view: previous.view, message };", "if (previous && (previous.kind === 'ready' || previous.kind === 'stale')) return { kind: 'stale', view: previous.view, message };\n  if (e instanceof ApiError) return { kind: 'not_offered' };"]] },
  // Fleet workspace: the inventory read (device management draft.5's fleet reads)
  { id: 'fwi1', description: 'any failure of the list of fleets falls back to the capabilities read', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetInv,
    edits: [['if (e instanceof DmNotServedError) await fromCapabilities();\n        else failed(e);', 'await fromCapabilities();']] },
  { id: 'fwi2', description: 'a Backend that serves the fleet reads is read through the capabilities', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetInv,
    edits: [['await fromInventory(list);', 'await fromCapabilities();']] },
  { id: 'fwi3', description: 'a fleet stops after its first page', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [["if (answer.next_cursor === null) return { outcome: 'complete', items };", "return { outcome: 'complete', items };"]] },
  { id: 'fwi4', description: 'the next page is asked without the cursor', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['    cursor = answer.next_cursor;\n', '']] },
  { id: 'fwi5', description: 'the page cap is five times larger', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['page < INVENTORY_PAGE_CAP; page++', 'page < INVENTORY_PAGE_CAP * 5; page++']] },
  { id: 'fwi6', description: 'a fleet stopped at the page cap is shown as read to the end', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetInv,
    edits: [["state: { kind: read.outcome === 'capped' ? 'capped' : 'ready' }", "state: { kind: 'ready' }"]] },
  { id: 'fwi7', description: 'the page cap is not said in the UI', file: 'src/routes/FleetPage.tsx', tests: T.fleetInv,
    edits: [["    case 'capped':\n      return `", "    case 'capped':\n      return null;\n      return `"]] },
  { id: 'fwi8', description: 'pages are asked without a limit', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['{ cursor, limit: INVENTORY_PAGE_LIMIT }', '{ cursor }']] },
  { id: 'fwi9', description: 'a last-heard time never reported is shown as a time', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['facts.last_heard_at === null ? NOT_REPORTED : formatBackendTime(facts.last_heard_at)', 'formatBackendTime(facts.last_heard_at ?? 0)']] },
  { id: 'fwi10', description: 'a battery report with neither percentage nor voltage is shown as a value', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [["return parts.length ? parts.join(', ') : null;", "return parts.join(', ');"]] },
  { id: 'fwi11', description: 'an uptime never reported is estimated as zero', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['facts.uptime === null ? NOT_REPORTED : `${formatDuration(facts.uptime.seconds)}', 'facts.uptime === null ? formatDuration(0) : `${formatDuration(facts.uptime.seconds)}']] },
  { id: 'fwi12', description: 'packet counts never reported are shown as zeros', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [["if (p === null) return NOT_REPORTED;", "if (p === null) return '0 / 0 / 0';"]] },
  { id: 'fwi13', description: 'a refused fleet is shown as a failed read, not a refusal', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetInv,
    edits: [['        if (reason) {', '        if (false as boolean) {']] },
  { id: 'fwi14', description: 'a 404 on a fleet is not a refusal', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [["  if (e instanceof ApiError && e.status === 404) return 'not_found';\n", '']] },
  { id: 'fwi15', description: 'one refused fleet fails the whole inventory', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetInv,
    edits: [["          land({ fleet, state: { kind: 'refused', reason, message, requestId }, items: [], stale: null });\n          return;", "          failed(read.error);\n          live = false;\n          return;"]] },
  { id: 'fwi16', description: 'a refused fleet with no other devices is shown as "no devices"', file: 'src/routes/FleetPage.tsx', tests: T.fleetInv,
    edits: [["const pending = inventory.source === 'inventory' && inventory.fleets.some((l) => l.state.kind !== 'ready');", 'const pending = false;']] },
  // Fleet workspace, slice 2: the device page's reads, job history and audit
  { id: 'fwr1', description: 'a dispatched read is shown as success', file: 'src/fleet/reads.ts', tests: T.fleetDev,
    edits: [["return 'Sent to the device, no answer yet. Sent is not done.';", "return 'Succeeded.';"]] },
  { id: 'fwr2', description: 'silence (polling gave up) is shown as done', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['const done = isTerminal(job);', 'const done = isTerminal(job) || stale;']] },
  { id: 'fwr3', description: 'a job still open when polling gives up is shown as succeeded', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['          onJob(job, true);\n          return;', "          onJob({ ...job, state: 'succeeded' }, true);\n          return;"]] },
  { id: 'fwr4', description: 'the cancel is offered on a finished job', file: 'src/fleet/reads.ts', tests: T.fleetDev,
    edits: [['if (isTerminal(job) || job.cancel_requested_at !== null) return false;', 'if (job.cancel_requested_at !== null) return false;']] },
  { id: 'fwr5', description: 'the cancel is offered on any dispatched job, a read too', file: 'src/fleet/reads.ts', tests: T.fleetDev,
    edits: [["return job.operation === 'firmware.update' && !!job.update && CANCELLABLE_PHASES.has(job.update.phase);", 'return true;']] },
  { id: 'fwr6', description: 'a second cancel is offered while the first is pending', file: 'src/fleet/reads.ts', tests: T.fleetDev,
    edits: [['if (isTerminal(job) || job.cancel_requested_at !== null) return false;', 'if (isTerminal(job)) return false;']] },
  { id: 'fwr7', description: 'polling does not stop when the page goes away', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['      alive.current = false;\n      for (const t of pending) clearTimeout(t);\n      pending.clear();\n', '']] },
  { id: 'fwr8', description: 'polling never gives up', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['if (Date.now() - startedAt >= JOB_POLL_LIMIT_MS) {', 'if (false as boolean) {']] },
  { id: 'fwr9', description: 'a refused or failed section hides the whole device page', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['  return (\n    <>\n      {!online && <p className="notice">You are offline. Reads start again', "  if (jobs.status === 'error' || jobs.status === 'refused' || offers.status === 'refused') return <Forbidden title=\"Refused\" body=\"The Backend refused a read of this device.\" />;\n  return (\n    <>\n      {!online && <p className=\"notice\">You are offline. Reads start again"]] },
  { id: 'fwr10', description: 'an unsupported read is shown with a button', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [["if (offer.kind !== 'available') return <OfferText offer={offer} noun={spec.noun} />;", "if (offer.kind !== 'available' && offer.kind !== 'unsupported') return <OfferText offer={offer} noun={spec.noun} />;"]] },
  { id: 'fwr11', description: 'a read the Backend answers unsupported is offered again with a button', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [["          else if (isUnsupported(e)) setRead({ status: 'unsupported', message: errorText(e).message });\n", '']] },
  { id: 'fwr12', description: 'a cancel is sent without its confirmation', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [["onClick={() => setCancel({ phase: 'confirm' })}", 'onClick={doCancel}']] },
  { id: 'fwr13', description: 'a recorded cancel (202) is shown as cancelled', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['        onJob(answered);\n', "        onJob(answer === 'requested' ? { ...answered, state: 'cancelled' } : answered);\n"]] },
  { id: 'fwr14', description: 'a result is printed as a raw blob', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['as the device reported it.</p>\n', 'as the device reported it.</p>\n      <pre>{JSON.stringify(job.result)}</pre>\n']] },
  { id: 'fwr15', description: 'the inventory path never reads the device\'s capabilities', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['if (!needOffers || !online || capsAnswered.current) return;', 'return;']] },
  { id: 'fwr16', description: 'the cancel is offered on an enrolment another account opened', file: 'src/fleet/reads.ts', tests: T.fleetDev,
    edits: [["  if (job.operation === 'device.enrol' && job.caller_id !== callerId) return false;\n", '']] },
  { id: 'fwr17', description: 'a read the page follows does not reach the job history', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [["        onJob(j);\n        if (alive.current) setRead({ status: 'job', job: j, stale });", "        if (alive.current) setRead({ status: 'job', job: j, stale });"]] },
  { id: 'fwr18', description: 'a listed open read the page picks up does not reach the job history', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['        onJob(j);\n        if (alive.current) setRead(same(j, stale));', '        if (alive.current) setRead(same(j, stale));']] },
  { id: 'fwr19', description: 'a list read again puts an older job state back', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['.map((j) => newer(known.current.get(j.id), j));', ';']] },
  { id: 'fwr20', description: 'a refused cancel does not read the job again', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [["        reread((m) => set({ message: m }), () => set('done'));\n", '']] },
  { id: 'fwr21', description: 'a cancel answered 404 is shown as a refusal', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [["if (refusal?.reason === 'not_found') {", 'if (false as boolean) {']] },
  { id: 'fwr22', description: 'a page opened offline never reads the capabilities', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['}, [dm, deviceId, needOffers, online, capsAttempt]);', '}, [dm, deviceId, needOffers, capsAttempt]);']] },
  { id: 'fwr23', description: 'a failed capabilities read cannot be tried again', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['    capsAnswered.current = false;\n', '']] },
  { id: 'fwr24', description: 'a log line is rendered as HTML', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetDev,
    edits: [['<li key={i}>{line}</li>', '<li key={i} dangerouslySetInnerHTML={{ __html: line }} />']] },
  { id: 'fwi17', description: 'the reported name is ignored', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['return row.facts?.name?.value ? row.facts.name.value : row.caps.device_id;', 'return row.caps.device_id;']] },
  { id: 'fwi18', description: 'an empty reported name is shown instead of the id', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['return row.facts?.name?.value ? row.facts.name.value : row.caps.device_id;', 'return row.facts?.name?.value ?? row.caps.device_id;']] },
  { id: 'fwi19', description: '"not reported" follows the sort direction instead of sorting last', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['return a === b ? 0 : a === null ? 1 : -1;', 'return a === b ? 0 : a === null ? sign : -sign;']] },
  { id: 'fwi20', description: 'reported facts sort as text, not as numbers', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['const primary = isFact(col)', 'const primary = (false as boolean)']] },
  { id: 'fwi21', description: 'a voltage-only battery sorts before percentages when descending', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['if (a.group !== b.group) return a.group - b.group;', 'if (a.group !== b.group) return sign * (a.group - b.group);']] },
  { id: 'fwi22', description: 'a fleet whose read again fails drops its devices instead of keeping them stale', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetInv,
    edits: [['const keepBefore = read.items.length === 0 && before.length > 0;', 'const keepBefore = false;']] },
  { id: 'fwi23', description: 'the device page does not show the reported facts', file: 'src/routes/FleetPage.tsx', tests: T.fleetInv,
    edits: [['      <ReportedFacts row={row} />\n', '']] },
  { id: 'fwi24', description: 'a 404 with an error body on the list of fleets is a refusal, not an older Backend', file: 'src/api/deviceManagement.ts', tests: T.fleetInv,
    edits: [["if (e instanceof ApiError && e.status === 404) throw new DmNotServedError('no_route', 'fleets answered 404');", '']] },
  { id: 'fwi25', description: 'a device repeated by a page is listed twice', file: 'src/fleet/inventory.ts', tests: T.fleetInv,
    edits: [['      if (seen.has(item.device_id)) continue;\n', '']] },
  // Fleet workspace, slice 3: the device page's changes (preview, confirm, apply once, follow)
  { id: 'fwc30', description: 'a device that never reported its version is offered every release', file: 'src/fleet/changes.ts', tests: T.fleetChg,
    edits: [["  if (current === null) return { offered: [], notOffered: list.releases.length };\n", ""], ["(compareVersions(r.version, current) ?? 0) > 0", "current === null || (compareVersions(r.version, current) ?? 0) > 0"]] },
  { id: 'fwc31', description: 'an apply with no job is followed as a job', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [["        } else if (alive.current) setFlow({ s: 'applied', replayed });", "        } else if (alive.current) track(result.job as unknown as DmJob, replayed);"]] },
  { id: 'fwc1', description: 'a preview is applied without the confirmation', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['if (alive.current) setFlow({ s: \'preview\', preview: p });', 'if (alive.current) apply(p, newIdempotencyKey());']] },
  { id: 'fwc2', description: 'an apply answered stale is applied again on its own, once (bounded, so that the run settles)', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['        else setFlow({ s: \'failed\', step: \'apply\', failure });', '        else if (failure.kind === \'stale\' && key !== \'dm-auto\') apply(p, \'dm-auto\');\n        else setFlow({ s: \'failed\', step: \'apply\', failure });']] },
  { id: 'fwc3', description: 'a preview made before the device revision moved is offered for apply', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['if (previewIsStale(p, latestRev)) {', 'if (false as boolean) {']] },
  { id: 'fwc4', description: 'an older release (a downgrade) is offered', file: 'src/fleet/changes.ts', tests: T.fleetChg,
    edits: [['current) ?? 0) > 0);', 'current) ?? 0) > -1000);']] },
  { id: 'fwc5', description: 'a device that needs a recovery is offered an update', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['const recovery = needsRecovery(view, offers.status === \'ready\' ? offers.device?.needs_recovery : undefined, lastUpdate);', 'const recovery = false as boolean;']] },
  { id: 'fwc6', description: 'an update that ended unknown is shown as updated', file: 'src/fleet/changes.ts', tests: T.fleetChg,
    edits: [['    case \'succeeded\':\n      return target', '    case \'unknown\':\n    case \'succeeded\':\n      return target']] },
  { id: 'fwc7', description: 'a dispatched update is shown as updated', file: 'src/fleet/changes.ts', tests: T.fleetChg,
    edits: [['    case \'succeeded\':\n      return target', '    case \'dispatched\':\n    case \'succeeded\':\n      return target']] },
  { id: 'fwc8', description: 'a double press applies twice', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['    if (inFlight.current) return;\n    inFlight.current = true;\n    setFlow({ s: \'applying\'', '    setFlow({ s: \'applying\'']] },
  { id: 'fwc9', description: 'following a change does not stop when the page goes away', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetChg,
    edits: [['      alive.current = false;\n      for (const t of pending) clearTimeout(t);\n      pending.clear();\n', '']] },
  { id: 'fwc10', description: 'a refused change hides the whole device page', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['    case \'failed\':\n      return <FailureText', '    case \'failed\':\n      if (flow.failure.kind === \'refused\') throw new Error(flow.failure.message);\n      return <FailureText']] },
  { id: 'fwc11', description: 'a refusal is shown without its request id', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['${failure.message}${failure.requestId ? ` (request ID ${failure.requestId})` : \'\'}. Nothing was changed.', '${failure.message}. Nothing was changed.']] },
  { id: 'fwc12', description: 'a double press previews twice', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['    if (inFlight.current) return;\n    inFlight.current = true;\n    asked.current = req;', '    asked.current = req;']] },
  { id: 'fwc13', description: 'checking an unknown apply again sends a new key', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['onClick={() => apply(flow.preview, flow.key)}', 'onClick={() => apply(flow.preview, newIdempotencyKey())}']] },
  { id: 'fwc14', description: 'an assignment the capabilities do not offer shows its form', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['{assignOffer.kind !== \'available\' ? (', '{(false as boolean) ? (']] },
  { id: 'fwc15', description: 'an apply answered stale_preview is shown as a plain refusal with no fresh preview', file: 'src/fleet/changes.ts', tests: T.fleetChg,
    edits: [['new Set([\'stale_preview\', \'preview_expired\'])', 'new Set([\'preview_expired\'])']] },
  { id: 'fwc16', description: 'a second update is offered while one is open', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [[') : openUpdate ? (', ') : (false as boolean) ? (']] },
  { id: 'fwc17', description: 'an update is offered without the right to list releases', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [[') : releasesOffer.kind !== \'available\' ? (', ') : (false as boolean) ? (']] },
  { id: 'fwc18', description: 'an update job does not reach the job history', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['      onJob(job);\n      const ended = isTerminal(job);', '      const ended = isTerminal(job);']] },
  { id: 'fwc19', description: 'an unpublished-release refusal is told as a stale preview', file: 'src/fleet/changes.ts', tests: T.fleetChg,
    edits: [['new Set([\'stale_preview\', \'preview_expired\'])', 'new Set([\'stale_preview\', \'preview_expired\', \'release_not_published\'])']] },
  { id: 'fwc20', description: 'the page does not read the device again after a change', file: 'src/routes/FleetPage.tsx', tests: T.fleetChg,
    edits: [['dm.getDevice(deviceId).then(landDevice, () => {});', 'void landDevice;']] },
  { id: 'fwc21', description: 'an apply does not refresh the page (only a job\'s end does)', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['      onChanged();\n    },\n    [onChanged],', '    },\n    [onChanged],']] },
  { id: 'fwc22', description: 'the audit is not read again after a change', file: 'src/fleet/DeviceReads.tsx', tests: T.fleetChg,
    edits: [['      readFor.current = refresh;\n      loaded.current = false;', '      readFor.current = refresh;']] },
  { id: 'fwc23', description: 'a device read again does not reach an inventory row', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetChg,
    edits: [['if (cur.source === \'inventory\') return { ...cur, fleets: cur.fleets.map((l) => ({ ...l, items: patchItems(l.items) })) };', 'if (cur.source === \'inventory\') return cur;']] },
  { id: 'fwc24', description: 'a device read again does not reach a capabilities row', file: 'src/fleet/useFleetInventory.ts', tests: T.fleetChg,
    edits: [['return { ...cur, details: { ...cur.details, [view.device_id]: { kind: \'ready\', view } } };', 'return cur;']] },
  { id: 'fwc25', description: 'Unassign is offered when the assignee is not known', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['typeof assignee !== \'string\' ? (', 'assignee === null ? (']] },
  { id: 'fwc26', description: 'Assign is offered when the assignee is not known', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['assignee === undefined ? (\n                unknownAssignee', '(false as boolean) ? (\n                unknownAssignee']] },
  { id: 'fwc27', description: 'the release chosen for an update stays chosen after its job ends', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['          setChosen(null);\n          setMethod(\'\');\n', '']] },
  { id: 'fwc28', description: 'a change job\'s end does not refresh the page', file: 'src/fleet/DeviceChanges.tsx', tests: T.fleetChg,
    edits: [['      if (ended) onChanged();\n', '']] },
  // Fleet workspace, slice 4: fleet-wide actions (Upgrade All, Health Ping)
  { id: "fwb1", description: "a device whose operation is not allowed is eligible", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["if (!o || !o.allowed) return 'not_allowed';", "if (!o) return 'not_allowed';"]] },
  { id: "fwb2", description: "a device whose operation is not available is eligible", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["if (o.availability !== 'available') unavailable = true;", ";"]] },
  { id: "fwb3", description: "a feature the Backend has not enabled does not make a device ineligible", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["if (f && f.state !== 'available') unavailable = true;", ";"]] },
  { id: "fwb4", description: "a device that needs recovery is eligible", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["if (facts.needsRecovery) return 'needs_recovery';", ";"]] },
  { id: "fwb5", description: "a device with an update open is eligible for Upgrade All", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["if (action === 'upgrade' && facts.openUpdate) return 'open_update';", ";"]] },
  { id: "fwb6", description: "Upgrade All takes a device to the first release listed, not the newest newer one", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["offeredReleases(list).offered[0] ?? null", "list.releases[0] ?? null"]] },
  { id: "fwb7", description: "a preview that is not an upgrade is accepted", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["return c === null || c <= 0;", "return false;"]] },
  { id: "fwb8", description: "a stale preview is applied by the confirmation", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["r.k === 'previewed' && !isStale(id, r.preview)", "r.k === 'previewed'"]] },
  { id: "fwb9", description: "the confirmation does not take every device out of \"previewed\" before the first request", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["    for (const { id } of jobs) put('upgrade', id, { k: 'working', what: 'Applying' });\n    void mapBounded(jobs, BULK_CONCURRENCY, ({ id, r, key }) => applyOne(id, r.preview, r.release, key));", "    void mapBounded(jobs, BULK_CONCURRENCY, ({ id, r, key }) => applyOne(id, r.preview, r.release, key));"]] },
  { id: "fwb10", description: "every device is applied under the same Idempotency-Key", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["return { id, r, key: newIdempotencyKey() };", "return { id, r, key: 'dm-same' };"]] },
  { id: "fwb11", description: "an apply answered stale is shown as a failure, not as stale", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["else if (failure.kind === 'stale') put('upgrade'", "else if (false as boolean) put('upgrade'"]] },
  { id: "fwb12", description: "an apply whose outcome is not known is shown as failed", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["if (failure.kind === 'ambiguous') put('upgrade'", "if (false as boolean) put('upgrade'"]] },
  { id: "fwb13", description: "Check again sends the apply under a new key", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["void applyOne(id, row.preview, row.release, row.key)", "void applyOne(id, row.preview, row.release, newIdempotencyKey())"]] },
  { id: "fwb14", description: "Check again on a start sends it under a new key", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["void startOne(id, row.key);", "void startOne(id, newIdempotencyKey());"]] },
  { id: "fwb39", description: "Check again on an apply starts a read instead", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["if (row.step === 'start') void startOne(id, row.key);", "if (true as boolean) void startOne(id, row.key);"]] },
  { id: "fwb15", description: "a second press of the Health Ping confirmation starts the reads again", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["    if (!todo) return;\n    dropPingAsk();", "    if (!todo) return;"]] },
  { id: "fwb16", description: "every Health Ping read is started under the same key", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["const jobs = todo.map((id) => ({ id, key: newIdempotencyKey() }));", "const jobs = todo.map((id) => ({ id, key: 'dm-same' }));"]] },
  { id: "fwb17", description: "Health Ping starts the reads before the confirmation", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["    setPingAsk(pingAskRef.current);\n  };", "    setPingAsk(pingAskRef.current);\n    confirmPing();\n  };"]] },
  { id: "fwb18", description: "a job sent to the device and not answered is shown as succeeded", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["        case 'dispatched':\n          return 'Sent, no answer yet';", "        case 'dispatched':\n          return 'Succeeded';"]] },
  { id: "fwb19", description: "silence past the poller's limit is not shown as unknown", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["if (row.stale && !isTerminal(job)) return 'Unknown';", ";"]] },
  { id: "fwb20", description: "an unknown send is shown as failed", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["    case 'unknown_send':\n      return 'Unknown';", "    case 'unknown_send':\n      return 'Failed';"]] },
  { id: "fwb21", description: "a refusal is shown as a plain failure", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["row.failure.kind === 'refused' ? 'Refused'", "row.failure.kind === 'refused' ? 'Failed'"]] },
  { id: "fwb22", description: "a refusal drops its request id", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["return `Refused (${f.code}): ${f.message}${f.requestId ? ` (request ID ${f.requestId})` : ''}. Nothing was changed.`;", "return `Refused (${f.code}): ${f.message}. Nothing was changed.`;"]] },
  { id: "fwb23", description: "Cancel is offered whatever the contract says", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["{canCancel(job, callerId) && (", "{true && ("]] },
  { id: "fwb24", description: "a 409 not_cancellable is not shown as such", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["f.kind === 'refused' && f.code === 'not_cancellable'", "f.kind === 'refused' && f.code === 'never'"]] },
  { id: "fwb25", description: "a recorded cancel (202) is shown as cancelled", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["if (answer === 'at_once') note('Cancelled.', after);", "if (true as boolean) note('Cancelled.', after);"]] },
  { id: "fwb26", description: "a Backend that does not serve an operation is shown as a plain failure", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["row.failure.kind === 'not_served' ? 'Not served'", "row.failure.kind === 'not_served' ? 'Failed'"]] },
  { id: "fwb27", description: "more than three devices are run at a time", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["export const BULK_CONCURRENCY = 3;", "export const BULK_CONCURRENCY = 5;"]] },
  { id: "fwb28", description: "leaving the page does not stop the polling of jobs", file: "src/fleet/DeviceReads.tsx", tests: T.fleetBulk,
    edits: [["    return () => {\n      alive.current = false;\n      for (const t of pending) clearTimeout(t);\n      pending.clear();\n    };", "    return () => {};"]] },
  { id: "fwb29", description: "a Backend that serves nothing shows an empty action section, not \"not served\"", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["const allNotServed = rows.length > 0 && rows.every(", "const allNotServed = false && rows.every("]] },
  { id: "fwb30", description: "Upgrade All is offered where no device is eligible", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["{upEligible > 0 && Object.keys(store.upgrade).length === 0 && (", "{Object.keys(store.upgrade).length === 0 && ("]] },
  { id: "fwb31", description: "Health Ping is offered where no device is eligible", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["{pingEligible > 0 && pingAsk === null && pingRows.length === 0 && (", "{pingAsk === null && pingRows.length === 0 && ("]] },
  { id: "fwb32", description: "a device with no newer release is left out for another reason", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["put('upgrade', id, { k: 'left_out', reason: 'no_newer_release' });", "put('upgrade', id, { k: 'left_out', reason: 'unknown' });"]] },
  { id: "fwb33", description: "a preview older than the device revision is not stale", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["const isStale = (id: string, p: DmPreview) => previewIsStale(p, latestRev(id));", "const isStale = (id: string, p: DmPreview) => (previewIsStale(p, latestRev(id)) && false);"]] },
  { id: "fwb34", description: "the devices' capabilities are read before they are asked for", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["if (source || !online || !enabled) return;", "if (source || !online) return;"]] },
  { id: "fwb35", description: "Fleet settings links somewhere else", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["<Link to=\"/settings/fleet\">", "<Link to=\"/fleet\">"]] },
  { id: "fwb38", description: "Fleet settings is linked without the fleet capability", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["{fleetCap && (", "{true && ("]] },
  { id: "fwb36", description: "versions are compared as text, not numbers", file: "src/fleet/changes.ts", tests: T.fleetBulk,
    edits: [["const d = Number(x[i]) - Number(y[i]);", "const d = (x[i] as string).localeCompare(y[i] as string);"]] },
  { id: "fwb37", description: "a refusal of the preview excludes the device from the apply no longer", file: "src/fleet/bulk.ts", tests: T.fleetBulk,
    edits: [["    .filter(([id, r]) => r.k === 'previewed' && !isStale(id, r.preview))", "    .filter(([id, r]) => r.k !== 'working' && !isStale(id, (r as never as { preview: DmPreview }).preview ?? ({} as DmPreview)))"]] },
  { id: "fwb40", description: "an apply accepted with no job is shown as a failure", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["else put('upgrade', id, { k: 'applied_no_job', release, replayed });", "else put('upgrade', id, { k: 'failed', step: 'apply', release, failure: { kind: 'failed', message: 'The Backend took the update but named no job.', requestId: null } });"]] },
  { id: "fwb41", description: "an apply accepted with no job offers a fresh preview", file: "src/fleet/FleetActions.tsx", tests: T.fleetBulk,
    edits: [["            {row.replayed && 'The Backend had this already; this is its first answer. '}\n            The Backend accepted the update to", "            {fresh(row.release)}{row.replayed && 'The Backend had this already; this is its first answer. '}\n            The Backend accepted the update to"]] },
  { id: "fwa1", description: "a double press opens two enrolments (no guard)", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["    if (lock.current) return;\n    lock.current = true;\n    try {\n      await fn();", "    lock.current = true;\n    try {\n      await fn();"]] },
  { id: "fwa2", description: "enrolment is offered for a fleet the caller does not own", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["if (!i.caps.caller.owned_fleets.includes(i.fleetId))", "if (false as boolean)"]] },
  { id: "fwa3", description: "enrolment is offered when the Backend says it is not enabled", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["if (f.state !== 'available') return", "if ((f.state as string) === 'never') return"]] },
  { id: "fwa4", description: "enrolment is offered when the Backend does not list the feature", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["if (!f) return { kind: 'not_offered', reason: 'This Backend does not say that it offers enrolment.' };", "if (!f) return { kind: 'available' };"]] },
  { id: "fwa5", description: "enrolment is offered without the Fleet Owner role in the session", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["if (!i.sessionFleet) return", "if (!i.sessionFleet && false) return"]] },
  { id: "fwa6", description: "USB is offered without Web Serial", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["available: has('serial'),", "available: true,"]] },
  { id: "fwa7", description: "Bluetooth is offered without Web Bluetooth", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["available: has('bluetooth'),", "available: true,"]] },
  { id: "fwa8", description: "connect buttons are offered with no device driver", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["{!driver ? (", "{false ? ("]] },
  { id: "fwa9", description: "a completed enrolment whose job has not succeeded is counted as added", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["if (r.state === 'completed' && r.job.state === 'succeeded') return", "if (r.state === 'completed') return"]] },
  { id: "fwa10", description: "a confirmation that is not an \"added\" is shown as added", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["if (v.kind === 'added') finishAdded();", "if (v.kind === 'added' || v.kind === 'not_added') finishAdded();"]] },
  { id: "fwa11", description: "the inventory is not read again after success", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["      onAdded();\n", ""]] },
  { id: "fwa12", description: "the secrets are not emptied when the page goes away", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["      box.clear();\n    };\n  }, [box]);", "    };\n  }, [box]);"]] },
  { id: "fwa13", description: "the secrets are kept after the device is added", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["const finishAdded = () => {\n    box.clear();", "const finishAdded = () => {"]] },
  { id: "fwa14", description: "the secrets are kept after an enrolment ends", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["const over = (why: 'expired' | 'cancelled' | 'failed' | 'gone', text: string) => {\n    box.clear();", "const over = (why: 'expired' | 'cancelled' | 'failed' | 'gone', text: string) => {"]] },
  { id: "fwa15", description: "the enrolment code is shown in the page", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["Enrolment {e!.enrolment_id} is open", "Enrolment {e!.enrolment_id} ({box.nonce}) is open"]] },
  { id: "fwa16", description: "an unknown create is sent again by \"Check again\"", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["const { jobs } = await dm.listJobs();", "await dm.createEnrolment(fleetId, { role: 'companion' }).catch(() => {});\n        const { jobs } = await dm.listJobs();"]] },
  { id: "fwa17", description: "\"Check again\" after an unknown bind sends a different body", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["await dm.bindEnrolment(e.enrolment_id, box.bindRequest!);", "await dm.bindEnrolment(e.enrolment_id, { ...box.bindRequest!, binding_nonce: '0'.repeat(32) });"]] },
  { id: "fwa18", description: "\"Check again\" after an unknown confirmation sends the confirmation", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["      const v = await readJob();\n      if (v === 'open' || v === 'bound' || v === 'unknown') set({ phase: { k: 'confirm_unknown'", "      await doConfirm(stRef.current.enrolment!);\n      const v = await readJob();\n      if (v === 'open' || v === 'bound' || v === 'unknown') set({ phase: { k: 'confirm_unknown'"]] },
  { id: "fwa19", description: "an expired enrolment opens a new one on its own", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["else if (v === 'expired') over('expired', 'This enrolment has expired. Nothing was added.');", "else if (v === 'expired') { over('expired', 'This enrolment has expired. Nothing was added.'); void dm.createEnrolment(fleetId, { role: 'companion' }).catch(() => {}); }"]] },
  { id: "fwa20", description: "a refusal drops its request id", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["{failure.kind === 'refused' ? failure.title : 'Refused'} ({failure.code}): {failure.message}\n            {failure.requestId ? ` Request ID: ${failure.requestId}.` : ''}", "{failure.kind === 'refused' ? failure.title : 'Refused'} ({failure.code}): {failure.message}"]] },
  { id: "fwa21", description: "a Repeater is opened with an assignee", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["if (role === 'repeater') return { role };", "if (role === 'repeater') return { role, assign_to: assignee };"]] },
  { id: "fwa22", description: "a malformed account id is sent", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["return isAccountId(who) ? { role, assign_to: who } : null;", "return { role, assign_to: who };"]] },
  { id: "fwa23", description: "an enrolment_state refusal does not end the enrolment", file: "src/fleet/enrol.ts", tests: T.fleetAdd,
    edits: [["new Set(['enrolment_state', 'forbidden', 'not_found'])", "new Set(['forbidden', 'not_found'])"]] },
  { id: "fwa24", description: "the bind always says the cable", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["connection: { transport }, device", "connection: { transport: 'usb' }, device"]] },
  { id: "fwa25", description: "a bound device is not said to be unconfirmed", file: "src/fleet/AddDevice.tsx", tests: T.fleetAdd,
    edits: [["{st.bound\n            ?", "{false\n            ?"]] },
  { id: "fwa26", description: "the client accepts a lifetime above 900 seconds", file: "src/api/deviceManagement.ts", tests: T.fleetAdd,
    edits: [["const ENROLMENT_TTL_MAX = 900;", "const ENROLMENT_TTL_MAX = 9000;"]] },
  { id: "fwi101", description: "the Infrastructure group is shown to every session", file: "src/routes/FleetPage.tsx", tests: T.fleetInfra,
    edits: [["const adminOn = session?.capabilities?.admin === 'available';", "const adminOn = true as boolean;"]] },
  { id: "fwi102", description: "the Fleet Owner capability shows the Infrastructure group", file: "src/routes/FleetPage.tsx", tests: T.fleetInfra,
    edits: [["const adminOn = session?.capabilities?.admin === 'available';", "const adminOn = session?.capabilities?.admin === 'available' || session?.capabilities?.fleet === 'available';"]] },
  { id: "fwi103", description: "a direct link to the infrastructure overview without admin is not refused", file: "src/routes/FleetPage.tsx", tests: T.fleetInfra,
    edits: [["return adminOn ? <InfraOverview infra={infra} online={online} /> : <InfraRefused />;", "return <InfraOverview infra={infra} online={online} />;"]] },
  { id: "fwi104", description: "a direct link to a node page without admin is not refused", file: "src/routes/FleetPage.tsx", tests: T.fleetInfra,
    edits: [["return adminOn ? <InfraNodePage", "return true ? <InfraNodePage"]] },
  { id: "fwi105", description: "a node that never reported shows the epoch as its last report", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["return at === null ? NOT_REPORTED :", "return at === 0 ? NOT_REPORTED :"]] },
  { id: "fwi106", description: "a missing credential is shown as not set", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["if (!n.credential) return NOT_REPORTED;", "if (!n.credential) return 'Not set';"]] },
  { id: "fwi107", description: "a missing last action is shown as none", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["return a ? `${a.action}, ${a.state} (${formatBackendTime(a.at)})` : NOT_REPORTED;", "return a ? `${a.action}, ${a.state} (${formatBackendTime(a.at)})` : 'None';"]] },
  { id: "fwi108", description: "a peer with no convergence time is shown as converged now", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["peer.last_converged_at === null ? NOT_REPORTED :", "peer.last_converged_at === null ? 'Just now' :"]] },
  { id: "fwi109", description: "a broker missing from the broker status is shown as having no devices", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["<p className=\"state-body\">This broker is {NOT_REPORTED} in the broker status.</p>", "<BrokerRows b={{ id: n.id, label: n.label, role: 'primary', connectivity: n.connectivity, health: n.health, last_report_at: n.last_report_at, devices: { online: 0, unknown: 0, offline: 0 } }} />"]] },
  { id: "fwi110", description: "a node links to a device page", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["<Link to={infraNodePath(n.id)} className=\"conv\"", "<Link to={`/fleet/d/${n.id}`} className=\"conv\""]] },
  { id: "fwi111", description: "a node page offers a control that names no node", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["          <NodeActionControls node={node} caps={caps.value}", "          <button type=\"button\">Run</button>\n          <NodeActionControls node={node} caps={caps.value}"]] },
  { id: "fwi112", description: "a Backend without the Admin API shows an empty inventory", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["if (e instanceof AdminNotServedError) return { kind: 'not_served' };", "if (e instanceof AdminNotServedError) return { kind: 'ready', value: { nodes: [] } as never, stale: null };"]] },
  { id: "fwi113", description: "a 404 without an error body is a refusal, not \"not served\"", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["if (res.status === 404 && !isErrorBody(body)) return new AdminNotServedError", "if (false as boolean) return new AdminNotServedError"]] },
  { id: "fwi114", description: "a 404 on a list route with an error body is not \"not served\"", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["if (listRoute && err instanceof ApiError && err.status === 404)", "if (false as boolean)"]] },
  { id: "fwi115", description: "an index.html answered 200 is taken for the API", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [[".includes('application/json')", ".includes('')"]] },
  { id: "fwi116", description: "a refusal drops its request id", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["return { kind: 'refused', code, message, requestId };", "return { kind: 'refused', code, message, requestId: null };"]] },
  { id: "fwi117", description: "a failure drops its request id", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["return { kind: 'error', code, message, requestId };", "return { kind: 'error', code, message, requestId: null };"]] },
  { id: "fwi118", description: "a 403 is shown as a failure, not a refusal", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["if (e instanceof ApiError && (e.status === 403 || e.status === 401))", "if (false as boolean)"]] },
  { id: "fwi119", description: "a read that fails after one that worked is not marked stale", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["return { kind: 'ready', value: prev, stale: message };", "return { kind: 'ready', value: prev, stale: null };"]] },
  { id: "fwi120", description: "a status read starts after the page is gone", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["    const land = <K extends keyof InfraStatus>(key: K) => async (read: () => Promise<InfraValue<K>>) => {\n      if (!live) return;\n", "    const land = <K extends keyof InfraStatus>(key: K) => async (read: () => Promise<InfraValue<K>>) => {\n"]] },
  { id: "fwi121", description: "the status reads are read on every Fleet route", file: "src/routes/FleetPage.tsx", tests: T.fleetInfra,
    edits: [["const infra = useInfra(admin, adminOn, online, onInfra);", "const infra = useInfra(admin, adminOn, online, true);"]] },
  { id: "fwi122", description: "the inventory is read without the admin capability", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["  useEffect(() => {\n    if (!enabled || !online) return;\n    let live = true;\n    const before", "  useEffect(() => {\n    if (!online) return;\n    let live = true;\n    const before"]] },
  { id: "fwi123", description: "a time is shown without saying it is the last observation", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["(the Backend's last observation, not live)", "(live)"]] },
  { id: "fwi124", description: "a stale node is shown as OK", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["stale: 'Stale: its last report is old',", "stale: 'OK as last reported',"]] },
  { id: "fwi125", description: "an unknown node is shown as down", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["unknown: 'Unknown: nothing has been reported',", "unknown: 'Down',"]] },
  { id: "fwi126", description: "an isolated peer is shown as not isolated", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["peer.isolated ? `Yes (more than ${isolatedAfter} s)` : 'No'", "'No'"]] },
  { id: "fwi127", description: "the client sends a node id that is not the contract's", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["if (typeof nodeId !== 'string' || !ID.test(nodeId) || DOT_SEGMENT.test(nodeId))", "if (false as boolean)"]] },
  { id: "fwi128", description: "the client sends a dot segment as a node id", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["|| DOT_SEGMENT.test(nodeId))", "|| false)"]] },
  { id: "fwi129", description: "the status reads run all at once", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["export const INFRA_READ_CONCURRENCY = 2;", "export const INFRA_READ_CONCURRENCY = 3;"]] },
  { id: "fwi130", description: "a refusal keeps the nodes read before", file: "src/fleet/useInfra.ts", tests: T.fleetInfra,
    edits: [["if (e instanceof ApiError && (e.status === 403 || e.status === 401)) return { kind: 'refused', code, message, requestId };", "if (e instanceof ApiError && (e.status === 403 || e.status === 401) && valueOf(before) === null) return { kind: 'refused', code, message, requestId };"]] },
  { id: "fwi131", description: "another major version of the Admin API is served", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["!caps.contract.startsWith(ADMIN_CONTRACT_PREFIX)", "false"]] },
  { id: "fwi201", description: "a direct action is sent without its confirmation", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["else setFlow({ s: 'confirming', action });", "else send(action, null, newAdminIdempotencyKey(), false);"]] },
  { id: "fwi202", description: "a destructive action is run without a preview", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["if (destructive) makePreview(action);", "if (false as boolean) makePreview(action);"]] },
  { id: "fwi203", description: "a lapsed preview is sent, not shown as stale", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["                if (Date.now() - flow.receivedAt >= ttlMs) {", "                if (false as boolean) {"],["    if (previewAt === null) return;\n", "    return;\n    if (previewAt === null) return;\n"]] },
  { id: "fwi204", description: "a stale preview is replaced by a fresh one without being asked", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["    else setFlow({ s: 'failed', action, step, failure });\n  }, []);", "    else if (failure.kind === 'stale' && step === 'apply') makePreview(action);\n    else setFlow({ s: 'failed', action, step, failure });\n  }, []);"]] },
  { id: "fwi205", description: "a double press sends twice", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["  const send = (action: NodeAction, preview: AdminPreview | null, key: string, checked: boolean) => {\n    if (inFlight.current) return;\n", "  const send = (action: NodeAction, preview: AdminPreview | null, key: string, checked: boolean) => {\n"]] },
  { id: "fwi206", description: "Check again sends a new key", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["onClick={() => send(flow.action, flow.preview, flow.key, true)}", "onClick={() => send(flow.action, flow.preview, newAdminIdempotencyKey(), true)}"]] },
  { id: "fwi207", description: "an action is offered for a kind it does not apply to", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["if (!listed.node_kinds.includes(node.kind)) return", "if (false as boolean) return"]] },
  { id: "fwi229", description: "an action whose kinds the Backend does not name is offered on a guess", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["    if (!listed.node_kinds) return { kind: 'not_offered', action, reason: 'The Backend does not say which kinds of node it applies to.' };\n    if (!listed.node_kinds.includes(node.kind))", "    if (listed.node_kinds && !listed.node_kinds.includes(node.kind))"]] },
  { id: "fwi208", description: "an action the Backend does not list is offered", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["if (!listed) return { kind: 'not_offered', action, reason: 'The Backend does not list it for you.' };", "if (false as boolean) return { kind: 'not_offered', action, reason: 'The Backend does not list it for you.' };"],["destructive: listed.destructive", "destructive: listed?.destructive ?? false"]] },
  { id: "fwi209", description: "a drain is offered for a node that is draining", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["if (action === 'node.drain' && node.admin_state !== 'in_service')", "if (false as boolean)"]] },
  { id: "fwi210", description: "a requested action is shown as done", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["`Requested, not done: the Backend recorded", "`Done: the Backend recorded"]] },
  { id: "fwi211", description: "a requested state of the node ends the follow as done", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["if (o === 'succeeded' || o === 'failed') {", "if (o !== 'none') {"]] },
  { id: "fwi212", description: "an earlier action's end is taken for this one's", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["if (!la || la.action_id !== result.action_id) return 'none';", "if (!la || la.action !== result.action) return 'none';"]] },
  { id: "fwi230", description: "a node's last action with no id is taken for this one's", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["if (!la || la.action_id !== result.action_id) return 'none';", "if (!la || (la.action_id !== undefined && la.action_id !== result.action_id)) return 'none';"]] },
  { id: "fwi213", description: "a refusal loses its request id", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["title: TITLES[e.code] ?? `Refused (${e.status})`, message, requestId: e.requestId }", "title: TITLES[e.code] ?? `Refused (${e.status})`, message, requestId: null }"]] },
  { id: "fwi214", description: "a stale preview loses its request id", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["return { kind: 'stale', code: e.code, message, requestId: e.requestId };", "return { kind: 'stale', code: e.code, message, requestId: null };"]] },
  { id: "fwi215", description: "following never stops at its limit", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["if (Date.now() - startedAt >= ACTION_POLL_LIMIT_MS) {", "if (false as boolean) {"]] },
  { id: "fwi216", description: "following goes on after the page is left", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["      live = false;\n      if (timer !== undefined) clearTimeout(timer);\n    };\n  }, [followRun,", "    };\n  }, [followRun,"]] },
  { id: "fwi217", description: "an action reads the device fleet again", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["    infra.reload();\n    if (action !== 'node.remove')", "    infra.reload();\n    void fetch('/api/device-management/v1/capabilities');\n    if (action !== 'node.remove')"]] },
  { id: "fwi218", description: "the client sends a name that is not an action of the contract", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["if (!ADMIN_ACTIONS.has(action)) throw new AdminArgumentError('not an action of the contract');", ""]] },
  { id: "fwi219", description: "the client sends a token that is not a confirmation token", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["if (typeof confirmToken !== 'string' || !CONFIRM_TOKEN.test(confirmToken)) throw new AdminArgumentError('not a confirmation token');", ""]] },
  { id: "fwi220", description: "the client sends a preview id that is not one", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["if (typeof previewId !== 'string' || !PREVIEW_ID.test(previewId)) throw new AdminArgumentError('not a preview id');", ""]] },
  { id: "fwi221", description: "a direct action is sent without its Idempotency-Key", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["{ action, target_id: targetId }, { 'Idempotency-Key': idempotencyKey });\n    },\n    async previewAction", "{ action, target_id: targetId });\n    },\n    async previewAction"]] },
  { id: "fwi222", description: "a write is sent without the CSRF token", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["...(token ? { 'X-CSRF-Token': token } : {}) },\n          body: JSON.stringify(body),", "},\n          body: JSON.stringify(body),"]] },
  { id: "fwi223", description: "a bad gateway on a write is taken for a settled refusal", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["  if (res.status < 500) return true;\n  return isErrorBody(body)", "  return true;\n  return isErrorBody(body)"]] },
  { id: "fwi224", description: "an answer to a repeated request is not said to be the first one", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["{isReplay(result, checked) && <p", "{false && <p"]] },
  { id: "fwi231", description: "a replay the Backend marks is not told as one", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["resent || r.replayed;", "resent;"]] },
  { id: "fwi232", description: "every answer is told as a replay", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["resent || r.replayed;", "true;"]] },
  { id: "fwi233", description: "a Backend instance's credential is shown as not reported", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["  if (n.kind === 'backend') return 'Not applicable to a Backend instance';\n", ""]] },
  { id: "fwi234", description: "a Backend node shows the first peer, whichever it is", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["federation.value.peers.find((p) => p.node_id === n.id)", "federation.value.peers[0]"]] },
  { id: "fwi235", description: "a Backend node shows no federation", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["const federation = n.kind === 'backend' ? infra.status.federation : null;", "const federation = null as typeof infra.status.federation | null;"]] },
  { id: "fwi236", description: "a broker shows the federation section", file: "src/fleet/Infra.tsx", tests: T.fleetInfra,
    edits: [["const federation = n.kind === 'backend' ? infra.status.federation : null;", "const federation = infra.status.federation;"]] },
  { id: "fwi225", description: "a stale preview is not told apart from a refusal", file: "src/fleet/nodeActionRules.ts", tests: T.fleetInfra,
    edits: [["new Set(['stale_preview', 'preview_expired'])", "new Set<string>([])"]] },
  { id: "fwi226", description: "an unknown outcome of an apply is shown as a failure", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["if (failure.kind === 'ambiguous' && step === 'apply')", "if (false as boolean)"]] },
  { id: "fwi227", description: "the preview's own details are not shown", file: "src/fleet/NodeActions.tsx", tests: T.fleetInfra,
    edits: [["{lines.length > 0 && (", "{false && ("]] },
  { id: "fwi228", description: "a Check again after a csrf refusal sends a new key", file: "src/api/adminApi.ts", tests: T.fleetInfra,
    edits: [["headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers,", "headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers, ...(headers['Idempotency-Key'] ? { 'Idempotency-Key': `${headers['Idempotency-Key']}${token ?? ''}`.slice(0, 64) } : {}),"]] },
];

const ONLY = (process.env.MUTATION_ONLY ?? '').split(',').map((t) => t.trim()).filter(Boolean);
const SELECTED = ONLY.length
  ? MUTANTS.filter((m) => ONLY.some((t) => (/^[a-z]+$/i.test(t) ? m.id.startsWith(t) && /^\d+$/.test(m.id.slice(t.length)) : m.id === t)))
  : MUTANTS;

// ---------------------------------------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), 'reader-mutation-'));
let runNo = 0;

/** Run vitest on `tests` (or everything). Returns {kind: 'pass'|'fail'|'inconclusive', failed, detail}. */
function runVitest(tests) {
  const out = join(tmp, `report-${++runNo}.json`);
  const args = ['vitest', 'run', '--reporter=json', `--outputFile=${out}`, ...tests];
  const r = spawnSync('npx', args, { cwd: ROOT, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1 << 28, env: { ...process.env, CI: '1' } });
  if (r.error) return { kind: 'inconclusive', failed: [], detail: r.error.code === 'ETIMEDOUT' ? 'timeout' : `could not run: ${r.error.message}` };
  let rep;
  try {
    rep = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    return { kind: 'inconclusive', failed: [], detail: `no readable vitest report (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ')}` };
  }
  const failed = [];
  let emptyFailedSuites = 0;
  for (const f of rep.testResults ?? []) {
    const names = (f.assertionResults ?? []).filter((a) => a.status === 'failed').map((a) => `${f.name.replace(`${ROOT}/`, '')} > ${a.fullName ?? a.title}`);
    failed.push(...names);
    if (f.status === 'failed' && names.length === 0) emptyFailedSuites++;
  }
  if (failed.length > 0) return { kind: 'fail', failed, detail: '' };
  if (emptyFailedSuites > 0 || rep.success === false) return { kind: 'inconclusive', failed: [], detail: `suite error with no failed test (${emptyFailedSuites} suite(s)); exit ${r.status}` };
  if (!rep.numTotalTests) return { kind: 'inconclusive', failed: [], detail: 'no tests ran' };
  if (r.status !== 0) return { kind: 'inconclusive', failed: [], detail: `exit ${r.status} with no failed test` };
  return { kind: 'pass', failed: [], detail: `${rep.numPassedTests} passed` };
}

const originals = new Map();
function restoreAll() {
  for (const [path, text] of originals) writeFileSync(path, text);
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    restoreAll();
    process.exit(130);
  });
}

// Static check first: every pattern must occur exactly once (a stale pattern must not pass as a kill).
const results = [];
function countOccurrences(text, needle) {
  return needle === '' ? 0 : text.split(needle).length - 1;
}

if (process.argv.includes('--check-patterns')) {
  // No vitest: only report patterns that do not occur exactly once, and edits that change nothing.
  let bad = 0;
  for (const m of MUTANTS) {
    let text = readFileSync(join(ROOT, m.file), 'utf8');
    for (const [oldS, newS] of m.edits) {
      const n = countOccurrences(text, oldS);
      if (n !== 1 || oldS === newS) {
        bad++;
        console.log(`${m.id}: ${n} occurrences of ${JSON.stringify(oldS.slice(0, 70))}`);
      } else text = text.replace(oldS, () => newS);
    }
  }
  console.log(`${MUTANTS.length} mutants, ${bad} bad pattern(s)`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
}

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
// A change to this script, a test file or a test helper selects every mutant. A directory in a `tests:` array is
// expanded to the files git tracks under it, minus the source files the mutants edit (those are selected by line).
const mutatedFiles = new Set(MUTANTS.map((m) => repoPath(m.file, ROOT)));
const alwaysFiles = new Set(['scripts/mutation.mjs', 'vite.config.ts', 'src/test/setup.ts', 'src/test/backend.ts', 'src/test/m2.ts'].map((p) => repoPath(p, ROOT)));
for (const entry of new Set(Object.values(T).flat())) {
  alwaysFiles.add(repoPath(entry, ROOT));
  const ls = spawnSync('git', ['ls-files', '--', entry], { cwd: ROOT, encoding: 'utf8' });
  if (ls.status === 0) for (const f of ls.stdout.split('\n').filter(Boolean)) alwaysFiles.add(repoPath(f, ROOT));
}
const CHANGED = selectChanged(SELECTED, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: [...alwaysFiles].filter((f) => !mutatedFiles.has(f)),
});
if (CHANGED.length === 0) {
  console.log('no mutants in the changed code; nothing to run');
  rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

console.log('Control: unmutated suite');
const control = runVitest([]);
if (control.kind !== 'pass') {
  console.error(`CONTROL FAILED (${control.kind}): ${control.detail} ${control.failed.slice(0, 5).join('; ')}`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(2);
}
console.log(`control ok (${control.detail})\n`);

try {
  for (const m of CHANGED) {
    const path = join(ROOT, m.file);
    const src = readFileSync(path, 'utf8');
    let text = src;
    let missing = null;
    for (const [oldS, newS] of m.edits) {
      const n = countOccurrences(text, oldS);
      if (n !== 1) {
        missing = `pattern not found exactly once (${n} occurrences): ${JSON.stringify(oldS.slice(0, 70))}`;
        break;
      }
      text = text.replace(oldS, () => newS);
    }
    if (missing) {
      results.push({ m, kind: 'survived', detail: missing });
      console.log(`SURVIVED ${m.id}: ${m.description} -- ${missing}`);
      continue;
    }
    if (text === src) {
      results.push({ m, kind: 'survived', detail: 'mutation changes nothing' });
      console.log(`SURVIVED ${m.id}: ${m.description} -- mutation changes nothing`);
      continue;
    }
    originals.set(path, src);
    let r;
    try {
      writeFileSync(path, text);
      r = runVitest(m.tests);
    } finally {
      writeFileSync(path, src);
      originals.delete(path);
    }
    if (r.kind === 'fail') {
      results.push({ m, kind: 'killed', detail: r.failed[0] });
      console.log(`killed ${m.id}: ${m.description} (${r.failed.length} failed; first: ${r.failed[0]})`);
    } else if (r.kind === 'pass') {
      results.push({ m, kind: 'survived', detail: `all tests passed (${r.detail})` });
      console.log(`SURVIVED ${m.id}: ${m.description} -- all tests passed`);
    } else {
      results.push({ m, kind: 'inconclusive', detail: r.detail });
      console.log(`INCONCLUSIVE ${m.id}: ${m.description} -- ${r.detail}`);
    }
  }
} finally {
  restoreAll();
}

const after = runVitest([]);
console.log(`\nrestored; baseline ${after.kind === 'pass' ? 'passes' : 'FAILS'}`);
rmSync(tmp, { recursive: true, force: true });

const killed = results.filter((r) => r.kind === 'killed').length;
const survivors = results.filter((r) => r.kind === 'survived');
const inconclusive = results.filter((r) => r.kind === 'inconclusive');
console.log(`${killed} of ${results.length} mutants killed`);
if (survivors.length) {
  console.log('Survivors:');
  for (const s of survivors) console.log(`  ${s.m.id} (${s.m.file}): ${s.m.description} -- ${s.detail}`);
}
if (inconclusive.length) {
  console.log('Inconclusive:');
  for (const s of inconclusive) console.log(`  ${s.m.id} (${s.m.file}): ${s.m.description} -- ${s.detail}`);
}
process.exit(survivors.length || inconclusive.length || after.kind !== 'pass' ? 1 : 0);
