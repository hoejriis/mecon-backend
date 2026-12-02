// Reference model for the Proxy contract (proxy/v1): a fake Proxy and a fake Backend tunnel, in memory and
// deterministic, so proxy/v1/cases can be replayed against it. It is a harness, not a Proxy: it fixes what a
// registration, a forwarded request and a refusal must do, and says nothing about how a tunnel is framed. A future
// implementation replays the same cases through its own adapter.

export const CONTRACT_VERSION = '1.0.0-draft.1';
export const SUPPORTED_VERSIONS = ['1.0.0-draft.1'];

const HOP_BY_HOP = ['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-authorization'];
const TLS_ORDER = ['1.0', '1.1', '1.2', '1.3'];
const LOG_FIELDS = ['event', 'deployment_id', 'instance_id', 'route_id', 'status', 'request_bytes', 'response_bytes', 'duration_ms', 'reason'];
export const ALLOWED_LOG_FIELDS = LOG_FIELDS;

/** Match a path against a template: `{x}` is one segment of the parameter alphabet. */
export function matchTemplate(template, path, paramPattern) {
  const t = template.split('/');
  const p = path.split('/');
  if (t.length !== p.length) return false;
  const re = new RegExp(paramPattern);
  return t.every((seg, i) => (seg.startsWith('{') && seg.endsWith('}') ? re.test(p[i]) : seg === p[i]));
}

/** A target the Proxy refuses to interpret: returns a code, or null. */
export function targetProblem(target) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) return 'bad_request';
  const [path] = target.split('?');
  if (target.includes('#')) return 'bad_path';
  if (/[\\\u0000-\u001f\u007f]/.test(target)) return 'bad_path';
  if (/%(2f|5c|2e|00)/i.test(path) || /%00/i.test(target)) return 'bad_path';
  const segs = path.split('/').slice(1);
  if (segs.some((s) => s === '.' || s === '..')) return 'bad_path';
  if (path.includes('//') || segs.slice(0, -1).some((s) => s === '')) return 'bad_path';
  return null;
}

export class FakeProxy {
  constructor(world, contract, routes) {
    this.world = world;
    this.config = world.config;
    this.contract = contract;
    this.routes = routes;
    this.now = 0;
    this.tunnels = []; // { key, deployment, instance, credential, names, lastSeen, mode, streams, up }
    this.revoked = new Set();
    this.failures = [];
    this.inflight = {}; // deployment -> count
    this.streams = {};
    this.storageWrites = 0;
    this.log = [];
    this.upstreamLog = {}; // instance key -> received requests
  }

  cred(handle) { return this.world.credentials.find((c) => c.handle === handle); }

  liveTunnel(t) { return t.up; }

  record(event, f = {}) { this.log.push({ event, ...f }); }

  register({ credential, deployment_id: deployment, instance_id: instance, names = [], versions = [SUPPORTED_VERSIONS[0]], tls_version: tls = '1.3', source = 'src-1' }) {
    const refuse = (code) => {
      const status = this.contract.refusals[code]?.status ?? null;
      if (code !== 'rate_limited') this.failures.push({ source, at: this.now });
      this.record('register_refused', { reason: code, status });
      return { accepted: false, code, status };
    };
    if (tls === 'none' || TLS_ORDER.indexOf(tls) < TLS_ORDER.indexOf('1.2')) return refuse('tls_required');
    const recent = this.failures.filter((f) => f.source === source && this.now - f.at < 60).length;
    if (recent >= this.config.registration_failures_per_minute) return refuse('rate_limited');
    if (!credential) return refuse('unauthenticated');
    const c = this.cred(credential);
    if (!c || c.kind !== 'tunnel' || this.revoked.has(credential) || this.now >= c.ttl_s) return refuse('credential_invalid');
    if (c.deployment !== deployment) return refuse('deployment_mismatch');
    if (c.instance && c.instance !== instance) return refuse('instance_mismatch');
    if (names.some((n) => !c.names.includes(n))) return refuse('name_not_granted');
    if (names.some((n) => this.tunnels.some((t) => this.liveTunnel(t) && t.deployment !== deployment && t.names.includes(n)))) return refuse('name_in_use');
    if (this.tunnels.some((t) => this.liveTunnel(t) && t.deployment === deployment && t.instance === instance)) return refuse('instance_in_use');
    const version = versions.find((v) => SUPPORTED_VERSIONS.includes(v));
    if (!version) return refuse('unsupported_version');
    const key = `${deployment}/${instance}`;
    this.tunnels = this.tunnels.filter((t) => t.key !== key);
    this.tunnels.push({ key, deployment, instance, credential, names, lastSeen: this.now, up: true, mode: { kind: 'ok' }, streams: new Set() });
    this.record('registered', { deployment_id: deployment, instance_id: instance });
    return { accepted: true, version, limits: { ...this.config } };
  }

