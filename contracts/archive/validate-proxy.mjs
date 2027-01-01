// Validates the Proxy contract (contracts/proxy/v1): the contract and the route allowlist against their schemas,
// the allowlist against the OpenAPI documents it is drawn from (it names exactly their public operations and never
// one of the internal ones), the case files, and a replay of every case against the fake Proxy of
// proxy-reference.mjs with invariants checked after every step (no success the Backend did not give, nothing
// forwarded that was refused, nothing durable written, a closed log with no marker in it). A case that could pass
// without proving anything is refused, and every rule, refusal, allowlisted route and internal route must be
// exercised by a case. Called from validate.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';
import { FakeProxy, CONTRACT_VERSION, ALLOWED_LOG_FIELDS, matchTemplate, reconnectDelay, jittered } from './proxy-reference.mjs';
import { subset } from '../validate-broker.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sample = (t) => t.replace(/\{[^}]+\}/g, 'x1');
const ACTION_ONLY = new Set(['advance', 'heartbeat', 'drop', 'revoke', 'upstream', 'hold']);
const PUBLIC_DOCS = [['reader-api', 'reader-api/v1'], ['observations', 'observations/v1'], ['public-map', 'public-map/v1'], ['coverage-ingestion', 'coverage-ingestion/v1']];
const INTERNAL_DOCS = [['session-lookup', 'session-lookup/v1'], ['reader-core', 'reader-core/v1'], ['coverage-ingestion', 'coverage-ingestion/v1']];
// A document that has both: its operations tagged `federation` are internal to a Deployment's peers, the rest public.
const INTERNAL_TAG = 'federation';
const FORBIDDEN_FORWARDED = (k) => ['forwarded', 'x-original-url', 'x-rewrite-url'].includes(k) || k.startsWith('x-mecon-');

const operations = (docPath) => {
  const doc = parse(readFileSync(docPath, 'utf8'));
  const base = doc.servers?.[0]?.url ?? '';
  const out = [];
  for (const [p, item] of Object.entries(doc.paths)) {
    for (const [m, op] of Object.entries(item)) {
      if (!op?.responses) continue;
      out.push({ tags: op.tags ?? [], method: m.toUpperCase(), path: p, base, sse: JSON.stringify(op.responses).includes('text/event-stream') });
    }
  }
  return out;
};

