// Fake client and fake Deployment for the endpoint discovery and failover contract (contracts/endpoint-discovery/v1).
// FakeWorld stands for the Backends of one or two Deployments, the Proxy path to one of them and the network between
// them and the client; FakeClient is the selector a Reader implements: it verifies a signed catalogue, proves each
// endpoint's identity by challenge, monitors the configured endpoints, chooses one, holds a session per endpoint,
// switches with hysteresis, reconciles events and handles sends. The signature scheme is a stand-in for Ed25519: a key
// pair is named by a label, its public key is 32 bytes derived from the label (written as base64url, as a document
// carries it), a signature is a 64-byte hash of the public key and the payload written as a real one is (86 characters), and a verifier recomputes it from the public
// key alone. Canonical form is RFC 8785 (JCS): for the documents here (objects, arrays, strings, integers) sorting
// keys and JSON.stringify give exactly it. Time is whole seconds, one tick per second, and there is no jitter.
// Nothing here talks to a network.
import { createHash } from 'node:crypto';

export const CONTRACT_VERSION = '1.0.0-draft.4';
export const KIND_RANK = { local: 0, cloud: 1, proxy: 2 };
/** The kinds a web client may use: a browser page reaches a Local Backend only through the Proxy. */
export const WEB_KINDS = ['cloud', 'proxy'];
/** The statuses of a send that are definite refusals: the attempt was not created and ends. 401 and 429 are not among them: they keep the attempt. Any other status is ambiguous. */
export const DEFINITE_REFUSALS = [400, 403, 404, 409, 422];
export const PARAMS = {
  probe_interval_s: 15,
  probe_backoff_max_s: 60,
  down_after: 3,
  up_after: 3,
  window: 20,
  window_min: 10,
  degraded_below: 0.8,
  hold_down_s: 60,
  hold_down_max_s: 900,
  early_failure_s: 300,
  stable_reset_s: 600,
  exchange_ttl_s: 60,
  exchanged_session_max_s: 43200,
  session_refresh_before_s: 3600,
  stale_authz_s: 3600,
  catalogue_max_validity_s: 2592000,
  catalogue_grace_s: 7776000,
  max_endpoints: 8,
  send_timeout_s: 20,
  identity_rate_per_min: 600,
  throttle_retry_after_s: 10,
  throttle_down_after_s: 45,
  exchange_retry_s: 60,
  repost_delays_s: [2, 4],
  event_retain: 5,
};

/** The invitation a client enrols from: an https URL whose fields sit in the fragment, never the query. */
export const INVITATION = {
  format_version: '1',
  max_length: 2048,
  token_header: 'Mecon-Invite',
  fields: ['v', 'd', 'o', 'i'],
  refusals: ['not_https', 'missing_field', 'bad_field', 'repeated_field', 'unsupported_version', 'too_long', 'bad_origin'],
};
export const DEPLOYMENT_ID_PATTERN = /^dep_[0-9a-f]{32}$/;
export const INVITE_ORIGIN_PATTERN = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/;
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,86}$/;

const refuseInvitation = (reason) => ({ accepted: false, reason });
const decode = (v) => { try { return decodeURIComponent(v); } catch { return null; } };
/** The name=value pairs of a fragment, in order. A piece with no equals sign has an empty value; an empty piece is skipped. */
const pairsOf = (fragment) => fragment.split('&').filter((x) => x !== '').map((x) => { const k = x.indexOf('='); return k < 0 ? [x, ''] : [x.slice(0, k), x.slice(k + 1)]; });
const fragmentOf = (text) => { const h = text.indexOf('#'); return h < 0 ? '' : text.slice(h + 1); };

