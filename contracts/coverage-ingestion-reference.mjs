// Reference model of the coverage ingestion contract (contracts/coverage-ingestion/v1). It is a fake: no network, no
// database, no clock but the one a case sets. It exists so every conformance case has something to run against, and
// so each rule of the contract is code a mutation can break. It is not the Backend: no core code is implemented here.
//
// Three parts:
//   mapMeshMapperItem   the compatibility adapter's per-item mapping (README section 5)
//   validateNative      the native item rules (README section 4)
//   Peer / Deployment   ingestion (credentials, consent, bounds, partial acceptance, dedup, durable ack) and the
//                       federation catch-up (events, cursors, chunks, tombstones, deterministic convergence)
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0.0-draft.1';

// Bounds the contract states. Retention is deliberately not here: it is an owner policy and a deployment setting.
export const PARAMS = {
  native_max_batch: 200,
  adapter_max_batch: 50, // the third-party app sends 1 to 50 items per request
  max_body_bytes: 262144,
  max_future_skew_s: 300,
  min_captured_at: 1577836800, // 2020-01-01T00:00:00Z
  catchup_max_limit: 500,
  scopes_max_entries: 33,
  scope_name_max_bytes: 30,
  max_retention_days: 365, // a Deployment may shorten retention, never exceed this
  tombstone_extra_days: 30, // a tombstone or retirement is kept for retention plus this
  coarse_decimals: 3, // a fleet owner reads positions rounded to this many decimals
  coarse_precision_m: 100, // and told the true position is within this radius
  coarse_time_s: 3600, // and a time cut to the hour
};

const KINDS = ['tx', 'rx', 'disc', 'trace', 'defer', 'scopes'];
const EVIDENCE = { tx: 'coverage', rx: 'coverage', disc: 'coverage', trace: 'coverage', defer: 'deferred', scopes: 'repeater_report' };
const HEX = /^[0-9A-Fa-f]+$/;
const PUBKEY = /^[0-9A-Fa-f]{64}$/;
const isInt = Number.isInteger;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const upper = (s) => s.toUpperCase();

// Fields that, on any route, mean a message or packet content is being offered. Never stored, never echoed.
export const CONTENT_KEY = /^(text|message|msg|content|payload|body|raw|packet|bytes|decrypted|plaintext|ciphertext|route|path|hops?|relay)$/i;

/** A short repeater identifier: 2, 4, 6 or 8 upper-case hex characters. It is a key prefix, never an identity. */
export function repeaterId(s) {
  if (typeof s !== 'string' || !HEX.test(s) || s.length % 2 !== 0 || s.length < 2 || s.length > 8) return null;
  return { repeater_id: upper(s), id_bytes: s.length / 2 };
}

export function parseRadioFreq(s) {
  if (typeof s !== 'string') return null;
  const m = /^(\d{3,4}(?:\.\d{1,4})?),(\d{1,3}(?:\.\d{1,3})?),(\d{1,2}),(\d)$/.exec(s);
  if (!m) return null;
  const r = { frequency_mhz: Number(m[1]), bandwidth_khz: Number(m[2]), spreading_factor: Number(m[3]), coding_rate: Number(m[4]) };
  if (r.frequency_mhz < 100 || r.frequency_mhz > 2500 || r.bandwidth_khz <= 0 || r.spreading_factor < 5 || r.spreading_factor > 12 || r.coding_rate < 5 || r.coding_rate > 8) return null;
  return r;
}

const snrOk = (v) => isNum(v) && v >= -60 && v <= 60;
const rssiOk = (v) => isInt(v) && v <= 0 && v >= -200;
const scopeName = (n) => typeof n === 'string' && (n === '*' || (Buffer.byteLength(n) >= 1 && Buffer.byteLength(n) <= PARAMS.scope_name_max_bytes && !n.startsWith('#')));

/**
 * A coordinate as the identifier sees it: the exact decimal value of the binary double, rounded to six decimals, a tie
 * going to the even last digit (what C's and Python's "%.6f" do). A tie can only happen at an odd multiple of 1/128, so
 * it is found exactly, with integers. Negative zero and a value that rounds to zero are "0.000000".
 */