/** Replays one case; returns mismatch messages. */
export function replayCase(c, world, contract, routes, ProxyClass = FakeProxy) {
  const errors = [];
  const proxy = new ProxyClass(world, contract, routes);
  const markers = world.markers;
  c.steps.forEach((s, i) => {
    const at = `${c.id} step ${i + 1} (${s.do})`;
    let r = {};
    switch (s.do) {
      case 'register': r = proxy.register({ credential: s.credential, deployment_id: s.deployment_id, instance_id: s.instance_id, names: s.names, versions: s.versions, tls_version: s.tls_version, source: s.source }); break;
      case 'request': {
        const headers = { ...(s.headers ?? {}) };
        if (s.pad_header_bytes) headers['x-pad'] = 'p'.repeat(s.pad_header_bytes);
        r = proxy.request({ public_name: s.public_name, sni: s.sni, scheme: s.scheme, tls_version: s.tls_version, method: s.method, target: s.target, headers, body_bytes: s.body_bytes ?? 0, content_length: s.content_length, chunked: s.chunked });
        break;
      }
      case 'advance': proxy.advance(s.s); break;
      case 'heartbeat': proxy.heartbeat(s.tunnel); break;
      case 'drop': proxy.drop(s.tunnel); break;
      case 'revoke': proxy.revoke(s.credential); proxy.settle(); break;
      case 'upstream': proxy.setUpstream(s.tunnel, s.mode); break;
      case 'hold': proxy.hold(s.deployment, s.n); break;
      case 'stream_emit': r = proxy.emit(s.stream, s.bytes); break;
      case 'stream_read': r = proxy.read(s.stream, s.bytes); break;
      case 'backoff': {
        const delays = Array.from({ length: s.attempts }, (_, n) => reconnectDelay(n, s.base, s.cap));
        r = { delays, jitter_min: delays.map((d) => jittered(d, 0)), jitter_max: delays.map((d) => jittered(d, 1)) };
        break;
      }
      case 'check': {
        const counted = (k) => (proxy.upstreamLog[k] ?? []).filter((x) => !x.cancelled).length;
        r = {
          tunnels_live: proxy.tunnels.filter((t) => proxy.liveTunnel(t)).map((t) => t.key).sort(),
          upstream_received: Object.fromEntries([...new Set([...Object.keys(proxy.upstreamLog), ...proxy.tunnels.map((t) => t.key), 'A/a-one', 'A/a-two', 'B/b-one'])].map((k) => [k, counted(k)])),
          upstream_cancelled: Object.fromEntries(Object.keys(proxy.upstreamLog).map((k) => [k, (proxy.upstreamLog[k] ?? []).filter((x) => x.cancelled).length])),
          upstream_total: Object.fromEntries(['A', 'B'].map((d) => [d, Object.keys(proxy.upstreamLog).filter((k) => k.startsWith(`${d}/`)).reduce((n, k) => n + counted(k), 0)])),
          storage_writes: proxy.storageWrites,
          log_nonempty: proxy.log.length > 0,
          log_fields_ok: proxy.log.every((e) => Object.keys(e).every((k) => ALLOWED_LOG_FIELDS.includes(k))),
          log_excludes_markers: !markers.some((m) => JSON.stringify(proxy.log).includes(m)),
          streams: Object.fromEntries(Object.values(proxy.streams).map((st) => [st.id, { open: st.open, closed_reason: st.closed_reason, emitted: st.emitted, delivered: st.delivered, buffered: st.buffered }])),
        };
        break;
      }
      default: errors.push(`${at}: unknown step`); return;
    }
    // Invariants after every step.
    if (s.do === 'request') {
      const refusals = contract.refusals;
      if (r.status >= 200 && r.status < 300 && r.answered_by !== 'upstream') errors.push(`${at}: invariant: a 2xx answer that is not the Backend's`);
      if (r.code && (refusals[r.code]?.status ?? (contract.transport_refusals[r.code] ? null : undefined)) !== r.status) errors.push(`${at}: invariant: code ${r.code} with status ${r.status}`);
      if (r.code && !['outcome_unknown', 'upstream_timeout'].includes(r.code) && r.forwarded_to !== null) errors.push(`${at}: invariant: a refused request was forwarded`);
      if (r.forwarded_to) {
        const dep = Object.entries(world.deployments).find(([, d]) => d.names.includes(s.public_name))?.[0];
        if (!r.forwarded_to.startsWith(`${dep}/`)) errors.push(`${at}: invariant: forwarded to another Deployment's tunnel`);
        const bad = Object.keys(r.upstream_saw?.headers ?? {}).filter((k) => FORBIDDEN_FORWARDED(k));
        if (bad.length) errors.push(`${at}: invariant: routing headers reached the Backend: ${bad}`);
      }
    }
    if (proxy.storageWrites !== 0) errors.push(`${at}: invariant: the Proxy wrote durable data`);
    if (proxy.log.some((e) => Object.keys(e).some((k) => !ALLOWED_LOG_FIELDS.includes(k)))) errors.push(`${at}: invariant: a log line has a field outside the contract`);
    if (markers.some((m) => JSON.stringify(proxy.log).includes(m))) errors.push(`${at}: invariant: a marker reached the log`);

    if (!s.expect) { if (!ACTION_ONLY.has(s.do)) errors.push(`${at}: a step that asserts nothing`); return; }
    if (!Object.keys(s.expect).length) errors.push(`${at}: an empty expectation`);
    const { upstream_saw: saw, forwarded_to_any: any, ...rest } = s.expect;
    if (!subset(rest, r)) errors.push(`${at}: expected ${JSON.stringify(rest)}, got ${JSON.stringify(r)}`);
    if (any && !any.includes(r.forwarded_to)) errors.push(`${at}: forwarded to ${r.forwarded_to}, expected one of ${any}`);
    if (saw) {
      const u = r.upstream_saw;
      if (!u) errors.push(`${at}: expected the Backend to see the request, it did not`);
      else {
        const want = {};
        for (const k of ['method', 'path', 'headers']) if (saw[k] !== undefined) want[k] = saw[k];
        if (Object.keys(want).length && !subset(want, u)) errors.push(`${at}: the Backend saw ${JSON.stringify(u)}`);
        for (const h of saw.headers_absent ?? []) if (h in u.headers) errors.push(`${at}: the Backend saw the header ${h}`);
      }
    }
  });
  return errors;
}

