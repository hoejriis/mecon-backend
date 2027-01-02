// A reference model of the Reader API's native coverage credentials (reader-api/v1, draft 22): the fake Backend the
// native cases are executed against in contracts/. It is not an implementation of the Backend and proves only that the
// written rules and the cases agree. It models: the sources a signed-in account owns (scope `user`, in this
// Deployment), the `native` credential of each (issued once with its value, rotated, revoked), the consent record
// of each (recorded, withdrawn with or without deletion), the replay of an issuing request by its Idempotency-Key, the
// session kinds (a cookie, an agent token), what ends a session and what an account's deletion does, and the upload
// route of coverage ingestion as the runner reaches it (`native-upload`), reduced to the answers this contract's rules
// decide: 401 `unauthenticated`, 401 `credential_revoked`, 403 `consent_required`, 403 `consent_withdrawn`, 200.
// The refusals are checked in the order of the contract text.
// Rule ids (docs/READER_API_CONTRACT.md, "Native coverage credentials"): native-own, native-issue, native-once,
// native-idempotent, native-consent, native-withdraw, native-revoke, native-rotate, native-session, native-account,
// native-scope, native-capability, native-order.
import { createHash } from 'node:crypto';

// The major version only: the draft number is stated in reader-api/v1/openapi.yaml (info.version) and nowhere else.
export const CONTRACT_VERSION = 'mecon-reader-api/1';
/** The operations that change something: they need a valid CSRF token and the Reader's own origin with the cookie. */
export const NATIVE_WRITE_OPERATIONS = ['createCoverageSource', 'recordCoverageConsent', 'withdrawCoverageConsent', 'rotateCoverageCredential', 'revokeCoverageCredential'];
export const NATIVE_OPERATIONS = ['listCoverageSources', 'getCoverageSource', ...NATIVE_WRITE_OPERATIONS];
/** The 409 refusals this extension adds. */
export const NATIVE_REFUSALS = { source_retired: 'consent recorded or a credential issued for a retired source', consent_not_recorded: 'a withdrawal of a source that never had a consent record' };
/** The answers of the upload route this contract's rules decide. */
export const UPLOAD_ANSWERS = ['unauthenticated', 'credential_revoked', 'consent_required', 'consent_withdrawn', null];
export const RULES = ['native-own', 'native-issue', 'native-once', 'native-idempotent', 'native-consent', 'native-withdraw', 'native-revoke', 'native-rotate', 'native-session', 'native-account', 'native-scope', 'native-capability', 'native-order'];

const NOW = '2030-01-01T00:00:00Z';
const NOW_S = 1893456000; // 2030-01-01T00:00:00Z in Unix seconds
const id128 = (v) => typeof v === 'string' && v.length >= 1 && v.length <= 128;
const ok = (status, body) => ({ status, body });
const err = (status, code) => ({ status, body: { code, message: `${code} (synthetic)`, request_id: 'req_synthetic_ref', retryable: false } });
const SOURCE_ID = /^src_[0-9a-f]{16}$/;

export class NativeBackend {
  constructor(world, { served = true } = {}) {
    this.world = world; // never changed: every state lives below
    this.served = served;
    this.switches = { coverage_sources: 'on', ...(world.switches ?? {}) };
    this.sessions = new Map(); // client -> { user, kind: 'cookie' | 'token' }
    this.n = 0;
    this.ids = new Map();
    this.sources = []; // { id, owner, label, seq, state, consent, credentials: [{ id, value, created_at, expires_at, state, revoked_at }], stored }
    this.byValue = new Map(); // credential value -> { source, credential }
    this.keys = new Map(); // `${user}|${key}` -> { fingerprint, source, credential }
    this.uploads = []; // what the upload route answered, in order (the observable `native-uploads`)
    this.retired = []; // source ids whose records were deleted (the observable `retired-sources`)
    this.deleted = new Set(); // accounts that were deleted
    this.issued = []; // { value, answers }: every value issued, and in how many answers it appeared
    this.snapshots = []; // at every upload that stored something: what held at that moment
    this.history = new Map(); // credential id -> every state it has been in
    this.reads = []; // { user, ids }: the source ids every list and get answered
    this.sent = []; // { operation, status, text }: every answer body, as sent
    this.seq = 0;
  }