export function fixed6(x) {
  const a = Math.abs(x);
  let n;
  if (Number.isInteger(a * 128) && (a * 128) % 2 === 1) {
    const m = BigInt(a * 128); // a = m / 128, so a * 10^6 = m * 7812.5
    const lo = m * 7812n + (m - 1n) / 2n;
    n = lo % 2n === 0n ? lo : lo + 1n;
  } else {
    n = BigInt(a.toFixed(6).replace('.', ''));
  }
  const digits = n.toString().padStart(7, '0');
  const text = `${digits.slice(0, -6)}.${digits.slice(-6)}`;
  return x < 0 && n !== 0n ? `-${text}` : text;
}

/** RFC 8785 (JCS): keys in UTF-16 code unit order, numbers as ECMAScript writes them (5.0 is 5), no white space. */
export const stable = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
export const digest = (record) => createHash('sha256').update(stable(record)).digest('hex');

/** The stable identifier of an item forwarded by the third-party app, which carries no identifier of its own. */
export function adapterObservationId(sourceId, item) {
  const lat = fixed6(Number(item.lat));
  const lon = fixed6(Number(item.lon));
  const type = String(item.type);
  let discriminator = '';
  if (type === 'TX' || type === 'RX') discriminator = String(item.heard_repeats ?? '').toUpperCase();
  else if (type === 'DISC') discriminator = `${String(item.repeater_id ?? '').toUpperCase()}:${String(item.public_key ?? '').toUpperCase()}`;
  else if (type === 'TRACE') discriminator = String(item.repeater_id ?? '').toUpperCase();
  else if (type === 'DEFER') discriminator = String(item.held ?? '');
  else if (type === 'SCOPES') discriminator = String(item.public_key ?? '').toUpperCase();
  const text = ['coverage-adapter-v1', sourceId, type, item.timestamp, lat, lon, item.radio_freq ?? '', discriminator].join('|');
  return `a_${createHash('sha256').update(text).digest('hex').slice(0, 32)}`;
}

// ---- the adapter mapping -----------------------------------------------------------------------------------------

// Per type, the upstream fields the mapping reads. Every other field is "unknown": ignored, listed, never stored.
const COMMON = ['type', 'lat', 'lon', 'timestamp', 'radio_freq', 'contact', 'iata'];
const MEASURED = ['external_antenna', 'noisefloor', 'power', 'altitude', 'altitude_ref', 'altitude_acc'];
const READ = {
  TX: [...COMMON, ...MEASURED, 'heard_repeats'],
  RX: [...COMMON, ...MEASURED, 'heard_repeats'],
  DISC: [...COMMON, ...MEASURED, 'repeater_id', 'node_type', 'local_snr', 'local_rssi', 'remote_snr', 'public_key'],
  TRACE: [...COMMON, ...MEASURED, 'repeater_id', 'local_snr', 'local_rssi', 'remote_snr'],
  DEFER: [...COMMON, 'held'],
  SCOPES: [...COMMON, 'public_key', 'scopes'],
};
// Upstream fields that are read and deliberately not stored (README section 5): reported as dropped, not unknown.
export const DROPPED = ['wire_tag', 'ping_counter', 'auto_mode'];

/**
 * Maps one forwarded item. Returns {status:'mapped', record, ignored_fields, dropped_fields} or
 * {status:'ignored'|'rejected', reason}. `ignored` is a type this version does not handle: the request still succeeds.
 */
