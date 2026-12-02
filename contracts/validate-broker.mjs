// Validates the broker contract (contracts/broker/v1): the profile against its schema, the case files against their
// schema, the world fixture, and a replay of every case against the fake broker, device and Backend of
// broker-reference.mjs. A case that could pass without proving anything is refused: a step with no expectation, a
// denied publish with no witness that would have received it, a case citing no rule or a rule that does not exist.
// Every rule of the profile and every ACL entry of both roles must be exercised by a case. Called from validate.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { FakeBroker, FakeDevice, FakeBackend, topicMatches, CONTRACT_VERSION } from './broker-reference.mjs';

const ACTION_ONLY = new Set(['device_vanish', 'device_disconnect', 'backend_detach']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Expected is a subset of actual; arrays and scalars compare exactly; an empty expected object means empty. */
export function subset(expected, actual) {
  if (expected === null || typeof expected !== 'object') return expected === actual;
  if (Array.isArray(expected)) return Array.isArray(actual) && same(expected, actual);
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  if (!keys.length) return Object.keys(actual).length === 0;
  return keys.every((k) => k in actual && subset(expected[k], actual[k]));
}

/** Replays one case; returns a list of mismatch messages. */
export function replayCase(c, world, profiles) {
  const errors = [];
  const config = profiles[c.profile];
  const brokers = Object.fromEntries(world.brokers.map((n) => [n, new FakeBroker(n, world, config)]));
  const devices = {};
  const backends = {};
  const tapInbox = {};
  let inbox = {};
  let now = 0;
  const listenerFor = (name) => (m) => (inbox[name] ??= []).push(m.topic);
  const deviceId = (id) => world.devices.find((d) => d.id === id).device_id;
  const dev = (id) => (devices[id] ??= new FakeDevice(id, world, brokers));
  const be = (n) => (backends[n] ??= new FakeBackend(n, world, brokers, () => now));
  const view = (backend) => {
    const b = be(backend);
    const out = { observations: b.observations.length, duplicates: b.duplicates, attached: [...b.attached].sort(), online: {}, state: {}, chosen: {}, presence: {}, confirmed: {}, inferred: {}, device_on: {}, broker_sessions: {}, published_on: {}, commands: {}, device_requests: {}, tap_inbox: tapInbox };
    for (const d of world.devices) {
      out.online[d.id] = b.online(d.device_id);
      out.state[d.id] = b.state(d.device_id);
      out.chosen[d.id] = b.chooseBroker(d.device_id);
      out.presence[d.id] = Object.fromEntries(Object.entries(b.presence[d.device_id] ?? {}).map(([k, v]) => [k, v.online]));
      out.confirmed[d.id] = Object.fromEntries(Object.entries(b.presence[d.device_id] ?? {}).map(([k, v]) => [k, v.confirmed]));
      out.inferred[d.id] = Object.fromEntries(world.brokers.filter((n) => b.presence[d.device_id]?.[n]).map((n) => [n, b.alive(d.device_id).includes(n)]));
      out.device_on[d.id] = devices[d.id]?.on ?? null;
      out.broker_sessions[d.id] = world.brokers.filter((n) => brokers[n].sessionsOf(d.username)).sort();
      out.device_requests[d.id] = devices[d.id]?.requests ?? [];
    }
    out.retained_published = b.published.filter((p) => p.retain).length;
    for (const n of world.brokers) out.published_on[n] = b.published.filter((p) => p.broker === n).length;
    for (const [id, r] of Object.entries(b.commands)) out.commands[id] = r.published_to;
    return out;
  };

  c.steps.forEach((s, i) => {
    inbox = {};
    const at = `${c.id} step ${i + 1} (${s.do})`;
    let r;
    const bk = brokers.b;
    switch (s.do) {
      case 'connect': r = bk.connect({ client: s.client, username: s.username, credential: s.credential, transport: s.transport, tls_version: s.tls_version, will: s.will, listener: listenerFor(s.client) }); break;
      case 'subscribe': {
        r = bk.subscribe({ client: s.client, filter: s.filter });
        break;
      }
      case 'publish': {
        if (s.expect?.reason === 'not_authorized') {
          const witnesses = Object.keys(s.expect.inbox ?? {}).filter((w) => bk.conns.get(w)?.subs.some((f) => topicMatches(f, s.topic)));
          if (!witnesses.length) errors.push(`${at}: a denied publish needs a connected client in expect.inbox whose subscription matches the topic, or it proves nothing`);
        }
        r = bk.publish({ client: s.client, topic: s.topic, payload: s.payload, bytes: s.bytes, retain: s.retain });
        break;
      }
      case 'disconnect': r = bk.drop(s.client, s.clean); break;
      case 'expire': r = bk.expire(s.client); break;
      case 'restart': r = bk.restart(); break;
      case 'sessions': r = { sessions: bk.sessionsOf(s.client) }; break;
      case 'backend_attach': r = be(s.backend).attach(s.broker); break;
      case 'backend_detach': be(s.backend).detach(s.broker); r = {}; break;
      case 'device_connect': r = dev(s.device).connect(s.broker); break;
      case 'device_vanish': dev(s.device).vanish(); r = {}; break;
      case 'device_disconnect': dev(s.device).disconnect(s.clean); r = {}; break;
      case 'device_emit': r = dev(s.device).emit(s.stream, { seq: s.seq, epoch: s.epoch }); break;
      case 'device_respond': r = dev(s.device).respond(s.request_id); break;
      case 'advance': {
        now += s.s;
        r = { now, expired: [] };
        for (const bn of world.brokers) for (const [id, w] of brokers[bn].tick(now)) r.expired.push(`${bn}/${id}${w.will_published ? '+will' : ''}`);
        break;
      }
      case 'device_status': r = dev(s.device).status(); break;
      case 'broker_expire': r = brokers[s.broker].expire(s.client); break;
      case 'broker_restart': {
        r = brokers[s.broker].restart();
        for (const b of Object.values(backends)) b.closedBy(s.broker);
        for (const d of Object.values(devices)) { if (d.on === s.broker) d.on = null; d.stale.delete(s.broker); }
        break;
      }
      case 'tap_attach': {
        const tap = world.logins.find((l) => l.username === 'tap');
        r = brokers[s.broker].connect({ client: 'tap', username: 'tap', credential: tap.credential, transport: 'tls', tls_version: '1.3', listener: (m) => (tapInbox[s.broker] ??= []).push(m.topic) });
        tapInbox[s.broker] ??= [];
        if (r.accepted) brokers[s.broker].subscribe({ client: 'tap', filter: 'mecon/#' });
        break;
      }
      case 'backend_send': r = be(s.backend).sendCommand(deviceId(s.device), s.request_id, { explicit_retry: s.explicit_retry }); break;
      case 'check': r = view(s.backend); break;
      default: errors.push(`${at}: unknown step`); return;
    }
    if (s.do === 'check' || s.do === 'backend_send') {
      // report device ids by short name in results that carry them
    }
    if (!s.expect) {
      if (!ACTION_ONLY.has(s.do)) errors.push(`${at}: a step that asserts nothing`);
      return;
    }
    const { inbox: wantInbox, ...wantRest } = s.expect;
    if (!Object.keys(wantRest).length && !wantInbox) errors.push(`${at}: an empty expectation`);
    if (!subset(wantRest, r)) errors.push(`${at}: expected ${JSON.stringify(wantRest)}, got ${JSON.stringify(r)}`);
    for (const [who, topics] of Object.entries(wantInbox ?? {})) {
      if (!same(topics, inbox[who] ?? [])) errors.push(`${at}: inbox of ${who} expected ${JSON.stringify(topics)}, got ${JSON.stringify(inbox[who] ?? [])}`);
    }
  });
  return errors;
}

const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  if (/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|cloud|dk|net|org|io|local|lan|invalid|test)\b/i.test(text)) fail(`${name}: contains a host name`);
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
};