  mint(prefix, bytes) { return `${prefix}${createHash('sha256').update(`${++this.n}:${prefix}:synthetic`).digest('hex').slice(0, bytes)}`; }
  idOf(name, prefix) {
    if (!this.ids.has(name)) this.ids.set(name, `${prefix}_${(++this.n).toString(36)}_${createHash('sha256').update(String(this.n) + prefix).digest('hex').slice(0, 10)}`);
    return this.ids.get(name);
  }
  on() { return this.served && this.switches.coverage_sources === 'on'; }
  userId(user) { return this.idOf(user, 'usr'); }
  record(cred, state) { cred.state = state; this.history.get(cred.id).push(state); }

  // ---- runner actions
  action(name, args) {
    if (name === 'sign-in') { if (this.deleted.has(args.user)) throw new Error(`${args.user} was deleted`); this.sessions.set(args.client, { user: args.user, kind: 'cookie' }); return; }
    if (name === 'agent-token') { this.sessions.set(args.client, { user: args.user, kind: 'token' }); return; }
    if (name === 'end-session') { this.sessions.delete(args.client); return; }
    if (name === 'set-switch') { this.switches[args.switch] = args.value; return; }
    if (name === 'delete-account') { this.deleteAccount(args.user); return; }
    if (name === 'native-upload') { this.upload(args.value); return; }
    throw new Error(`unknown action ${name}`);
  }

  /** An account's deletion revokes all its credentials and withdraws consent with deletion for its sources. */
  deleteAccount(user) {
    this.deleted.add(user);
    for (const [c, s] of [...this.sessions]) if (s.user === user) this.sessions.delete(c);
    for (const src of this.sources.filter((x) => x.owner === user)) this.retire(src);
  }
  /** Retires a source: its credentials are revoked, its records deleted, and no later record is accepted. */
  retire(src) {
    for (const c of src.credentials) if (c.state === 'active') { this.record(c, 'revoked'); c.revoked_at = NOW; }
    if (src.state !== 'retired') this.retired.push(src.id);
    src.state = 'retired';
    src.stored = 0;
  }

  /** The upload route of coverage ingestion, reduced to what this contract's rules decide. */
  upload(value) {
    const found = this.byValue.get(value);
    const rec = { credential: value, status: 200, code: null, stored: 1 };
    if (!found) Object.assign(rec, { status: 401, code: 'unauthenticated', stored: 0 });
    else if (found.credential.state !== 'active') Object.assign(rec, { status: 401, code: 'credential_revoked', stored: 0 });
    else if (!found.source.consent) Object.assign(rec, { status: 403, code: 'consent_required', stored: 0 });
    else if (found.source.consent.withdrawn_at !== undefined) Object.assign(rec, { status: 403, code: 'consent_withdrawn', stored: 0 });
    if (rec.stored) {
      found.source.stored += 1;
      this.snapshots.push({ source: found.source.id, credential: found.credential.state, consent: found.source.consent?.withdrawn_at === undefined && !!found.source.consent, retired: found.source.state === 'retired' });
    }
    this.uploads.push(rec);
  }
  observe(name) {
    if (name === 'native-uploads') return structuredClone(this.uploads);
    if (name === 'retired-sources') return this.retired.map((source_id) => ({ source_id }));
    throw new Error(`unknown observable ${name}`);
  }

  // ---- operations
  handle(client, req) {
    const session = this.sessions.get(client);
    const user = session?.user;
    let res;
    if (!['getSession', 'logout', ...NATIVE_OPERATIONS].includes(req.operation)) throw new Error(`the reference does not serve ${req.operation}`);
    const write = ['logout', ...NATIVE_WRITE_OPERATIONS].includes(req.operation);
    if (!user) res = err(401, 'unauthenticated');
    else if (req.operation === 'getSession') res = this.getSession(session);
    else if (req.operation === 'logout' && session.kind === 'token') res = err(403, 'forbidden');
    else if (req.operation === 'logout') { this.sessions.delete(client); res = { status: 204, body: null }; }
    else if (!this.on()) res = err(404, 'not_found');
    else if (write && session.kind === 'cookie' && ['wrong', 'absent'].includes(req.csrf)) res = err(403, 'csrf_failed');
    else if (write && session.kind === 'cookie' && req.origin === 'foreign') res = err(403, 'origin_rejected');
    else if (write && session.kind === 'token') res = err(403, 'forbidden');
    else res = this[req.operation](user, req);
    if (res.status === 200 && ['listCoverageSources', 'getCoverageSource'].includes(req.operation)) this.reads.push({ user, ids: (res.body.items ?? [res.body]).map((s) => s.source_id) });
    this.sent.push({ operation: req.operation, status: res.status, text: JSON.stringify(res.body ?? null) });
    return res;
  }