/** Parses an invitation, from a link or from the text of a QR code (the same URL). Reads the fragment only, whatever the host and path. */
export function parseInvitation(text) {
  if (typeof text !== 'string' || !/^https:\/\//.test(text)) return refuseInvitation('not_https');
  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');
  const seen = {};
  for (const [k, v] of pairsOf(fragmentOf(text))) (seen[k] ??= []).push(v);
  if (!seen.v) return refuseInvitation('missing_field');
  if (seen.v.length > 1) return refuseInvitation('repeated_field');
  if (decode(seen.v[0]) !== INVITATION.format_version) return refuseInvitation('unsupported_version');
  for (const k of ['d', 'o', 'i']) if ((seen[k]?.length ?? 0) > 1) return refuseInvitation('repeated_field');
  if (!seen.d) return refuseInvitation('missing_field');
  const d = decode(seen.d[0]);
  if (d === null || !DEPLOYMENT_ID_PATTERN.test(d)) return refuseInvitation('bad_field');
  if (!seen.o) return refuseInvitation('missing_field');
  const o = decode(seen.o[0]);
  if (o === null) return refuseInvitation('bad_field');
  if (!INVITE_ORIGIN_PATTERN.test(o)) return refuseInvitation('bad_origin');
  let token = null;
  if (seen.i) {
    token = decode(seen.i[0]);
    if (token === null || !INVITE_TOKEN_PATTERN.test(token)) return refuseInvitation('bad_field');
  }
  return { accepted: true, deployment_id: d, bootstrap_origin: o, invite_token: token };
}

/** The payload of a QR code for an invitation: the invitation URL itself, as text. */
export const qrPayload = (link) => link;
/** A QR code scanned inside the app is read like any invitation, with no dependence on the host of the link. */
export const scanQr = (text) => parseInvitation(text);

/** What a user types: an https URL with no d field in its fragment is no invitation but one self-hosted endpoint; with a d field it is an invitation. */
export function typedUrl(text) {
  if (typeof text !== 'string' || !/^https:\/\//.test(text)) return refuseInvitation('not_https');
  if (text.length > INVITATION.max_length) return refuseInvitation('too_long');
  if (pairsOf(fragmentOf(text)).some(([k]) => k === 'd')) return { mode: 'invitation', ...parseInvitation(text) };
  let u;
  try { u = new URL(text); } catch { return refuseInvitation('bad_origin'); }
  if (u.username || u.password) return refuseInvitation('bad_origin');
  if (!INVITE_ORIGIN_PATTERN.test(u.origin)) return refuseInvitation('bad_origin');
  return { accepted: true, mode: 'single_endpoint', origin: u.origin };
}

const sortKeys = (o) => (Array.isArray(o) ? o.map(sortKeys) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])])) : o);
export const canon = (o) => JSON.stringify(sortKeys(o));
export const sha = (s) => createHash('sha256').update(s).digest('hex');
/** The public key of a key pair named by a label: 32 bytes, base64url without padding. */
export const pub = (label) => Buffer.from(sha(`public-key:${label}`), 'hex').toString('base64url');
/** The text of a signature: the 64 raw bytes of an Ed25519 signature as base64url without padding, 86 characters. The stand-in makes 64 bytes the way a real signature has them: the SHA-512 of the public key and the payload. */
export const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
/** The text of a pin of a leaf certificate's key: the SHA-256 of its DER SubjectPublicKeyInfo as base64url without padding, 43 characters. */
export const PIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const standIn = (publicKey, payload) => createHash('sha512').update(publicKey + canon(payload)).digest('base64url');
export const sign = (label, payload) => standIn(pub(label), payload);
export const verifySig = (publicKey, payload, sig) => typeof sig === 'string' && sig === standIn(publicKey, payload);
/** The pin of a key pair named by a label, in the stand-in world: 32 bytes as base64url without padding. */
export const pinOf = (label) => createHash('sha256').update(`pin:${label}`).digest('base64url');
/** The Deployment id: dep_ and the first 32 hex digits (128 bits) of the SHA-256 of the genesis public key's 32 raw bytes. */
export const deploymentIdOf = (genesisPublicKey) => `dep_${createHash('sha256').update(Buffer.from(genesisPublicKey, 'base64url')).digest('hex').slice(0, 32)}`;
export const digestOf = (doc) => sha(canon(strip(doc)));
export const hostOf = (origin) => origin.replace(/^https:\/\//, '').replace(/:\d+$/, '');
const strip = (doc) => { const { signature, ...rest } = doc; return rest; };

/** Signs a catalogue body (and the links of its root chain) the way a Deployment's root key does. */
export function signCatalogue(spec) {
  const body = JSON.parse(JSON.stringify(spec.body));
  // The spec names keys by label; the document carries their public keys.
  body.genesis_key = pub(body.genesis_label);
  body.root_key = pub(body.root_label);
  delete body.genesis_label;
  delete body.root_label;
  for (const e of body.endpoints) e.instance_key = pub(e.instance_key);
  body.root_chain = (spec.chain ?? []).map(([from, to]) => ({ from: pub(from), to: pub(to), signature: sign(from, { from: pub(from), to: pub(to) }) }));
  const doc = { ...body, signature: sign(spec.signed_by, body) };
  return { ...doc, ...(spec.tamper_after ?? {}) };
}

/** An endpoint that is not for a public catalogue: a pinned key, or an address literal for a host. */
export const isPrivateEntry = (e) => e.tls?.mode === 'pinned_spki' || /^https:\/\/\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(e.origin ?? '');

/** The two forms of a Deployment id: derived from the genesis key (the default), or given (kept from a Deployment taken over from another peer). */
export const ID_FORMS = ['derived', 'given'];

/**
 * What the client checks about a catalogue document. Returns { ok, reason? } and, when ok, nothing is changed.
 * ctx.source is where an enrolling document came from: 'own_origin' (the origin the web client itself was loaded from) or 'other'.
 */
export function checkCatalogue(doc, ctx) {
  const { pinned, invitation, now, p = PARAMS, source = 'other' } = ctx;
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.endpoints)) return { ok: false, reason: 'malformed' };
  const idForm = doc.deployment_id_form ?? 'derived';
  if (!ID_FORMS.includes(idForm)) return { ok: false, reason: 'unknown_id_form' };
  const ids = new Set();
  for (const e of doc.endpoints) {
    if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(e.origin ?? '')) return { ok: false, reason: /^https:\/\//.test(e.origin ?? '') ? 'origin_has_path' : 'insecure_origin' };
    if (ids.has(e.id)) return { ok: false, reason: 'duplicate_endpoint' };
    ids.add(e.id);
    if (!(e.kind in KIND_RANK)) return { ok: false, reason: 'unknown_kind' };
  }
  if (doc.form === 'public' && doc.endpoints.some(isPrivateEntry)) return { ok: false, reason: 'address_in_public_form' };
  if (doc.endpoints.length > p.max_endpoints) return { ok: false, reason: 'too_many_endpoints' };
  if (doc.expires_at - doc.issued_at > p.catalogue_max_validity_s) return { ok: false, reason: 'validity_too_long' };
  if (!pinned) {
    if (doc.deployment_id !== invitation.deployment_id) return { ok: false, reason: 'deployment_mismatch' };
    if (idForm === 'given') {
      // A given id proves nothing about the genesis key: only the origin the client was loaded from may bind the pair on first contact.
      if (source !== 'own_origin') return { ok: false, reason: 'given_id_unpinned' };
    } else if (deploymentIdOf(doc.genesis_key) !== doc.deployment_id) return { ok: false, reason: 'genesis_mismatch' };
    let at = doc.genesis_key;
    for (const l of doc.root_chain ?? []) {
      if (l.from !== at || !verifySig(l.from, { from: l.from, to: l.to }, l.signature)) return { ok: false, reason: 'bad_chain' };
      at = l.to;
    }
    if (at !== doc.root_key) return { ok: false, reason: 'bad_chain' };
    if (!verifySig(doc.root_key, strip(doc), doc.signature)) return { ok: false, reason: 'bad_signature' };
  } else {
    // A given id is judged against the pinned pair, exactly; so is any document that would change a given pin or claim one.
    if (idForm === 'given' || pinned.id_form === 'given') {
      if (idForm !== (pinned.id_form ?? 'derived') || doc.deployment_id !== pinned.deployment_id || doc.genesis_key !== pinned.genesis_key) return { ok: false, reason: 'pinned_pair_mismatch' };
    } else if (doc.deployment_id !== pinned.deployment_id) return { ok: false, reason: 'deployment_mismatch' };
    if (doc.root_key !== pinned.root_key) {
      // A new root is accepted only through links, each signed by the key before it, from the root the client holds.
      const links = doc.root_chain ?? [];
      const from = links.findIndex((l) => l.from === pinned.root_key);
      if (from < 0) return { ok: false, reason: 'unknown_root' };
      let at = pinned.root_key;
      for (const l of links.slice(from)) {
        if (l.from !== at || !verifySig(l.from, { from: l.from, to: l.to }, l.signature)) return { ok: false, reason: 'bad_chain' };
        at = l.to;
      }
      if (at !== doc.root_key) return { ok: false, reason: 'bad_chain' };
    }
    if (!verifySig(doc.root_key, strip(doc), doc.signature)) return { ok: false, reason: 'bad_signature' };
    if (doc.version < pinned.version) return { ok: false, reason: 'rollback' };
    if (doc.version === pinned.version && pinned.digests?.[doc.form] !== undefined && pinned.digests[doc.form] !== digestOf(doc)) return { ok: false, reason: 'version_conflict' };
  }
  if (now >= doc.expires_at) return { ok: false, reason: 'expired' };
  return { ok: true };
}