export function mapMeshMapperItem(item, ctx) {
  const { sourceId, now, params = PARAMS, contactOptIn = false } = ctx;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { status: 'rejected', reason: 'not_an_object' };
  const type = item.type;
  if (typeof type !== 'string' || !READ[type]) return { status: 'ignored', reason: 'unsupported_type' };
  const reject = (reason) => ({ status: 'rejected', reason });
  const kind = type.toLowerCase();
  const rec = { observation_id: adapterObservationId(sourceId, item), source_id: sourceId, origin: 'meshmapper_forward', kind, evidence: EVIDENCE[kind] };

  if (!isNum(item.lat) || item.lat < -90 || item.lat > 90 || !isNum(item.lon) || item.lon < -180 || item.lon > 180) return reject('bad_position');
  if (item.lat === 0 && item.lon === 0) return reject('bad_position');
  if (!isInt(item.timestamp) || item.timestamp < params.min_captured_at) return reject('bad_time');
  if (item.timestamp > now + params.max_future_skew_s) return reject('time_in_future');
  rec.captured_at = item.timestamp;
  rec.position = { lat: item.lat, lon: item.lon };

  if (item.radio_freq !== undefined) {
    const radio = parseRadioFreq(item.radio_freq);
    if (!radio) return reject('bad_radio_preset');
    rec.radio = radio;
  }
  // The contact key identifies a person's device: it is stored only when the source has opted in.
  if (contactOptIn && typeof item.contact === 'string' && /^[0-9A-Fa-f]{8}$/.test(item.contact)) rec.contact_prefix = upper(item.contact);
  if (typeof item.iata === 'string' && /^[A-Za-z0-9]{2,8}$/.test(item.iata)) rec.zone_code = upper(item.iata);

  if (kind !== 'defer' && kind !== 'scopes') {
    if (item.external_antenna !== undefined && item.external_antenna !== null) {
      if (typeof item.external_antenna !== 'boolean') return reject('bad_external_antenna');
      rec.external_antenna = item.external_antenna;
    }
    if (item.noisefloor !== undefined && item.noisefloor !== null) {
      if (!isInt(item.noisefloor) || item.noisefloor > 0 || item.noisefloor < -200) return reject('bad_noise_floor');
      rec.noise_floor_dbm = item.noisefloor;
    }
    if (item.power !== undefined && item.power !== null) {
      const m = /^(\d{1,3}(?:\.\d)?)w$/.exec(String(item.power));
      if (!m) return reject('bad_power');
      rec.tx_power_w = Number(m[1]);
    }
    // An altitude is stored only with a known vertical reference; one without is dropped, the item is kept.
    const hasRef = item.altitude_ref === 'msl' || item.altitude_ref === 'ellipsoid';
    if (item.altitude !== undefined && item.altitude !== null && hasRef) {
      if (!isInt(item.altitude) || item.altitude < -1000 || item.altitude > 20000) return reject('bad_altitude');
      rec.altitude = { meters: item.altitude, reference: item.altitude_ref };
      if (item.altitude_acc !== undefined && item.altitude_acc !== null) {
        if (!isInt(item.altitude_acc) || item.altitude_acc < 0) return reject('bad_altitude');
        rec.altitude.accuracy_m = item.altitude_acc;
      }
    }
  }

  if (kind === 'tx' || kind === 'rx') {
    const hr = item.heard_repeats;
    if (typeof hr !== 'string') return reject('bad_heard_repeats');
    if (hr === 'None') {
      if (kind === 'rx') return reject('bad_heard_repeats');
      rec.heard = [];
    } else {
      rec.heard = [];
      for (const part of hr.split(',')) {
        const m = /^([0-9A-Fa-f]+)\((-?\d+(?:\.\d+)?|null)\)$/.exec(part);
        const id = m && repeaterId(m[1]);
        if (!id) return reject('bad_heard_repeats');
        const entry = { ...id };
        if (m[2] !== 'null') {
          const snr = Number(m[2]);
          if (!snrOk(snr)) return reject('bad_snr');
          entry.snr_db = snr;
        }
        rec.heard.push(entry);
      }
      if (kind === 'rx' && rec.heard.length !== 1) return reject('bad_heard_repeats');
    }
  } else if (kind === 'disc') {
    if (item.repeater_id === 'None') {
      rec.none_heard = true;
    } else {
      const id = repeaterId(item.repeater_id);
      if (!id) return reject('bad_repeater_id');
      if (item.node_type !== 'REPEATER' && item.node_type !== 'ROOM') return reject('bad_node_type');
      if (typeof item.public_key !== 'string' || !PUBKEY.test(item.public_key)) return reject('bad_public_key');
      if (!upper(item.public_key).startsWith(id.repeater_id)) return reject('repeater_id_key_mismatch');
      rec.node = { ...id, node_type: item.node_type, public_key: upper(item.public_key) };
      if (!measure(rec.node, item)) return reject('bad_measurement');
    }
  } else if (kind === 'trace') {
    const id = repeaterId(item.repeater_id);
    if (!id) return reject('bad_repeater_id');
    rec.node = { ...id };
    if (!measure(rec.node, item)) return reject('bad_measurement');
  } else if (kind === 'defer') {
    if (item.held !== 'tx' && item.held !== 'disc') return reject('bad_held');
    rec.held = item.held;
  } else if (kind === 'scopes') {
    if (typeof item.public_key !== 'string' || !PUBKEY.test(item.public_key)) return reject('bad_public_key');
    if (!Array.isArray(item.scopes) || item.scopes.length > params.scopes_max_entries || !item.scopes.every(scopeName)) return reject('bad_scopes');
    rec.scopes = { public_key: upper(item.public_key), names: [...item.scopes] };
  }

  const read = new Set(READ[type]);
  const ignored = Object.keys(item).filter((k) => !read.has(k) && !DROPPED.includes(k)).sort();
  const dropped = DROPPED.filter((k) => k in item);
  if (!contactOptIn && 'contact' in item) dropped.push('contact');
  if (item.altitude !== undefined && item.altitude !== null && !rec.altitude && kind !== 'defer' && kind !== 'scopes') dropped.push('altitude');
  return { status: 'mapped', record: rec, ignored_fields: ignored, dropped_fields: dropped.sort() };
}