  tunnel(key) { return this.tunnels.find((t) => t.key === key); }

  heartbeat(key) { const t = this.tunnel(key); if (t) t.lastSeen = this.now; }

  setUpstream(key, mode) { this.tunnel(key).mode = mode; }

  closeTunnel(t, reason) {
    t.up = false;
    for (const id of [...t.streams]) this.closeStream(id, reason);
    this.record('tunnel_closed', { deployment_id: t.deployment, instance_id: t.instance, reason });
  }

  drop(key) { const t = this.tunnel(key); if (t) this.closeTunnel(t, 'tunnel_lost'); }

  revoke(handle) {
    this.revoked.add(handle);
    this.revokedAt = this.revokedAt ?? {};
    this.revokedAt[handle] = this.now;
  }

  advance(s) {
    this.now += s;
    for (const t of this.tunnels) {
      if (!t.up) continue;
      const c = this.cred(t.credential);
      if (this.now - t.lastSeen > this.config.tunnel_liveness_s) this.closeTunnel(t, 'liveness');
      else if (this.now >= c.ttl_s) this.closeTunnel(t, 'credential_expired');
      else if (this.revoked.has(t.credential) && this.now - this.revokedAt[t.credential] >= 0) this.closeTunnel(t, 'credential_revoked');
    }
    for (const st of Object.values(this.streams)) {
      if (st.open && st.pausedAt !== null && this.now - st.pausedAt >= this.config.slow_consumer_s) this.closeStream(st.id, 'slow_consumer');
    }
  }

  /** Closing a revoked credential's tunnel happens at once in the model; the bound is `revocation_close_s`. */
  settle() { this.advance(0); }

  respond(status, code, extra = {}) {
    return { status, code, answered_by: 'proxy', forwarded_to: null, ...extra };
  }