/** The route prefixes a client may ever request. Anything else, an internal route included, is never requested. */
export const ROUTES = ['/api/reader/v1/', '/api/observations/v1/authorized/', '/api/endpoints/v1/', '/.well-known/mecon/endpoints/v1/'];
export function routeAllowed(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return { ok: false, reason: 'path_not_normal' };
  if (/(^|\/)\.\.?(\/|$)|%2e|%2f|%5c|\\/i.test(path)) return { ok: false, reason: 'path_not_normal' };
  return ROUTES.some((r) => path.startsWith(r)) ? { ok: true } : { ok: false, reason: 'route_not_allowed' };
}

export class FakeWorld {
  constructor(spec) {
    this.spec = spec;
    this.now = 0;
    this.instances = {};
    for (const [name, i] of Object.entries(spec.instances)) {
      this.instances[name] = { name, ...i, up: true, sessions: new Map(), jtis: new Set(), disabled: new Set(), lastConverge: 0, events: [], executions: {}, posts: {}, snapshots: 0, presented: [], csrfGen: 0, sid: 0, jti: 0 };
    }
    this.endpoints = {};
    for (const [id, e] of Object.entries(spec.endpoints)) this.endpoints[id] = { id, ...e, mode: 'ok', loss: null, probes: 0, identity: null, catalogue: e.catalogue ?? spec.default_catalogue, credentialed: 0, sidsSeen: [], identityRequests: 0 };
    this.catalogues = Object.fromEntries(Object.entries(spec.catalogues).map(([n, c]) => [n, signCatalogue(c)]));
    // A full-form catalogue has a public sibling without its private entries, which is what a caller with no session or invitation is given.
    for (const [n, c] of Object.entries(spec.catalogues)) {
      if (c.body.form === 'full') this.catalogues[`${n}:public`] = signCatalogue({ ...c, tamper_after: undefined, body: { ...c.body, form: 'public', endpoints: c.body.endpoints.filter((e) => !isPrivateEntry(e)) } });
    }
    this.partitioned = false;
    this.lastIdentity = {};
  }

  get stale_limit() { return PARAMS.stale_authz_s; }

  peersOf(i) { return Object.values(this.instances).filter((x) => x.deployment === i.deployment && x !== i).length; }

  authzAge(i) { return this.peersOf(i) && this.partitioned ? this.now - i.lastConverge : 0; }

  /** The state of the path to an endpoint: { err } or { ep, inst }. `from` is the set of endpoints the client can reach. */
  path(epId, from, probe = false) {
    const ep = this.endpoints[epId];
    if (!from.includes(epId)) return { err: 'timeout' };
    if (ep.mode === 'blackhole') return { err: 'timeout' };
    if (ep.mode === 'refused') return { err: 'refused' };
    if (ep.mode === 'throttle' && probe) return { err: 'throttled', retry_after: PARAMS.probe_interval_s };
    const inst = this.instances[ep.instance];
    if (!inst.up) return { err: 'refused' };
    if (probe && ep.loss) { const c = ep.loss[ep.probes++ % ep.loss.length]; if (c === 'f') return { err: 'timeout' }; }
    return { ep, inst };
  }