// Local and remote measurements of a DISC or TRACE. A reading the app could not read is 0 upstream: an RSSI of 0 is
// impossible (it is negative) so it is unknown; an SNR of 0 is a possible reading and is kept as sent.
function measure(node, item) {
  if (item.local_snr !== undefined && item.local_snr !== null) { if (!snrOk(item.local_snr)) return false; node.local_snr_db = item.local_snr; }
  if (item.remote_snr !== undefined && item.remote_snr !== null) { if (!snrOk(item.remote_snr)) return false; node.remote_snr_db = item.remote_snr; }
  if (item.local_rssi !== undefined && item.local_rssi !== null && item.local_rssi !== 0) { if (!rssiOk(item.local_rssi)) return false; node.local_rssi_dbm = item.local_rssi; }
  return true;
}

// ---- the native item ---------------------------------------------------------------------------------------------

const NATIVE_KEYS = {
  common: ['observation_id', 'kind', 'captured_at', 'position', 'radio', 'contact_prefix', 'zone_code'],
  measured: ['external_antenna', 'noise_floor_dbm', 'tx_power_w', 'altitude'],
  tx: ['heard'], rx: ['heard'], disc: ['node', 'none_heard'], trace: ['node'], defer: ['held'], scopes: ['scopes'],
};

/** Returns a rejection reason, or null. A native item is the canonical record minus what the credential decides. */
export function validateNative(item, ctx) {
  const { now, params = PARAMS } = ctx;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return 'not_an_object';
  for (const k of Object.keys(item)) if (CONTENT_KEY.test(k)) return 'content_not_accepted';
  if (!KINDS.includes(item.kind)) return 'bad_kind';
  const allowed = new Set([...NATIVE_KEYS.common, ...(item.kind === 'defer' || item.kind === 'scopes' ? [] : NATIVE_KEYS.measured), ...NATIVE_KEYS[item.kind]]);
  for (const k of Object.keys(item)) if (!allowed.has(k)) return 'unknown_field';
  if (typeof item.observation_id !== 'string' || !/^n_[0-9a-f]{32}$/.test(item.observation_id)) return 'bad_observation_id';
  const p = item.position;
  if (!p || !isNum(p.lat) || !isNum(p.lon) || p.lat < -90 || p.lat > 90 || p.lon < -180 || p.lon > 180 || (p.lat === 0 && p.lon === 0)) return 'bad_position';
  if (!isInt(item.captured_at) || item.captured_at < params.min_captured_at) return 'bad_time';
  if (item.captured_at > now + params.max_future_skew_s) return 'time_in_future';
  if (item.radio !== undefined) {
    const r = item.radio;
    if (!r || !isNum(r.frequency_mhz) || !isNum(r.bandwidth_khz) || !isInt(r.spreading_factor) || !isInt(r.coding_rate) || r.spreading_factor < 5 || r.spreading_factor > 12 || r.coding_rate < 5 || r.coding_rate > 8) return 'bad_radio_preset';
  }
  if (item.altitude !== undefined && (!item.altitude || !isInt(item.altitude.meters) || !['msl', 'ellipsoid'].includes(item.altitude.reference))) return 'altitude_without_reference';
  if (item.noise_floor_dbm !== undefined && (!isInt(item.noise_floor_dbm) || item.noise_floor_dbm > 0 || item.noise_floor_dbm < -200)) return 'bad_noise_floor';
  const heardOk = (h) => h && repeaterId(h.repeater_id)?.repeater_id === h.repeater_id && h.id_bytes === h.repeater_id.length / 2 && (h.snr_db === undefined || snrOk(h.snr_db));
  if (item.kind === 'tx' && !(Array.isArray(item.heard) && item.heard.every(heardOk))) return 'bad_heard_repeats';
  if (item.kind === 'rx' && !(Array.isArray(item.heard) && item.heard.length === 1 && heardOk(item.heard[0]))) return 'bad_heard_repeats';
  if (item.kind === 'disc' && !item.none_heard && !(item.node && heardOk(item.node) && PUBKEY.test(item.node.public_key ?? ''))) return 'bad_node';
  if (item.kind === 'trace' && !(item.node && heardOk(item.node))) return 'bad_node';
  if (item.kind === 'defer' && item.held !== 'tx' && item.held !== 'disc') return 'bad_held';
  if (item.kind === 'scopes' && !(item.scopes && PUBKEY.test(item.scopes.public_key ?? '') && Array.isArray(item.scopes.names) && item.scopes.names.length <= params.scopes_max_entries && item.scopes.names.every(scopeName))) return 'bad_scopes';
  return null;
}