const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  if (/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|cloud|dk|net|org|io|local|lan|invalid|test)\b/i.test(text)) fail(`${name}: contains a host name`);
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
};

export function validateProxy(dir = 'archive/proxy/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `proxy/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `archive/proxy/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const contract = readJson('contract.json');
  const routes = readJson('routes.json');
  const world = readJson('fixtures/world.json');
  const vContract = ajv.compile(readJson('contract.schema.json'));
  const vRoutes = ajv.compile(readJson('routes.schema.json'));
  if (!vContract(contract)) fail(`contract.json: ${JSON.stringify(vContract.errors)}`); else ok('contract.json');
  if (!vRoutes(routes)) fail(`routes.json: ${JSON.stringify(vRoutes.errors)}`); else ok('routes.json');
  for (const [n, v] of [['contract.json', contract.version], ['routes.json', routes.version], ['fixtures/world.json', world.contract?.split('/')[1]]]) if (v !== CONTRACT_VERSION) fail(`${n} version ${v} is not the reference's ${CONTRACT_VERSION}`);
  if (!same([...ALLOWED_LOG_FIELDS].sort(), [...contract.observability.log_fields].sort())) fail('the reference log fields are not the contract observability.log_fields');
  for (const k of contract.limits.required) if (!(k in world.config)) fail(`fixtures/world.json config lacks the required limit ${k}`);
  for (const k of Object.keys(world.config)) if (!contract.limits.required.includes(k)) fail(`fixtures/world.json config has ${k}, which the contract does not require`);
  ok('fixtures/world.json');

  // The allowlist is exactly the public operations of the contracts it names, and never an internal one.
  const before = failures;
  for (const [name, d] of PUBLIC_DOCS) {
    const ops = operations(`${d}/openapi.yaml`).filter((o) => !o.tags.includes(INTERNAL_TAG));
    const want = ops.map((o) => `${o.method} ${o.base}${o.path} ${o.sse ? 'sse' : name === 'coverage-ingestion' ? 'upload' : 'rest'}`).sort();
    const got = routes.allowlist.filter((r) => r.contract === `${name}/v1`).map((r) => `${r.method} ${r.path_template} ${r.kind}`).sort();
    if (!same(want, got)) fail(`routes.json allowlist for ${name} differs from its OpenAPI document: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  }
  for (const [name, d] of INTERNAL_DOCS) {
    const mixed = name === 'coverage-ingestion';
    const want = operations(`${d}/openapi.yaml`).filter((o) => !mixed || o.tags.includes(INTERNAL_TAG)).map((o) => `${o.method} ${mixed ? o.base : ''}${o.path}`).sort();
    const got = routes.never_forwarded.filter((r) => r.contract === `${name}/v1`).map((r) => `${r.method} ${r.path_template}`).sort();
    if (!same(want, got)) fail(`routes.json never_forwarded for ${name} differs from its OpenAPI document`);
  }
  const named = new Set([...PUBLIC_DOCS, ...INTERNAL_DOCS].map(([n]) => `${n}/v1`));
  for (const r of routes.allowlist) if (!named.has(r.contract) && !r.provisional) fail(`routes.json: ${r.id} is not from a published contract and is not marked provisional`);
  if (routes.allowlist.some((r) => r.provisional)) fail('routes.json: a route is provisional, but every route now comes from a published contract');
  if (!contract.forwarding.passed_unchanged.includes('x-api-key') || !routes.allowlist.some((r) => r.path_template === '/api/coverage/v1/forward/meshmapper')) fail('the coverage compatibility route and the x-api-key pass-through must both be in the contract');
  const ids = routes.allowlist.map((r) => r.id);
  if (new Set(ids).size !== ids.length) fail('routes.json: an allowlist id repeats');
  for (const n of routes.never_forwarded) {
    for (const a of routes.allowlist) if (matchTemplate(a.path_template, sample(n.path_template), routes.path_params)) fail(`routes.json: allowlisted ${a.id} matches the internal route ${n.id}`);
    if (routes.allowlist.some((a) => a.path_template.startsWith(n.path_template.split('/').slice(0, 2).join('/')) && !a.path_template.startsWith('/api/'))) fail(`routes.json: an allowlisted route sits on an internal prefix`);
  }
  for (const a of routes.allowlist) if (!a.path_template.startsWith('/api/')) fail(`routes.json: ${a.id} is outside /api/`);
  if (failures === before) ok('routes.json is exactly the public operations of the published contracts, and matches no internal route');

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort();
  const files = ['contract.json', 'contract.schema.json', 'routes.json', 'routes.schema.json', 'fixtures/world.json', 'cases/cases.schema.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of files) if (!readme.includes(f)) fail(`README.md does not reference ${f}`);
  if (!readme.includes(`Version \`${contract.version}\``)) fail('README.md does not state the contract version');
  for (const [n, t] of [['README.md', readme], ['contract.json', JSON.stringify(contract)], ['routes.json', JSON.stringify(routes)], ['fixtures/world.json', JSON.stringify(world)]]) scan(n, t, fail);
  ok('README.md references every file and the files carry no host name, issue number or token');

  if (routes.allowlist.some((r) => r.provisional) && ![contract.version, routes.version].every((v) => /-draft\.\d+$/.test(v))) fail('a route is provisional, so the contract and routes versions must be drafts');
  const ruleIds = new Set(contract.rules.map((r) => r.id));
  if (ruleIds.size !== contract.rules.length) fail('contract.json: a rule id repeats');
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const cited = new Set();
  const codes = new Set();
  const forwardedRoutes = new Set();
  const refusedInternal = new Set();
  const seenIds = new Set();
  let caseCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-proxy/${contract.version}`) fail(`cases/${f}: contract is not mecon-proxy/${contract.version}`);
    for (const c of doc.cases) {
      caseCount++;
      if (seenIds.has(c.id)) fail(`${c.id} is used twice`);
      seenIds.add(c.id);
      for (const r of c.rules) { if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`); cited.add(r); }
      if (!c.steps.some((s) => s.expect)) fail(`${c.id} asserts nothing`);
      for (const e of replayCase(c, world, contract, routes)) fail(e);
      const text = JSON.stringify(c.steps);
      if ((c.rules.includes('log-closed') || c.rules.includes('no-persistence'))) {
        if (!world.markers.some((m) => text.includes(m))) fail(`${c.id}: a log or persistence case that sends no marker proves nothing`);
        if (!c.steps.some((s) => s.do === 'check' && s.expect.log_nonempty === true && s.expect.log_excludes_markers === true && s.expect.storage_writes === 0)) fail(`${c.id}: a log case needs a check of a non-empty log, no marker and no storage write`);
      }
      if (c.rules.includes('body-limit')) {
        for (const bound of [world.config.max_rest_body_bytes, world.config.max_upload_body_bytes]) {
          if (!c.steps.some((s) => s.do === 'request' && s.expect.status === 200 && s.body_bytes === bound)) fail(`${c.id}: a body-limit case needs a body exactly at the bound ${bound} that passes`);
          if (!c.steps.some((s) => s.do === 'request' && s.expect.code === 'payload_too_large' && s.body_bytes === bound + 1)) fail(`${c.id}: a body-limit case needs a body one byte over the bound ${bound} that is refused`);
        }
      }
      if (c.rules.includes('route-internal-refused') && !c.steps.some((s) => s.do === 'check' && s.expect.upstream_received)) fail(`${c.id}: a refusal case needs a check that nothing reached the Backend`);
      for (const s of c.steps) {
        if (s.do === 'request' && s.expect) {
          if (s.expect.code) codes.add(s.expect.code);
          if (s.expect.route_id && s.expect.status === 200) forwardedRoutes.add(s.expect.route_id);
          if (s.expect.code === 'not_found') refusedInternal.add(`${s.method} ${s.target}`);
        }
        if (s.do === 'register' && s.expect?.code) codes.add(s.expect.code);
      }
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r)) fail(`no case exercises the rule ${r}`);
  for (const code of [...Object.keys(contract.refusals), ...Object.keys(contract.transport_refusals)]) if (!codes.has(code)) fail(`no case expects the refusal ${code}`);
  for (const r of routes.allowlist) if (!forwardedRoutes.has(r.id)) fail(`no case shows ${r.id} forwarded`);
  for (const n of routes.never_forwarded) if (!refusedInternal.has(`${n.method} ${sample(n.path_template)}`)) fail(`no case refuses the internal route ${n.id}`);
  ok(`every rule and refusal is exercised, every allowlisted route is forwarded and every internal route refused (${caseCount} cases)`);
  return { checked, failures, cases: caseCount };
}

if (process.argv[1]?.endsWith('validate-proxy.mjs')) {
  const r = validateProxy();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