  /** The identity answer of an endpoint to a challenge. */
  identity(epId, nonce, from, caller = 'client') {
    this.endpoints[epId].identityRequests += 1;
    const r = this.path(epId, from, true);
    if (r.err) return r;
    // A per-source limit on this public, unauthenticated route: answers up to the limit in a minute, then 429 with Retry-After.
    const log = ((this.rate ??= {})[`${epId}/${caller}`] ??= []);
    while (log.length && log[0] <= this.now - 60) log.shift();
    if (log.length >= PARAMS.identity_rate_per_min) return { err: 'throttled', retry_after: log[0] + 60 - this.now };
    log.push(this.now);
    const { ep, inst } = r;
    if (ep.identity?.replay) return { body: this.lastIdentity[epId] ?? ep.identity.replay };
    let source = { instance: inst, host: hostOf(ep.origin), key: inst.key, deployment: inst.deployment };
    const as = ep.identity;
    if (as?.relay_of) { const o = this.endpoints[as.relay_of]; const oi = this.instances[o.instance]; source = { instance: oi, host: hostOf(o.origin), key: oi.key, deployment: oi.deployment }; }
    if (as?.instance) source = { ...source, instance: { ...source.instance, name: as.instance } };
    if (as?.deployment) source = { ...source, deployment: as.deployment };
    if (as?.key) source = { ...source, key: as.key };
    const body = {
      contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`,
      deployment_id: this.deploymentIdOf(source.deployment), instance_id: source.instance.name, host: source.host, nonce,
      authz_age_s: this.authzAge(inst), id_scope: inst.id_scope, catalogue_version: as?.catalogue_version ?? this.catalogues[ep.catalogue].version,
    };
    const doc = { ...body, signature: sign(source.key, body) };
    this.lastIdentity[epId] = doc;
    return { body: doc };
  }

  deploymentIdOf(d) { const dep = this.spec.deployments[d]; return dep.deployment_id ?? deploymentIdOf(pub(dep.genesis_key)); }

  /** Pinned-key TLS check input for native clients: the key the endpoint presents. */
  presentedPin(epId) { return this.endpoints[epId].spki; }

  /** An authenticated or credentialed request. req = { op, sid, grant, user, attempt, outcome, cursor }. */
  serve(epId, from, req) {
    const r = this.path(epId, from);
    if (r.err) return { status: 0, err: r.err };
    const { ep, inst } = r;
    if (req.sid || req.grant) ep.credentialed += 1;
    if (req.sid) ep.sidsSeen.push(req.sid);
    if (req.op === 'catalogue') {
      const full = this.catalogues[ep.catalogue];
      const s0 = inst.sessions.get(req.sid);
      const entitled = req.invitation || (s0 && s0.expires > this.now && !inst.disabled.has(s0.user));
      return { status: 200, doc: full.form === 'full' && !entitled ? this.catalogues[`${ep.catalogue}:public`] : full };
    }
    if (req.op === 'exchange') return this.exchange(inst, req.grant);
    const s = inst.sessions.get(req.sid);
    if (!s || s.expires <= this.now || inst.disabled.has(s.user)) return { status: 401, code: 'unauthenticated' };
    if (req.op === 'grant') {
      if (this.authzAge(inst) > this.stale_limit) return { status: 403, code: 'authorization_stale' };
      const body = { iss: inst.name, aud: req.audience, user: s.user, jti: `${inst.name}-j${++inst.jti}`, exp: this.now + PARAMS.exchange_ttl_s, session_exp: s.expires, deployment_id: this.deploymentIdOf(inst.deployment) };
      return { status: 200, grant: { ...body, signature: sign(inst.key, body) } };
    }
    if (req.op === 'logout') { inst.sessions.delete(req.sid); return { status: 204 }; }
    if (req.op === 'send') {
      if (s.via === 'exchange' && this.authzAge(inst) > this.stale_limit) return { status: 403, code: 'authorization_stale' };
      const o = req.outcome;
      if (o !== 'lost_request') inst.posts[req.attempt] = (inst.posts[req.attempt] ?? 0) + 1;
      if (o === 'lost_request') return { status: 0, err: 'timeout' };
      if (o === 'throttled') return { status: 429, code: 'throttled', retry_after: PARAMS.throttle_retry_after_s };
      if (o === 'unauth') return { status: 401, code: 'unauthenticated' };
      const refusal = /^reject_(\d{3})$/.exec(o);
      if (refusal) return { status: Number(refusal[1]), code: refusal[1] === '403' ? 'forbidden' : `status_${refusal[1]}` };
      inst.executions[req.attempt] = 1;
      if (o === 'lost_response' || o === 'pending') return { status: 0, err: 'timeout', delivered: true, pending: o === 'pending' };
      return { status: 201 };
    }
    if (req.op === 'stream') {
      const ev = inst.events;
      if (req.cursor === null || req.cursor === undefined) { inst.snapshots += 1; return { status: 200, snapshot: true, events: [], latest: ev.at(-1) ?? null }; }
      if (req.cursor !== '@start' && !inst.presented.includes(req.cursor)) inst.presented.push(req.cursor);
      const at = req.cursor === '@start' ? -1 : ev.indexOf(req.cursor);
      const valid = req.cursor === (ev.at(-1) ?? '@start') || (at >= 0 && ev.length - at <= PARAMS.event_retain) || (at === -1 && req.cursor === '@start' && ev.length <= PARAMS.event_retain);
      if (!valid) return { status: 410, code: 'cursor_expired' };
      return { status: 200, events: ev.slice(at + 1), latest: ev.at(-1) ?? null };
    }
    if (req.op === 'session') return { status: 200, csrf_gen: inst.csrfGen };
    return { status: 400 };
  }

  exchange(inst, g) {
    const issuer = this.instances[g?.iss];
    if (!issuer) return { status: 403, code: 'unknown_issuer' };
    if (issuer.deployment !== inst.deployment || g.deployment_id !== this.deploymentIdOf(inst.deployment)) return { status: 403, code: 'foreign_deployment' };
    if (!verifySig(pub(issuer.key), strip(g), g.signature)) return { status: 403, code: 'bad_signature' };
    if (g.aud !== inst.name) return { status: 403, code: 'wrong_audience' };
    if (this.now >= g.exp) return { status: 403, code: 'grant_expired' };
    if (inst.jtis.has(g.jti)) return { status: 403, code: 'grant_replayed' };
    if (this.authzAge(inst) > this.stale_limit) return { status: 403, code: 'authorization_stale' };
    if (inst.disabled.has(g.user)) return { status: 403, code: 'user_not_authorized' };
    inst.jtis.add(g.jti);
    const sid = `${inst.name}-s${++inst.sid}`;
    const expires = Math.min(g.session_exp, this.now + PARAMS.exchanged_session_max_s);
    inst.sessions.set(sid, { user: g.user, via: 'exchange', expires });
    return { status: 200, sid, expires };
  }

  login(epId, from, user) {
    const r = this.path(epId, from);
    if (r.err) return { status: 0, err: r.err };
    const inst = r.inst;
    if (inst.disabled.has(user)) return { status: 403, code: 'user_not_authorized' };
    const sid = `${inst.name}-s${++inst.sid}`;
    inst.sessions.set(sid, { user, via: 'login', expires: this.now + 604800 });
    return { status: 200, sid, expires: this.now + 604800 };
  }

  tick() {
    this.now += 1;
    if (!this.partitioned) for (const i of Object.values(this.instances)) i.lastConverge = this.now;
  }

  converge() {
    const all = Object.values(this.instances);
    for (const a of all) for (const b of all) if (a.deployment === b.deployment) for (const u of a.disabled) b.disabled.add(u);
    for (const i of all) i.lastConverge = this.now;
  }
}

export class FakeClient {
  constructor(setup, world, spec) {
    this.world = world;
    this.p = PARAMS;
    this.kind = setup.client ?? 'native';
    this.user = setup.user ?? 'u1';
    this.reach = setup.reach ? [...setup.reach] : Object.keys(world.endpoints);
    this.spec = spec;
    this.ownEndpoint = setup.own_endpoint ?? null;
    this.persist = { catalogue: null, pinned: null, sessions: {}, cursors: {}, drafts: {}, attempts: {}, pendingRevoke: [] };
    this.boot();
    if (setup.enrolled) this.enrol({ via: setup.enrolled.via, deployment: setup.enrolled.deployment });
    for (const [ep, sid] of Object.entries(setup.sessions ?? {})) this.persist.sessions[ep] = sid;
  }

  boot() {
    this.eps = {};
    this.active = null;
    this.state = this.persist.catalogue ? 'probing' : 'not_enrolled';
    this.log = this.log ?? [];
    this.navigations = this.navigations ?? [];
    this.handoff = null;
    this.notice = null;
    this.errors = {};
    this.unstable = {};
    this.refused = {};
    this.exchangeErrors = [];
    this.cache = { from: null, state: 'fresh' };
    this.cacheInstance = null;
    this.stream = { instance: null, resync: false, resumed: null };
    this.picked = false;
    this.hadNone = false;
    if (this.persist.catalogue) this.adopt(this.persist.catalogue);
  }

  restart() { this.boot(); }

  get now() { return this.world.now; }

  // ---- catalogue
  enrol({ via, deployment }) {
    this.persist.pinned = null;
    const r = this.world.serve(via, this.reach, { op: 'catalogue', invitation: true });
    if (!r.doc) return { accepted: false, reason: 'unreachable' };
    // Only a web client has an own origin: the one it was loaded from. A native client has none.
    const source = this.kind === 'web' && this.ownEndpoint && this.world.endpoints[via].origin === this.world.endpoints[this.ownEndpoint].origin ? 'own_origin' : 'other';
    const c = checkCatalogue(r.doc, { pinned: null, invitation: { deployment_id: this.world.deploymentIdOf(deployment) }, now: this.now, source });
    if (!c.ok) return { accepted: false, reason: c.reason };
    this.persist.pinned = { deployment_id: r.doc.deployment_id, genesis_key: r.doc.genesis_key, id_form: r.doc.deployment_id_form ?? 'derived', root_key: r.doc.root_key, version: r.doc.version, digests: { [r.doc.form]: digestOf(r.doc) } };
    this.state = 'probing';
    this.persist.catalogue = r.doc;
    this.adopt(r.doc);
    return { accepted: true, version: r.doc.version };
  }

  adopt(doc) {
    this.cat = doc;
    const keep = {};
    const revoked = new Set(doc.revoked_instances ?? []);
    for (const e of doc.endpoints) {
      if (revoked.has(e.instance_id)) continue;
      keep[e.id] = this.eps[e.id] ?? { id: e.id, status: 'unknown', fails: 0, oks: 0, upSince: null, window: [], next: this.now, rtt: 0 };
      Object.assign(keep[e.id], { kind: e.kind, instance: e.instance_id, origin: e.origin, tls: e.tls, instance_key: e.instance_key, rtt: e.rtt_hint_ms ?? 0 });
    }
    // A public-form catalogue never removes a held entry that only the full form carries.
    if (doc.form === 'public') for (const [id, e] of Object.entries(this.eps)) if (!keep[id] && isPrivateEntry({ tls: e.tls, origin: e.origin }) && !revoked.has(e.instance)) keep[id] = e;
    for (const id of Object.keys(this.eps)) {
      if (!keep[id]) {
        delete this.persist.sessions[id];
        if (this.active === id) { this.active = null; this.state = 'probing'; }
      }
    }
    this.eps = keep;
  }

  refreshCatalogue() {
    const src = Object.values(this.eps).find((e) => e.status === 'up');
    if (src) this.fetchCatalogue(src);
  }

  /** Fetches the catalogue from one endpoint, checks it, and adopts it. */
  fetchCatalogue(src) {
    const r = this.world.serve(src.id, this.reach, { op: 'catalogue', sid: this.persist.sessions[src.id]?.sid });
    if (!r.doc) return;
    const c = checkCatalogue(r.doc, { pinned: this.persist.pinned, now: this.now });
    if (!c.ok) { this.errors.catalogue = c.reason; return; }
    delete this.errors.catalogue;
    const pin = this.persist.pinned;
    pin.root_key = r.doc.root_key;
    pin.digests = r.doc.version === pin.version ? { ...pin.digests, [r.doc.form]: digestOf(r.doc) } : { [r.doc.form]: digestOf(r.doc) };
    pin.version = r.doc.version;
    this.persist.catalogue = r.doc;
    this.adopt(r.doc);
  }

  catalogueState() {
    if (!this.cat) return 'none';
    if (this.now < this.cat.expires_at) return 'valid';
    return this.now < this.cat.expires_at + this.p.catalogue_grace_s ? 'stale' : 'dead';
  }

  // ---- probing
  /** A web client never probes or uses a Local Backend, nor any endpoint that needs a pinned key. */
  unsupported(e) { return this.kind === 'web' && (!WEB_KINDS.includes(e.kind) || e.tls?.mode === 'pinned_spki'); }

  probe(e) {
    const w = this.world;
    const nonce = `n${w.now}-${e.id}`;
    const r = w.identity(e.id, nonce, this.reach);
    // A 429 is no answer: it counts no failure for an endpoint that is up (it stays up), and neither proves nor fails one that is not.
    if (r.err === 'throttled') {
      e.next = this.now + r.retry_after;
      // Bounded: an endpoint that has given only 429 since its last proven answer for longer than the down window (three probe intervals) is down.
      if (e.status === 'up' && this.now - e.lastProven > this.p.throttle_down_after_s) { e.status = 'down'; e.upSince = null; e.oks = 0; }
      return;
    }
    if (r.err) return this.probeFailed(e);
    if (e.tls?.mode === 'pinned_spki' && !e.tls.pins.includes(w.presentedPin(e.id))) return this.refuse(e, 'pin_mismatch');
    const v = this.verifyIdentity(e, r.body, nonce);
    if (!v.ok) return this.refuse(e, v.reason);
    delete this.refused[e.id];
    // An endpoint that advertises a newer catalogue than the one held is asked for it before any credential goes anywhere.
    if (r.body.catalogue_version > this.cat.version) {
      this.fetchCatalogue(e);
      if (this.cat.version < r.body.catalogue_version) return this.refuse(e, 'catalogue_unproven');
    }
    e.window.push(1); if (e.window.length > this.p.window) e.window.shift();
    e.fails = 0; e.oks += 1; e.lastProven = this.now;
    e.authz_age_s = r.body.authz_age_s; e.id_scope = r.body.id_scope;
    if (e.status !== 'up') { e.status = 'up'; e.upSince = this.now; e.oks = 1; }
    this.probedUp.push(e);
  }

  /** A session held for an endpoint that is not the active one is checked as the endpoint is probed, so a lost or revoked one is found before it is needed. */
  validateSession(e) {
    const r = this.world.serve(e.id, this.reach, { op: 'session', sid: this.persist.sessions[e.id].sid });
    if (r.status === 401) delete this.persist.sessions[e.id];
  }

  verifyIdentity(e, b, nonce) {
    if (b.deployment_id !== this.persist.pinned.deployment_id) return { ok: false, reason: 'deployment_mismatch' };
    if (b.instance_id !== e.instance) return { ok: false, reason: 'instance_mismatch' };
    if (b.host !== hostOf(e.origin)) return { ok: false, reason: 'host_mismatch' };
    if (b.nonce !== nonce) return { ok: false, reason: 'nonce_mismatch' };
    if (!verifySig(e.instance_key, strip(b), b.signature)) return { ok: false, reason: 'bad_signature' };
    return { ok: true };
  }

  refuse(e, reason) {
    this.refused[e.id] = reason;
    e.status = 'refused'; e.fails = 0; e.oks = 0; e.upSince = null;
    if (this.active === e.id) this.lose(e);
  }

  probeFailed(e) {
    e.window.push(0); if (e.window.length > this.p.window) e.window.shift();
    e.fails += 1; e.oks = 0;
    if (e.status === 'refused') return;
    if (e.fails >= this.p.down_after && e.status !== 'down') { e.status = 'down'; e.upSince = null; if (this.active === e.id) this.lose(e); }
    if (e.status === 'unknown' && e.fails >= this.p.down_after) e.status = 'down';
  }

  availability(e) { return e.window.length < this.p.window_min ? 1 : e.window.reduce((a, b) => a + b, 0) / e.window.length; }
  degraded(e) { return e.status === 'up' && this.availability(e) < this.p.degraded_below; }

  // ---- choice
  hasSession(e) { const s = this.persist.sessions[e.id]; return !!s && s.expires > this.now; }
  rank(es) {
    const sessioned = es.filter((e) => this.hasSession(e));
    const pool = sessioned.length ? sessioned : es;
    return [...pool].sort((a, b) => (this.degraded(a) - this.degraded(b)) || (KIND_RANK[a.kind] - KIND_RANK[b.kind]) || (a.rtt - b.rtt) || (a.id === this.active ? -1 : b.id === this.active ? 1 : 0) || a.id.localeCompare(b.id));
  }
  eligible() { return Object.values(this.eps).filter((e) => e.status === 'up'); }

  holdFor(e) { return Math.min(this.p.hold_down_max_s, this.p.hold_down_s * 2 ** (this.unstable[e.id] ?? 0)); }

  attemptsPosting() { return Object.values(this.persist.attempts).some((a) => a.state === 'posting'); }

  lose(e) {
    if (this.now - this.activeSince < this.p.early_failure_s) this.unstable[e.id] = (this.unstable[e.id] ?? 0) + 1;
    for (const at of Object.values(this.persist.attempts)) if (at.state === 'posting') at.state = 'ambiguous';
    this.active = null;
    this.state = 'probing';
  }

  switchTo(e, kind) {
    const prev = this.lastActive;
    this.active = e.id; this.activeSince = this.now; this.lastActive = e.id;
    this.log.push(`${kind}:${e.id}`);
    this.connectStream(e);
    if (this.kind === 'web' && prev && prev !== e.id) {
      this.navigations.push(`${prev}>${e.id}`);
      this.notice = `endpoint_changed:${e.id}`;
      this.handoff = { from: prev, to: e.id, drafts: Object.entries(this.persist.drafts).map(([id, d]) => ({ id, text: d.text })), attempts: Object.fromEntries(Object.entries(this.persist.attempts).map(([k, a]) => [k, { state: a.state, instance: a.instance }])) };
    }
    if (this.cacheInstance && this.cacheInstance !== e.instance) this.cache = { from: this.cacheInstance, state: e.id_scope === 'deployment' ? 'merge_by_id' : 'unproven' };
    this.cacheInstance = e.instance;
    this.state = this.hasSession(e) ? 'connected' : 'needs_signin';
  }

  decide() {
    const el = this.eligible();
    if (!el.length) { if (!this.active) { this.state = this.state === 'not_enrolled' ? this.state : 'no_endpoint'; if (this.picked) this.hadNone = true; } return; }
    const ranked = this.rank(el);
    if (!this.active) {
      const kind = !this.picked ? 'initial' : this.hadNone ? 'recover' : 'failover';
      this.picked = true; this.hadNone = false;
      this.switchTo(ranked[0], kind);
      return;
    }
    const cur = this.eps[this.active];
    const here = ranked.indexOf(cur);
    if (here < 0) { this.lose(cur); this.switchTo(ranked[0], 'failover'); return; }
    for (const t of ranked.slice(0, here)) {
      if (this.now - this.activeSince < this.holdFor(t)) continue;
      if (t.upSince === null || this.now - t.upSince < this.holdFor(t) || t.oks < this.p.up_after) continue;
      if (this.attemptsPosting()) continue;
      this.switchTo(t, 'failback');
      return;
    }
  }

  // ---- sessions
  signIn(epId, user = this.user) {
    const r = this.world.login(epId, this.reach, user);
    if (r.status !== 200) return { accepted: false, reason: r.code ?? r.err };
    this.persist.sessions[epId] = { sid: r.sid, expires: r.expires, via: 'login' };
    if (this.active === epId) this.state = 'connected';
    return { accepted: true };
  }

  tryExchange(e) {
    if ((e.exchangeNext ?? 0) > this.now) return false;
    const ok = this.exchangeOnce(e);
    if (!ok) e.exchangeNext = this.now + this.p.exchange_retry_s;
    return ok;
  }

  exchangeOnce(e) {
    const srcEp = Object.values(this.eps).find((s) => s.id !== e.id && s.status === 'up' && this.hasSession(s) && this.persist.sessions[s.id].via === 'login') ?? Object.values(this.eps).find((s) => s.id !== e.id && s.status === 'up' && this.hasSession(s));
    if (!srcEp) return false;
    const g = this.world.serve(srcEp.id, this.reach, { op: 'grant', sid: this.persist.sessions[srcEp.id].sid, audience: e.instance });
    if (g.status !== 200) { this.exchangeErrors.push(`${srcEp.id}>${e.id}:${g.code ?? g.err}`); return false; }
    return this.present(e.id, g.grant) === true;
  }

  present(epId, grant) {
    const r = this.world.serve(epId, this.reach, { op: 'exchange', grant });
    if (r.status !== 200) { this.exchangeErrors.push(`${epId}:${r.code ?? r.err}`); return r.code ?? r.err; }
    this.persist.sessions[epId] = { sid: r.sid, expires: r.expires, via: 'exchange' };
    if (this.active === epId) this.state = 'connected';
    return true;
  }

  standingSet() {
    if (this.kind !== 'native' || !this.active || this.state !== 'connected') return;
    for (const e of Object.values(this.eps)) {
      if (e.id === this.active || e.status !== 'up') continue;
      const s = this.persist.sessions[e.id];
      if (s && s.expires - this.now > this.p.session_refresh_before_s) continue;
      this.tryExchange(e);
    }
  }

  // ---- stream and events
  connectStream(e) {
    const s = this.persist.sessions[e.id];
    if (!s) return;
    const cursor = this.persist.cursors[e.instance] ?? null;
    let r = this.world.serve(e.id, this.reach, { op: 'stream', sid: s.sid, cursor });
    this.stream = { instance: e.instance, resumed: cursor && r.status === 200 ? cursor : null, resync: false };
    if (r.status === 410) { this.stream.resync = true; r = this.world.serve(e.id, this.reach, { op: 'stream', sid: s.sid, cursor: null }); }
    if (r.status === 200 && r.snapshot) this.persist.cursors[e.instance] = r.latest ?? '@start';
    if (r.status === 200) for (const ev of r.events) this.persist.cursors[e.instance] = ev;
  }

  pollStream(e) {
    const s = this.persist.sessions[e.id];
    if (!s) return;
    const cur = this.persist.cursors[e.instance];
    if (cur === undefined) return;
    const r = this.world.serve(e.id, this.reach, { op: 'stream', sid: s.sid, cursor: cur });
    if (r.status === 401) { delete this.persist.sessions[e.id]; this.state = 'needs_signin'; return; }
    if (r.status === 200) for (const ev of r.events) this.persist.cursors[e.instance] = ev;
  }

  // ---- ticks
  tick() {
    this.world.tick();
    this.maintain();
    if (!this.cat || this.catalogueState() === 'dead') return;
    const anyUp = Object.values(this.eps).some((e) => e.status === 'up');
    const interval = anyUp ? this.p.probe_interval_s : Math.min(this.p.probe_backoff_max_s, this.p.probe_interval_s * 2 ** (this.allDownRounds ?? 0));
    let ran = false;
    this.probedUp = [];
    for (const e of Object.values(this.eps)) {
      if (this.eps[e.id] !== e) continue;
      if (this.unsupported(e)) { e.status = 'unsupported'; continue; }
      if (this.now < e.next) continue;
      e.next = this.now + interval;
      e.probeCount = (e.probeCount ?? 0) + 1;
      ran = true;
      this.probe(e);
    }
    if (ran) this.allDownRounds = Object.values(this.eps).some((e) => e.status === 'up') ? 0 : (this.allDownRounds ?? 0) + 1;
    // A session held for an endpoint that is not the active one is checked after every probe of the round, so a catalogue learnt in the round has been applied first.
    for (const e of this.probedUp) if (e.id !== this.active && this.hasSession(e)) this.validateSession(e);
    if (this.active) this.watchActive();
    if (this.active && this.now - this.activeSince >= this.p.stable_reset_s) this.unstable[this.active] = 0;
    this.decide();
    this.standingSet();
    if (this.active && this.state === 'connected') this.pollStream(this.eps[this.active]);
    this.attemptTimers();
    this.retryRevokes();
  }

  maintain() {
    if (this.cat && this.catalogueState() === 'dead') { this.active = null; this.state = 'catalogue_dead'; }
  }

  forceRefresh() { this.refreshCatalogue(); return { version: this.cat?.version ?? null, error: this.errors.catalogue ?? null }; }

  watchActive() {
    const e = this.eps[this.active];
    // A refused or closed connection is seen at once; a path that merely stops answering is seen by the probes.
    if (this.world.path(e.id, this.reach).err === 'refused') this.failHard(e);
  }

  failHard(e) {
    e.status = 'down'; e.upSince = null; e.fails = this.p.down_after; e.oks = 0;
    this.lose(e);
  }

  advance(s) { for (let k = 0; k < s; k++) this.tick(); }

  advanceUntil(active, max) {
    let k = 0;
    while (this.active !== active && k < max) { this.tick(); k++; }
    return { ...this.view(), elapsed_s: k };
  }

  jump(s) {
    this.world.now += s;
    for (const i of Object.values(this.world.instances)) if (!this.world.partitioned) i.lastConverge = this.world.now;
    for (const e of Object.values(this.eps)) { e.next = this.now; e.window = []; }
    this.maintain();
    if (this.active && !this.hasSession(this.eps[this.active])) this.state = 'needs_signin';
  }

  roam(reach) {
    this.reach = [...reach];
    for (const e of Object.values(this.eps)) e.next = this.now;
  }

  request(epId, path) {
    const r = routeAllowed(path);
    if (!r.ok) return { sent: false, reason: r.reason };
    return { sent: true };
  }

  // ---- commands
  draft(id, text) { this.persist.drafts[id] = { text }; return { stored: true }; }

  send(attemptId, draftId, outcomes) {
    if (!this.persist.drafts[draftId]) return { posted: false, reason: 'no_draft' };
    if (this.state !== 'connected') return { posted: false, reason: this.state };
    const e = this.eps[this.active];
    const at = { draft: draftId, state: 'posting', instance: e.instance, endpoint: e.id, outcomes: [...(outcomes ?? ['ok'])], reposts: [...this.p.repost_delays_s], at: this.now };
    this.persist.attempts[attemptId] = at;
    return this.post(attemptId);
  }

  post(id) {
    const at = this.persist.attempts[id];
    const e = this.eps[at.endpoint];
    const outcome = at.outcomes.shift() ?? 'lost_request';
    const r = this.world.serve(e.id, this.reach, { op: 'send', sid: this.persist.sessions[e.id]?.sid, attempt: id, outcome });
    if (r.status === 201) { at.state = 'accepted'; return { posted: true, state: 'accepted' }; }
    if (r.status === 429) { at.state = 'waiting'; at.wait = 'throttled'; at.retryAt = this.now + r.retry_after; return { posted: true, state: 'waiting', wait: 'throttled', retry_after: r.retry_after }; }
    if (r.status === 401) {
      delete this.persist.sessions[e.id];
      if (this.active === e.id) this.state = 'needs_signin';
      at.state = 'waiting'; at.wait = 'unauthenticated';
      return { posted: true, state: 'waiting', wait: 'unauthenticated' };
    }
    if (DEFINITE_REFUSALS.includes(r.status)) { at.state = 'rejected'; at.code = r.code; return { posted: true, state: 'rejected', code: r.code }; }
    if (r.pending) { at.state = 'posting'; at.deadline = this.now + this.p.send_timeout_s; return { posted: true, state: 'posting' }; }
    at.state = 'ambiguous'; at.nextRepost = at.reposts.length ? this.now + at.reposts.shift() : null;
    return { posted: true, state: 'ambiguous' };
  }

  resolve(id, outcome) {
    const at = this.persist.attempts[id];
    if (at.state !== 'posting') return { state: at.state };
    at.state = outcome === 'ok' ? 'accepted' : 'ambiguous';
    return { state: at.state };
  }

  attemptTimers() {
    for (const [id, at] of Object.entries(this.persist.attempts)) {
      if (at.state === 'posting' && at.deadline && this.now >= at.deadline) { at.state = 'ambiguous'; at.nextRepost = at.reposts.length ? this.now + at.reposts.shift() : null; }
      if (at.state === 'waiting') {
        // A throttled attempt waits out Retry-After and an unauthenticated one waits for a session; both go to the same instance only.
        const e = this.eps[this.active ?? ''];
        const ready = at.wait === 'unauthenticated' || this.now >= at.retryAt;
        if (e && ready && e.instance === at.instance && this.state === 'connected') { at.endpoint = e.id; this.post(id); }
      }
      if (at.state === 'ambiguous' && at.nextRepost && this.now >= at.nextRepost) {
        const e = this.eps[this.active ?? ''];
        if (e && e.instance === at.instance && this.state === 'connected') { at.endpoint = e.id; this.post(id); }
        else at.nextRepost = null;
      }
    }
  }

  recheck(id) {
    const at = this.persist.attempts[id];
    if (!at || at.state !== 'ambiguous') return { rechecked: false, reason: 'not_ambiguous' };
    const e = Object.values(this.eps).find((x) => x.instance === at.instance && x.status === 'up' && this.hasSession(x));
    if (!e) return { rechecked: false, reason: 'instance_unreachable' };
    at.endpoint = e.id;
    at.outcomes = ['ok'];
    return { rechecked: true, ...this.post(id) };
  }

  newAttempt(id, draftId, replaces) {
    const old = this.persist.attempts[replaces];
    if (!old) return { posted: false, reason: 'no_such_attempt' };
    const r = this.send(id, draftId, ['ok']);
    if (r.posted) this.persist.attempts[id].replaces = replaces;
    return r;
  }

  // ---- sessions: revocation
  logout() {
    const done = [];
    for (const [epId, s] of Object.entries(this.persist.sessions)) {
      const r = this.world.serve(epId, this.reach, { op: 'logout', sid: s.sid });
      if (r.status === 204) done.push(epId); else this.persist.pendingRevoke.push(epId);
      this.pendingSid = this.pendingSid ?? {};
      if (r.status !== 204) this.pendingSid[epId] = s.sid;
    }
    this.persist.sessions = {};
    this.state = 'needs_signin';
    return { revoked: done.sort(), pending: [...this.persist.pendingRevoke].sort() };
  }

  retryRevokes() {
    for (const epId of [...this.persist.pendingRevoke]) {
      const e = this.eps[epId];
      if (!e || e.status !== 'up') continue;
      const r = this.world.serve(epId, this.reach, { op: 'logout', sid: this.pendingSid[epId] });
      if (r.status === 204 || r.status === 401) this.persist.pendingRevoke = this.persist.pendingRevoke.filter((x) => x !== epId);
    }
  }

  // ---- view
  view() {
    const w = this.world;
    const insts = Object.fromEntries(Object.entries(w.instances).map(([n, i]) => [n, { posts: { ...i.posts }, executions: { ...i.executions }, snapshots: i.snapshots, presented: [...i.presented] }]));
    return {
      active: this.active,
      state: this.state,
      status: Object.fromEntries(Object.values(this.eps).map((e) => [e.id, e.status])),
      probes: Object.fromEntries(Object.values(this.eps).map((e) => [e.id, e.probeCount ?? 0])),
      refused: { ...this.refused },
      degraded: Object.values(this.eps).filter((e) => this.degraded(e)).map((e) => e.id).sort(),
      switches: [...this.log],
      hold_down_s: Object.fromEntries(Object.values(this.eps).map((e) => [e.id, this.holdFor(e)])),
      sessions: Object.fromEntries(Object.values(this.eps).map((e) => [e.id, this.hasSession(e) ? this.persist.sessions[e.id].via : null])),
      catalogue: { version: this.cat?.version ?? null, expires_at: this.cat?.expires_at ?? null, root: this.persist.pinned?.root_key ?? null, state: this.catalogueState(), endpoints: Object.keys(this.eps).sort(), error: this.errors.catalogue ?? null },
      cursors: { ...this.persist.cursors },
      stream: { ...this.stream },
      cache: { ...this.cache },
      drafts: Object.keys(this.persist.drafts).sort(),
      attempts: Object.fromEntries(Object.entries(this.persist.attempts).map(([k, a]) => [k, { state: a.state, instance: a.instance, ...(a.replaces ? { replaces: a.replaces } : {}), ...(a.code ? { code: a.code } : {}), ...(a.wait ? { wait: a.wait } : {}) }])),
      instances: insts,
      sids_seen: Object.fromEntries(Object.values(w.endpoints).map((e) => [e.id, [...new Set(e.sidsSeen)]])),
      credentialed: Object.fromEntries(Object.values(w.endpoints).map((e) => [e.id, e.credentialed])),
      navigations: [...this.navigations],
      notice: this.notice ?? null,
      requests: Object.fromEntries(Object.values(w.endpoints).map((e) => [e.id, e.identityRequests])),
      handoff: this.handoff,
      exchange_errors: [...this.exchangeErrors],
      pending_revoke: [...this.persist.pendingRevoke].sort(),
      shell: this.kind === 'web' ? this.eps[this.active ?? '']?.origin ?? null : null,
    };
  }
}