// ---- a Deployment of full peers ----------------------------------------------------------------------------------

const err = (status, code, retryable = false, extra = {}) => ({ status, error: { code, retryable }, ...extra });

/** One full Backend's coverage store and its log of federation events. Each Peer has its own; none shares a file. */
export class Peer {
  constructor(name, deployment) {
    this.name = name;
    this.dep = deployment;
    this.records = new Map(); // observation_id -> record
    this.tombstones = new Map(); // observation id -> when this peer first knew of the deletion
    this.retired = new Map(); // source id -> when this peer first knew of the retirement
    this.log = []; // [{log_seq, type, ...}] append-only; a catch-up skips what is no longer eligible
    this.epoch = 1; // changes when the log is reset; an older cursor is then expired
    this.storageUp = true;
    this.conflicts = 0;
    this.requests = 0;
  }

  get now() { return this.dep.now; }
  retentionCutoff() { return this.now - this.dep.retentionDays * 86400; }
  eligible(rec) {
    return !this.tombstones.has(rec.observation_id) && !this.retired.has(rec.source_id) && rec.captured_at >= this.retentionCutoff();
  }
  eligibleRecords() { return [...this.records.values()].filter((r) => this.eligible(r)).sort((a, b) => (a.observation_id < b.observation_id ? -1 : 1)); }
  stateDigest() { return createHash('sha256').update(stable({ r: this.eligibleRecords().map((r) => [r.observation_id, digest(r)]), t: [...this.tombstones.keys()].sort(), s: [...this.retired.keys()].sort() })).digest('hex'); }

  /** Forgets tombstones and retirements kept for retention plus 30 days: a copy that old is refused as expired anyway. */
  prune() {
    const keep = (this.dep.retentionDays + this.dep.params.tombstone_extra_days) * 86400;
    for (const [k, t] of this.tombstones) if (this.now - t > keep) this.tombstones.delete(k);
    for (const [k, t] of this.retired) if (this.now - t > keep) this.retired.delete(k);
  }

  append(event) { this.log.push({ log_seq: this.log.length + 1, ...event }); }