  request({ public_name: name, sni = name, scheme = 'https', tls_version: tls = '1.3', method, target, headers = {}, body_bytes = 0, content_length, chunked = false, client = '203.0.113.9' }) {
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (scheme !== 'https' || TLS_ORDER.indexOf(tls) < TLS_ORDER.indexOf('1.2')) {
      this.record('request_refused', { status: null, reason: 'tls_required' });
      return { status: null, code: 'tls_required', answered_by: 'none', forwarded_to: null };
    }
    const refuse = (code, extra = {}) => {
      const r = this.respond(this.contract.refusals[code].status, code, extra);
      this.record('request_refused', { route_id: extra.route_id ?? null, status: r.status, reason: code });
      return r;
    };
    const problem = targetProblem(target);
    if (problem) return refuse(problem);
    const headerBytes = Object.entries(headers).reduce((n, [k, v]) => n + k.length + String(v).length + 4, 0);
    if (headerBytes > this.config.max_header_bytes) return refuse('header_too_large');
    if (sni !== name) return refuse('misdirected');
    const dep = Object.entries(this.world.deployments).find(([, d]) => d.names.includes(name))?.[0];
    if (!dep) return refuse('not_found');
    const [path, query] = target.split('?');
    const hits = this.routes.allowlist.filter((r) => matchTemplate(r.path_template, path, this.routes.path_params));
    if (!hits.length) return refuse('not_found');
    const route = hits.find((r) => r.method === method);
    if (!route) return refuse('method_not_allowed', { allow: hits.map((r) => r.method), route_id: hits[0].id });
    const live = this.tunnels.filter((t) => this.liveTunnel(t) && t.deployment === dep);
    if (!live.length) return refuse('upstream_unavailable', { retry_after: true, route_id: route.id });
    const limit = route.body === 'upload' ? this.config.max_upload_body_bytes : this.config.max_rest_body_bytes;
    const declared = content_length ?? (chunked ? undefined : body_bytes);
    if (declared !== undefined && declared > limit) return refuse('payload_too_large', { route_id: route.id });
    if (declared === undefined && body_bytes > limit) {
      const t = live[0];
      (this.upstreamLog[t.key] ??= []).push({ cancelled: true, method, path });
      return refuse('payload_too_large', { route_id: route.id, upstream_cancelled: true });
    }
    if (route.kind === 'sse') {
      const open = Object.values(this.streams).filter((s) => s.open && s.deployment === dep).length;
      if (open >= this.config.max_streams) return refuse('overloaded', { retry_after: true, route_id: route.id });
    } else if ((this.inflight[dep] ?? 0) >= this.config.max_concurrent_requests) {
      return refuse('overloaded', { retry_after: true, route_id: route.id });
    }
    const t = live[0];
    const seen = {};
    for (const [k, v] of Object.entries(h)) {
      if (HOP_BY_HOP.includes(k) || k === 'forwarded' || k.startsWith('x-forwarded-') || k === 'x-original-url' || k === 'x-rewrite-url' || k.startsWith('x-mecon-')) continue;
      seen[k] = v;
    }
    seen['x-forwarded-proto'] = 'https';
    seen['x-forwarded-for'] = client;
    seen['x-forwarded-host'] = name;
    const received = { method, path, query: query ?? null, headers: seen, body_bytes };
    (this.upstreamLog[t.key] ??= []).push(received);
    const base = { forwarded_to: t.key, route_id: route.id, upstream_saw: { method, path, headers: seen } };
    if (route.kind === 'sse') {
      const id = `s${Object.keys(this.streams).length + 1}`;
      this.streams[id] = { id, deployment: dep, tunnel: t.key, open: true, buffered: 0, pausedAt: null, delivered: 0, emitted: 0, closed_reason: null };
      t.streams.add(id);
      this.record('stream_opened', { deployment_id: dep, instance_id: t.instance, route_id: route.id, status: 200 });
      return { status: 200, code: null, answered_by: 'upstream', stream: id, ...base };
    }
    const mode = t.mode;
    if (mode.kind === 'timeout') {
      this.record('request_timeout', { deployment_id: dep, instance_id: t.instance, route_id: route.id, status: 504 });
      return { ...base, status: 504, code: 'upstream_timeout', answered_by: 'proxy' };
    }
    if (mode.kind === 'lost_after_send') {
      this.closeTunnel(t, 'tunnel_lost');
      return { ...base, status: 502, code: 'outcome_unknown', answered_by: 'proxy' };
    }
    this.record('request_forwarded', { deployment_id: dep, instance_id: t.instance, route_id: route.id, status: mode.status ?? 200, request_bytes: body_bytes });
    return { ...base, status: mode.status ?? 200, code: null, answered_by: 'upstream', response_headers: mode.headers ?? {} };
  }

  hold(deployment, n) { this.inflight[deployment] = n; }

  emit(id, bytes) {
    const st = this.streams[id];
    if (!st?.open) return { accepted: false, reason: 'closed' };
    if (st.buffered + bytes > this.config.stream_buffer_bytes) {
      st.pausedAt ??= this.now;
      return { accepted: false, upstream_paused: true, dropped_bytes: 0 };
    }
    st.buffered += bytes;
    st.emitted += bytes;
    return { accepted: true, upstream_paused: false, dropped_bytes: 0 };
  }

  read(id, bytes) {
    const st = this.streams[id];
    if (!st?.open) return { delivered: 0, reason: 'closed' };
    const n = Math.min(bytes, st.buffered);
    st.buffered -= n;
    st.delivered += n;
    if (st.pausedAt !== null && st.buffered + 1 <= this.config.stream_buffer_bytes) st.pausedAt = null;
    return { delivered: n, upstream_paused: st.pausedAt !== null };
  }

  closeStream(id, reason) {
    const st = this.streams[id];
    if (!st?.open) return;
    st.open = false;
    st.closed_reason = reason;
    this.tunnel(st.tunnel)?.streams.delete(id);
    this.record('stream_closed', { deployment_id: st.deployment, reason });
  }
}

/** The Backend's reconnect delay for the nth failed attempt, before jitter; jitter keeps half to all of it. */
export function reconnectDelay(attempt, base, cap) { return Math.min(cap, base * 2 ** attempt); }
export function jittered(delay, factor) { return delay * (0.5 + 0.5 * factor); }