  getSession(session) {
    const caps = { devices: 'available', messaging: 'available', send: 'available', events: 'available', observations: 'unavailable' };
    if (this.served) caps.coverage_sources = this.on() ? 'available' : 'unavailable';
    const body = { user: { id: this.userId(session.user), display_name: this.world.users[session.user].display_name }, capabilities: caps, contract_version: '1.0', expires_at: '2030-01-31T00:00:00Z' };
    if (session.kind === 'token') body.credential = 'agent_token'; else body.csrf_token = 'csrf_synthetic_0123456789abcdef';
    return ok(200, body);
  }

  credentialBody(c) { return { id: c.id, kind: 'native', created_at: c.created_at, expires_at: c.expires_at, state: c.state, revoked_at: c.revoked_at }; }
  sourceBody(s) {
    return { source_id: s.id, scope: 'user', label: s.label, created_at: NOW, state: s.state, consent: s.consent ? structuredClone(s.consent) : null, credentials: s.credentials.map((c) => this.credentialBody(c)) };
  }
  /** The caller's own source of this id, or null: another account's source is one that does not exist. */
  own(user, id) { return typeof id === 'string' && SOURCE_ID.test(id) ? this.sources.find((s) => s.owner === user && s.id === id) ?? null : null; }

  newCredential(src) {
    const c = { id: this.mint('ccr_', 12), value: this.mint('mcc_', 48), created_at: NOW, expires_at: null, state: 'active', revoked_at: null };
    this.history.set(c.id, ['active']);
    src.credentials.unshift(c);
    this.byValue.set(c.value, { source: src, credential: c });
    this.issued.push({ value: c.value, answers: 0 });
    return c;
  }
  issuedBody(src, c) {
    this.issued.find((i) => i.value === c.value).answers += 1;
    return ok(201, { source_id: src.id, credential: { id: c.id, kind: 'native', created_at: c.created_at, expires_at: c.expires_at, value: c.value } });
  }

  listCoverageSources(user) {
    const items = this.sources.filter((s) => s.owner === user).sort((a, b) => b.seq - a.seq).map((s) => this.sourceBody(s));
    return ok(200, { items, next_cursor: null, as_of: NOW });
  }
  getCoverageSource(user, req) {
    const s = this.own(user, req.path?.source_id);
    return s ? ok(200, this.sourceBody(s)) : err(404, 'not_found');
  }