  /** Stores a record. Returns 'accepted', 'duplicate' or a rejection reason. The same rule serves ingestion and catch-up. */
  store(rec) {
    if (this.retired.has(rec.source_id)) return 'source_retired';
    if (this.tombstones.has(rec.observation_id)) return 'tombstoned';
    if (rec.captured_at < this.retentionCutoff()) return 'expired';
    const have = this.records.get(rec.observation_id);
    if (have) {
      const a = digest(have);
      const b = digest(rec);
      if (a === b) return 'duplicate';
      this.conflicts++;
      if (b < a) { this.records.set(rec.observation_id, rec); this.append({ type: 'observation', record: rec }); } // the smaller digest wins, on every peer
      return 'duplicate';
    }
    this.records.set(rec.observation_id, rec);
    this.append({ type: 'observation', record: rec });
    return 'accepted';
  }
  tombstone(id) {
    if (this.tombstones.has(id)) return false;
    this.tombstones.set(id, this.now);
    this.records.delete(id);
    this.append({ type: 'tombstone', observation_id: id });
    return true;
  }
  retire(sourceId) {
    if (this.retired.has(sourceId)) return false;
    this.retired.set(sourceId, this.now);
    for (const [id, r] of this.records) if (r.source_id === sourceId) this.records.delete(id);
    this.append({ type: 'source_retired', source_id: sourceId });
    return true;
  }

  // -- ingestion -----------------------------------------------------------------------------------------------

  authenticate(handle, kind) {
    const c = this.dep.credentials[handle];
    if (!c || c.deployment_id !== this.dep.id) return err(401, 'unauthenticated');
    if (c.revoked) return err(401, 'credential_revoked');
    if (c.kind !== kind) return err(403, 'wrong_credential_kind');
    if (kind === 'peer') return { credential: c };
    const s = this.dep.sources[c.source_id];
    if (!s || s.retired) return err(401, 'credential_revoked');
    if (s.consent_record?.withdrawn_at !== undefined) return err(403, 'consent_withdrawn');
    if (!s.consent_record) return err(403, 'consent_required');
    return { credential: c, source: s };
  }

  /** The native upload. `body` is the parsed request, `bytes` its size on the wire. */
  nativeUpload(handle, body, bytes = 0) {
    this.requests++;
    const auth = this.authenticate(handle, 'native');
    if (auth.error) return auth;
    const bound = this.dep.params;
    if (bytes > bound.max_body_bytes) return err(413, 'payload_too_large');
    if (!body || typeof body !== 'object' || !Array.isArray(body.observations)) return err(400, 'bad_request');
    if (body.observations.length === 0) return err(400, 'empty_batch');
    if (body.observations.length > bound.native_max_batch) return err(413, 'batch_too_large');
    if (this.dep.overloaded) return err(429, 'rate_limited', true, { retry_after_s: 30 });
    if (!this.storageUp) return err(503, 'storage_unavailable', true, { retry_after_s: 5 });
    const ctx = { now: this.now, params: bound };
    return this.commit(body.observations.map((item) => {
      const reason = validateNative(item, ctx);
      if (reason) return { rejected: reason, id: item?.observation_id };
      const own = stripNative(item);
      const dropped = [];
      if (own.contact_prefix !== undefined && auth.source.contact_opt_in !== true) { delete own.contact_prefix; dropped.push('contact_prefix'); }
      return { record: { ...own, source_id: auth.source.source_id, origin: 'native', evidence: EVIDENCE[item.kind] }, ignored: [], dropped };
    }), 'native');
  }

  /** The compatibility route for an unmodified MeshMapper app: POST {"data":[...]} with X-API-Key. */
  adapterUpload(handle, body, bytes = 0) {
    this.requests++;
    const auth = this.authenticate(handle, 'adapter');
    if (auth.error) return auth;
    const bound = this.dep.params;
    if (bytes > bound.max_body_bytes) return err(413, 'payload_too_large');
    if (!body || typeof body !== 'object' || !Array.isArray(body.data)) return err(400, 'bad_request');
    if (body.data.length === 0) return err(400, 'empty_batch');
    if (body.data.length > bound.adapter_max_batch) return err(413, 'batch_too_large');
    if (this.dep.overloaded) return err(429, 'rate_limited', true, { retry_after_s: 30 });
    if (!this.storageUp) return err(503, 'storage_unavailable', true, { retry_after_s: 5 });
    const ctx = { sourceId: auth.source.source_id, now: this.now, params: bound, contactOptIn: auth.source.contact_opt_in === true };
    return this.commit(body.data.map((item) => {
      const m = mapMeshMapperItem(item, ctx);
      if (m.status === 'ignored') return { ignoredType: m.reason };
      if (m.status === 'rejected') return { rejected: m.reason };
      return { record: m.record, ignored: m.ignored_fields, dropped: m.dropped_fields };
    }), 'adapter');
  }