export function validateBroker(dir = 'broker/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `broker/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `broker/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const profile = readJson('profile.json');
  const validateProfile = ajv.compile(readJson('profile.schema.json'));
  if (!validateProfile(profile)) fail(`profile.json: ${JSON.stringify(validateProfile.errors)}`); else ok('profile.json');
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  const world = readJson('fixtures/world.json');
  if (world.contract !== `mecon-broker/${profile.version}` || world.synthetic !== true) fail('fixtures/world.json: contract or synthetic flag');
  for (const d of world.devices) if (!new RegExp(profile.topics.device_id).test(d.device_id)) fail(`fixtures/world.json: ${d.id} device id does not match the profile`);
  ok('fixtures/world.json');

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort();
  const files = ['profile.json', 'profile.schema.json', 'fixtures/world.json', 'cases/cases.schema.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of files) if (!readme.includes(f)) fail(`README.md does not reference ${f}`);
  if (!readme.includes(`Version \`${profile.version}\``)) fail('README.md does not state the profile version');
  for (const [n, t] of [['README.md', readme], ['profile.json', JSON.stringify(profile)], ['fixtures/world.json', JSON.stringify(world)]]) scan(n, t, fail);
  ok('README.md references every file and the files carry no host name, issue number or token');

  const ruleIds = new Set(profile.rules.map((r) => r.id));
  const unverified = new Set(profile.rules.filter((r) => r.unverified).map((r) => r.id));
  if (ruleIds.size !== profile.rules.length) fail('profile.json: a rule id repeats');
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const cited = new Set();
  const allowed = new Set();
  const seenIds = new Set();
  let caseCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-broker/${profile.version}`) fail(`cases/${f}: contract is not mecon-broker/${profile.version}`);
    for (const c of doc.cases) {
      caseCount++;
      if (seenIds.has(c.id)) fail(`${c.id} is used twice`);
      seenIds.add(c.id);
      for (const r of c.rules) {
        if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);
        if (unverified.has(r)) fail(`${c.id} cites the rule ${r}, which is marked to verify against a running broker and must have no case`);
        cited.add(r);
      }
      if (!c.steps.some((s) => s.expect)) fail(`${c.id} asserts nothing`);
      for (const e of replayCase(c, world, profile.profiles)) fail(e);
      // Which ACL entries the cases show allowed, by role, direction and last topic level.
      for (const s of c.steps) {
        const login = world.logins.find((l) => l.username === s.client);
        if (!login || !s.expect) continue;
        const last = (t) => (t.includes('/ev/') ? 'ev' : t.split('/').pop());
        if (s.do === 'publish' && s.expect.acknowledged && s.expect.delivered_to?.length) allowed.add(`${login.role}:publish:${last(s.topic)}`);
        if (s.do === 'subscribe' && s.expect.granted === true) allowed.add(`${login.role}:subscribe:${last(s.filter)}`);
      }
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(`no case exercises the rule ${r}`);
  for (const [role, spec] of Object.entries(profile.roles)) {
    for (const dir2 of ['publish', 'subscribe']) {
      for (const p of spec[dir2]) {
        const kind = p.includes('/ev/') ? 'ev' : p.split('/').pop();
        if (!allowed.has(`${role}:${dir2}:${kind}`)) fail(`no case shows the ${role} ${dir2} entry ${p} allowed with a delivery or a grant`);
      }
    }
  }
  ok(`every rule is cited and every ACL entry of both roles is shown allowed (${caseCount} cases)`);
  return { checked, failures, cases: caseCount };
}

if (process.argv[1]?.endsWith('validate-broker.mjs')) {
  const r = validateBroker();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