  createCoverageSource(user, req) {
    const key = req.headers?.['Idempotency-Key'];
    if (!id128(key)) return err(422, 'invalid');
    const b = req.body;
    const known = ['label'];
    if (b === null || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !known.includes(k)) || (b.label !== undefined && !(typeof b.label === 'string' && b.label.length >= 1 && b.label.length <= 64))) return err(422, 'invalid');
    const fingerprint = `${req.operation}|${JSON.stringify(b)}`;
    const held = this.keys.get(`${user}|${key}`);
    if (held) return held.fingerprint === fingerprint ? this.refBody(held) : err(409, 'conflict');
    const src = { id: `src_${this.mint('', 16)}`, owner: user, label: b.label ?? null, seq: ++this.seq, state: 'active', consent: null, credentials: [], stored: 0 };
    this.sources.push(src);
    const c = this.newCredential(src);
    this.keys.set(`${user}|${key}`, { fingerprint, source: src, credential: c });
    return this.issuedBody(src, c);
  }
  /** The replay: the source and the credential as it stands now, never the value. */
  refBody(held) { return ok(200, { source_id: held.source.id, credential: this.credentialBody(held.credential) }); }

  recordCoverageConsent(user, req) {
    const s = this.own(user, req.path?.source_id);
    if (!s) return err(404, 'not_found');
    const b = req.body;
    if (b === null || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => !['notice_version', 'scope'].includes(k))
      || !(typeof b.notice_version === 'string' && b.notice_version.length >= 1 && b.notice_version.length <= 64) || b.scope !== 'deployment_storage') return err(422, 'invalid');
    if (s.state === 'retired') return err(409, 'source_retired');
    if (s.consent && s.consent.withdrawn_at === undefined) return ok(200, structuredClone(s.consent));
    s.consent = { source_id: s.id, granted_by: this.userId(user), granted_at: NOW_S, notice_version: b.notice_version, scope: 'deployment_storage' };
    return ok(201, structuredClone(s.consent));
  }

  withdrawCoverageConsent(user, req) {
    const s = this.own(user, req.path?.source_id);
    if (!s) return err(404, 'not_found');
    const b = req.body;
    if (b === null || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => k !== 'with_deletion') || typeof b.with_deletion !== 'boolean') return err(422, 'invalid');
    if (!s.consent) return err(409, 'consent_not_recorded');
    if (s.state === 'retired') return ok(200, structuredClone(s.consent));
    if (s.consent.withdrawn_at === undefined) { s.consent.withdrawn_at = NOW_S; s.consent.withdrawn_with_deletion = false; }
    if (b.with_deletion) { s.consent.withdrawn_with_deletion = true; this.retire(s); }
    return ok(200, structuredClone(s.consent));
  }

  rotateCoverageCredential(user, req) {
    const key = req.headers?.['Idempotency-Key'];
    if (!id128(key)) return err(422, 'invalid');
    const s = this.own(user, req.path?.source_id);
    if (!s) return err(404, 'not_found');
    const fingerprint = `${req.operation}|${s.id}`;
    const held = this.keys.get(`${user}|${key}`);
    if (held) return held.fingerprint === fingerprint ? this.refBody(held) : err(409, 'conflict');
    if (s.state === 'retired') return err(409, 'source_retired');
    // One operation: the previous credential is revoked as the new one is issued.
    for (const c of s.credentials) if (c.state === 'active') { this.record(c, 'revoked'); c.revoked_at = NOW; }
    const c = this.newCredential(s);
    this.keys.set(`${user}|${key}`, { fingerprint, source: s, credential: c });
    return this.issuedBody(s, c);
  }

  revokeCoverageCredential(user, req) {
    const s = this.own(user, req.path?.source_id);
    const c = s?.credentials.find((x) => x.id === req.path?.credential_id);
    if (!c) return err(404, 'not_found');
    if (c.state === 'active') { this.record(c, 'revoked'); c.revoked_at = NOW; }
    return ok(200, this.credentialBody(c));
  }

  // ---- what no case can forget
  invariantErrors() {
    const out = [];
    for (const s of this.sources) {
      // A source has at most one active credential, and a retired source none.
      const active = s.credentials.filter((c) => c.state === 'active').length;
      if (active > 1) out.push(`the source ${s.id} holds ${active} active credentials`);
      if (s.state === 'retired' && active) out.push(`the retired source ${s.id} holds an active credential`);
      if (s.state === 'retired' && s.stored !== 0) out.push(`the retired source ${s.id} still holds ${s.stored} records`);
      if (s.state === 'retired' && !this.retired.includes(s.id)) out.push(`the retired source ${s.id} was never reported as retired`);
      // The consent record names the owner and storage in this Deployment only.
      if (s.consent && (s.consent.granted_by !== this.userId(s.owner) || s.consent.scope !== 'deployment_storage')) out.push(`the consent of ${s.id} names another holder or scope`);
      // Every source is a user source of its owner, and an account that was deleted owns no active source.
      if (this.deleted.has(s.owner) && (s.state !== 'retired' || s.credentials.some((c) => c.state === 'active'))) out.push(`the deleted account ${s.owner} still has an active source ${s.id}`);
    }
    // A revoked credential never becomes active again.
    for (const [id, h] of this.history) {
      const first = h.findIndex((x) => x !== 'active');
      if (first >= 0 && h.slice(first).some((x) => x !== h[first])) out.push(`the credential ${id} left its final state: ${h.join(' -> ')}`);
    }
    // Nothing is stored unless the credential was active, consent granted and the source not retired at that moment.
    for (const sn of this.snapshots) if (sn.credential !== 'active' || !sn.consent || sn.retired) out.push(`an upload was stored for ${sn.source} without an active credential and granted consent`);
    // A credential's value appears in exactly one answer: the one that issued it, and in no other.
    for (const i of this.issued) {
      if (i.answers !== 1) out.push(`a credential value was issued in ${i.answers} answers`);
      for (const a of this.sent) if (a.text.includes(i.value) && a.status !== 201) out.push(`a ${a.operation} answer (${a.status}) carries a credential value`);
    }
    // Every list and get answered the caller's own sources only.
    for (const r of this.reads) for (const id of r.ids) if (this.sources.find((s) => s.id === id)?.owner !== r.user) out.push(`${r.user} was shown the source ${id} of another account`);
    return out;
  }
  duplicateMessages() { return []; }
}