  // One transaction: every accepted item of the request is committed, or none is (a storage fault is 503 above).
  commit(prepared, route) {
    const results = prepared.map((p, index) => {
      if (p.ignoredType) return { index, status: 'ignored', reason: p.ignoredType };
      if (p.rejected) return { index, status: 'rejected', reason: p.rejected, retryable: false };
      const outcome = this.store(p.record);
      const r = { index, observation_id: p.record.observation_id };
      if (outcome === 'accepted' || outcome === 'duplicate') r.status = outcome;
      else { r.status = 'rejected'; r.reason = outcome; r.retryable = false; }
      if (r.status !== 'rejected') { if (p.ignored.length) r.ignored_fields = p.ignored; if (p.dropped.length) r.dropped_fields = p.dropped; }
      return r;
    });
    const count = (s) => results.filter((r) => r.status === s).length;
    return { status: 200, body: { durable: true, accepted: count('accepted'), duplicate: count('duplicate'), rejected: count('rejected'), ignored: count('ignored'), results } };
  }

  // -- federation catch-up -------------------------------------------------------------------------------------

  /** What a same-Deployment peer reads: events after a cursor, in log order, in a bounded page. */
  catchUp(handle, { after = null, limit = 100 } = {}) {
    const auth = this.authenticate(handle, 'peer');
    if (auth.error) return auth;
    if (!isInt(limit) || limit < 1 || limit > this.dep.params.catchup_max_limit) return err(400, 'bad_request');
    let from = 0;
    if (after !== null) {
      const m = /^c(\d+)\.(\d+)$/.exec(after);
      if (!m) return err(400, 'bad_cursor');
      if (Number(m[1]) !== this.epoch || Number(m[2]) > this.log.length) return err(410, 'cursor_expired');
      from = Number(m[2]);
    }
    const events = [];
    let last = from;
    let i = from;
    for (; i < this.log.length && events.length < limit; i++) {
      const e = this.log[i];
      last = e.log_seq;
      if (e.type === 'observation' && !this.eligible(e.record)) continue; // deleted, retired or expired since: not sent
      if (e.type === 'observation' && this.records.get(e.record.observation_id) !== e.record) continue; // superseded by a later write
      events.push(e);
    }
    return { status: 200, body: { events, next_cursor: `c${this.epoch}.${last}`, has_more: i < this.log.length } };
  }

  /** Applies one event received from a peer. Idempotent and order independent. */
  apply(e) {
    if (e.type === 'observation') return this.store(e.record);
    if (e.type === 'tombstone') return this.tombstone(e.observation_id) ? 'applied' : 'duplicate';
    if (e.type === 'source_retired') return this.retire(e.source_id) ? 'applied' : 'duplicate';
    return 'unknown_event';
  }

  /** Pulls from another peer until it has nothing more (or `maxPages` pages). Returns the pages read. */
  pull(from, handle, { limit = 100, maxPages = Infinity } = {}) {
    const key = `${from.name}`;
    this.cursors ??= {};
    let pages = 0;
    while (pages < maxPages) {
      const r = from.catchUp(handle, { after: this.cursors[key] ?? null, limit });
      if (r.error?.code === 'cursor_expired' && this.cursors[key] !== undefined) { delete this.cursors[key]; continue; } // read again from the start
      if (r.error) return { pages, error: r.error, status: r.status };
      for (const e of r.body.events) this.apply(e);
      this.cursors[key] = r.body.next_cursor;
      pages++;
      if (!r.body.has_more) return { pages, done: true };
    }
    return { pages, done: false };
  }

  /** Rebuilds the log from the current state and starts a new epoch: a cursor from the old one is expired. */
  compact() {
    this.epoch++;
    const records = [...this.records.values()].filter((r) => this.eligible(r));
    this.log = [];
    for (const r of records) this.append({ type: 'observation', record: r });
    for (const t of [...this.tombstones.keys()].sort()) this.append({ type: 'tombstone', observation_id: t });
    for (const s of [...this.retired.keys()].sort()) this.append({ type: 'source_retired', source_id: s });
  }

  // -- who reads raw records -------------------------------------------------------------------------------------

  /**
   * The raw records a reader may see. The source's owner sees them in full; the owner of the source's fleet sees them
   * with the position rounded, the time cut to the hour, and without altitude, contact key or identifiers; nobody else sees any, an Instance Admin included.
   * Public output is not a read of raw records and goes only through the publication contract.
   */
  read(reader) {
    const out = [];
    for (const rec of this.eligibleRecords()) {
      const src = this.dep.sources[rec.source_id];
      if (!src) continue;
      if (reader.role === 'user' && reader.user === src.owner_user) out.push(rec);
      else if (reader.role === 'fleet_owner' && src.fleet_id !== undefined && reader.fleet_id === src.fleet_id) out.push(coarsen(rec, this.dep.params));
    }
    // The fleet view is ordered by hour and place, never by the exact time: the order must not give back what the cut took.
    if (reader.role === 'fleet_owner') out.sort((a, b) => { const ka = stable([a.captured_at, a.position.lat, a.position.lon, a.kind, a]); const kb = stable([b.captured_at, b.position.lat, b.position.lon, b.kind, b]); return ka < kb ? -1 : ka > kb ? 1 : 0; });
    return out;
  }

  // -- deletion and consent --------------------------------------------------------------------------------------

  deleteRecord(id) { return this.tombstone(id); }
  /** Consent withdrawn with deletion: the source is retired for ever, on every peer once the event arrives. */
  deleteSource(sourceId) { this.dep.sources[sourceId].retired = true; this.dep.sources[sourceId].consent = 'withdrawn'; return this.retire(sourceId); }
}

function stripNative(item) {
  const { ...rest } = item;
  return rest;
}

export class Deployment {
  /** `registry` is the table of credentials every Deployment shares by handle; each credential names its own Deployment. */
  constructor(setup, registry = {}) {
    this.id = setup.id;
    this.now = setup.now;
    this.retentionDays = Math.min(setup.retention_days, PARAMS.max_retention_days);
    this.params = { ...PARAMS, ...(setup.params ?? {}) };
    this.sources = Object.fromEntries((setup.sources ?? []).map((s) => [s.source_id, { ...s }]));
    this.credentials = registry;
    for (const c of setup.credentials ?? []) registry[c.handle] = { ...c, deployment_id: c.deployment_id ?? setup.id };
    this.peers = Object.fromEntries(setup.peers.map((n) => [n, new Peer(n, this)]));
    this.overloaded = false;
  }
}

/**
 * The view a fleet owner gets. Position rounded to 3 decimals (within 100 m); time cut to the hour; no altitude, no
 * contact key, and no observation or source identifier, so nothing in a record names the same observer as another.
 */
export function coarsen(rec, params = PARAMS) {
  const { altitude, contact_prefix, observation_id, source_id, captured_at, ...rest } = rec;
  const f = 10 ** params.coarse_decimals;
  return { ...rest, captured_at: Math.floor(captured_at / params.coarse_time_s) * params.coarse_time_s, time_precision_s: params.coarse_time_s, position: { lat: Math.round(rec.position.lat * f) / f, lon: Math.round(rec.position.lon * f) / f, precision_m: params.coarse_precision_m } };
}

/** Who may create an ingestion credential for a source (ADR-008): a user for their own, a fleet owner for the fleet, an Instance Admin for global. */
export function mayCreateCredential(actor, source) {
  if (actor.role === 'instance_admin') return true;
  if (source.scope === 'global') return false;
  if (actor.role === 'user') return source.scope === 'user' && source.owner_user === actor.user;
  if (actor.role === 'fleet_owner') return source.scope === 'fleet' && source.fleet_id !== undefined && source.fleet_id === actor.fleet_id;
  return false;
}
