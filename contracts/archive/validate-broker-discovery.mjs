// Validates the broker discovery and failover contract (contracts/broker-discovery/v1): the profile against its
// schema and against the reference's parameters, the world fixture, the case files against their schema, and a replay
// of every case against the fake selector, fake brokers, fake device and fake Backend of
// broker-discovery-reference.mjs and broker-reference.mjs. A case that could pass without proving anything is refused:
// a step with no expectation, a case that does not end on an assertion, a refusal with no control that shows the same
// endpoint accepted once its certificate is right, a case citing no rule or a rule that does not exist. Every rule,
// every ignore reason, certificate refusal reason, management refusal and switch kind of the profile must be asserted by
// a case. Called from validate.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { FakeBroker, FakeBackend } from '../broker-reference.mjs';
import { FakeSelector, PARAMS, CONTRACT_VERSION } from './broker-discovery-reference.mjs';
import { subset } from '../validate-broker.mjs';

const ACTION_ONLY = new Set(['withdraw', 'net', 'flap', 'swap_cert', 'device_ack']);
const SWITCH_KINDS = ['initial', 'failover', 'failback', 'reconnect'];

/** Replays one case; returns a list of mismatch messages. */
export function replayCase(c, world0, brokerConfig) {
  const errors = [];
  const world = JSON.parse(JSON.stringify(world0));
  const brokers = Object.fromEntries(world.brokers.map((n) => [n, new FakeBroker(n, world, brokerConfig)]));
  const lan = c.setup.lan;
  const sel = new FakeSelector(c.setup, world, brokers);
  const backends = {};
  const device = world.devices.find((d) => d.id === c.setup.device);
  const clock = () => sel.now;
  const be = (n) => (backends[n] ??= new FakeBackend(n, world, brokers, clock));
  for (const n of c.setup.backends ?? []) be(n);

  const bview = (b) => {
    const id = device.device_id;
    return {
      observations: b.observations.length,
      duplicates: b.duplicates,
      attached: [...b.attached].sort(),
      online: b.online(id),
      state: b.state(id),
      chosen: b.chooseBroker(id),
      presence: Object.fromEntries(Object.entries(b.presence[id] ?? {}).map(([k, v]) => [k, v.online])),
      inferred: Object.fromEntries(world.brokers.filter((n) => b.presence[id]?.[n]).map((n) => [n, b.alive(id).includes(n)])),
      commands: Object.fromEntries(Object.entries(b.commands).map(([k, v]) => [k, v.published_to])),
      published_on: Object.fromEntries(world.brokers.map((n) => [n, b.published.filter((p) => p.broker === n).length])),
      retained_published: b.published.filter((p) => p.retain).length,
      device_requests: sel.dev.requests,
    };
  };
  const tick = (expired) => {
    sel.tick();
    for (const n of world.brokers) for (const [id, w] of brokers[n].tick(sel.now)) expired.push(`${n}/${id}${w.will_published ? '+will' : ''}`);
    sel.processRequests();
  };

  c.steps.forEach((s, i) => {
    const at = `${c.id} step ${i + 1} (${s.do})`;
    let r;
    switch (s.do) {
      case 'advertise': r = sel.advertise(s.advert); break;
      case 'withdraw': sel.withdraw(s.key); r = {}; break;
      case 'net': if (s.up) sel.down.delete(s.target); else sel.down.add(s.target); r = {}; break;
      case 'flap': sel.flaps.push({ target: s.target, up_s: s.up_s, down_s: s.down_s, from: sel.now }); r = {}; break;
      case 'swap_cert': {
        const ep = world.endpoints[s.target] ?? world.internet[s.target];
        if (!ep) { errors.push(`${at}: no endpoint ${s.target}`); return; }
        ep.cert = s.cert; r = {}; break;
      }
      case 'advance': {
        const expired = [];
        for (let k = 0; k < s.s; k++) tick(expired);
        r = { ...sel.view(), expired };
        break;
      }
      case 'broker_restart': {
        const res = brokers[s.broker].restart();
        for (const b of Object.values(backends)) b.closedBy(s.broker);
        sel.brokerRestarted(s.broker);
        r = res;
        break;
      }
      case 'backend_attach': r = be(s.backend).attach(s.broker); break;
      case 'device_emit': r = sel.emit(s.stream, { seq: s.seq, epoch: s.epoch, ack: s.ack }); break;
      case 'device_ack': sel.ack(); r = {}; break;
      case 'backend_send': r = be(s.backend).sendCommand(device.device_id, s.request_id, { explicit_retry: s.explicit_retry }); sel.processRequests(); break;
      case 'provision_trust': r = sel.provisionTrust({ add: s.add, remove: s.remove, replace: s.replace, signature: s.signature, counter: s.counter }); break;
      case 'check': r = { ...sel.view(), ...(s.backend ? { backend: bview(be(s.backend)) } : {}) }; break;
      default: errors.push(`${at}: unknown step`); return;
    }
    if (!s.expect) {
      if (!ACTION_ONLY.has(s.do)) errors.push(`${at}: a step that asserts nothing`);
      return;
    }
    if (!subset(s.expect, r)) errors.push(`${at}: expected ${JSON.stringify(s.expect)}, got ${JSON.stringify(r)}`);
  });
  if (lan === undefined) errors.push(`${c.id}: no lan in setup`);
  const last = c.steps[c.steps.length - 1];
  if (!last.expect) errors.push(`${c.id}: the last step asserts nothing`);
  return errors;
}

const scan = (name, text, fail) => {
  if (/#\d+/.test(text)) fail(`${name}: contains an issue-style number reference`);
  if (/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|cloud|dk|net|org|io|lan|invalid|test)\b/i.test(text)) fail(`${name}: contains a host name`);
  if (/Bearer (?!<token>)[A-Za-z0-9._~-]{8,}/.test(text)) fail(`${name}: contains a literal token`);
};

export function validateBrokerDiscovery(dir = 'archive/broker-discovery/v1', brokerDir = 'broker/v1') {
  let checked = 0;
  let failures = 0;
  const fail = (m) => { failures++; console.error('FAIL', `broker-discovery/v1: ${m}`); };
  const ok = (m) => { checked++; console.log('ok  ', `archive/broker-discovery/v1/${m}`); };
  const readJson = (p) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);

  const profile = readJson('profile.json');
  if (!ajv.compile(readJson('profile.schema.json'))(profile)) fail('profile.json does not match profile.schema.json'); else ok('profile.json');
  if (profile.version !== CONTRACT_VERSION) fail(`profile.json version ${profile.version} is not the reference's ${CONTRACT_VERSION}`);
  if (JSON.stringify(profile.switching.parameters) !== JSON.stringify(PARAMS)) fail('profile.json switching.parameters differ from the reference parameters');
  const brokerProfile = JSON.parse(readFileSync(join(brokerDir, 'profile.json'), 'utf8'));
  if (!profile.builds_on.broker.startsWith(`mecon-broker/${brokerProfile.version}`)) fail(`builds_on.broker does not name broker/v1 version ${brokerProfile.version}`);
  const brokerConfig = brokerProfile.profiles.private;

  const world = readJson('fixtures/world.json');
  if (world.contract !== `mecon-broker-discovery/${profile.version}` || world.synthetic !== true) fail('fixtures/world.json: contract or synthetic flag');
  for (const [k, cert] of Object.entries(world.certs)) if (cert.issuer !== 'self' && !world.cas.includes(cert.issuer)) fail(`fixtures/world.json: certificate ${k} has an unknown issuer`);
  for (const [a, ep] of Object.entries(world.endpoints)) if (!world.certs[ep.cert]) fail(`fixtures/world.json: endpoint ${a} has an unknown certificate`);
  ok('fixtures/world.json');

  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  const caseFiles = readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json') && f !== 'cases.schema.json').sort();
  const files = ['profile.json', 'profile.schema.json', 'fixtures/world.json', 'cases/cases.schema.json', ...caseFiles.map((f) => `cases/${f}`)];
  for (const f of files) if (!readme.includes(f)) fail(`README.md does not reference ${f}`);
  if (!readme.includes(`Version \`${profile.version}\``)) fail('README.md does not state the profile version');
  for (const d of profile.firmware_dependencies) if (!readme.includes(d.id)) fail(`README.md does not list the firmware dependency ${d.id}`);
  for (const [n, t] of [['README.md', readme], ['profile.json', JSON.stringify(profile)], ['fixtures/world.json', JSON.stringify(world)]]) scan(n, t, fail);
  ok('README.md references every file and firmware dependency and the files carry no host name, issue number or token');

  const ruleIds = new Set(profile.rules.map((r) => r.id));
  const unverified = new Set(profile.rules.filter((r) => r.unverified).map((r) => r.id));
  if (ruleIds.size !== profile.rules.length) fail('profile.json: a rule id repeats');
  const caseSchema = ajv.compile(readJson('cases/cases.schema.json'));
  const cited = new Set();
  const seenIds = new Set();
  const asserted = { ignored: new Set(), rejected: new Set(), management: new Set(), kinds: new Set() };
  let caseCount = 0;
  for (const f of caseFiles) {
    const doc = readJson(`cases/${f}`);
    const b0 = failures;
    scan(`cases/${f}`, JSON.stringify(doc), fail);
    if (!caseSchema(doc)) { fail(`cases/${f}: ${JSON.stringify(caseSchema.errors)}`); continue; }
    if (doc.contract !== `mecon-broker-discovery/${profile.version}`) fail(`cases/${f}: contract ${doc.contract} is not ${profile.version}`);
    for (const c of doc.cases) {
      caseCount++;
      if (seenIds.has(c.id)) fail(`${c.id}: id repeats`);
      seenIds.add(c.id);
      if (!world.devices.some((d) => d.id === c.setup.device)) fail(`${c.id}: unknown device ${c.setup.device}`);
      for (const a of c.setup.lan?.anchors ?? []) if (!world.cas.includes(a)) fail(`${c.id}: unknown anchor ${a}`);
      for (const r of c.rules) {
        if (!ruleIds.has(r)) fail(`${c.id} cites a rule that does not exist: ${r}`);
        if (unverified.has(r)) fail(`${c.id} cites ${r}, which is marked to verify and must have no case`);
        cited.add(r);
      }
      for (const m of replayCase(c, world, brokerConfig)) fail(m);
      // What the case asserts, for the coverage checks.
      const refusedAt = {};
      c.steps.forEach((s, i) => {
        const e = s.expect ?? {};
        for (const reason of Object.values(e.ignored ?? {})) asserted.ignored.add(reason);
        if (s.do === 'advertise' && e.reason) asserted.ignored.add(e.reason);
        for (const [k, reason] of Object.entries(e.rejected ?? {})) {
          asserted.rejected.add(reason);
          const ep = world.endpoints[k.split(':')[1]] ?? world.internet[k];
          if (ep?.broker) refusedAt[k] = Math.min(refusedAt[k] ?? i, i); // only a real broker can be shown accepted
        }
        if (s.do === 'provision_trust' && e.reason) asserted.management.add(e.reason);
        for (const sw of e.switches ?? []) asserted.kinds.add(sw.split(':')[0]);
        if (s.do === 'advertise' && e.accepted === true && !world.endpoints[s.advert.addr]) fail(`${c.id} step ${i + 1}: an accepted candidate has no endpoint in the world`);
      });
      // A refusal proves nothing unless the same endpoint is shown accepted once its certificate is right.
      for (const [k, at] of Object.entries(refusedAt)) {
        if (!c.steps.slice(at + 1).some((s) => s.expect?.active === k)) fail(`${c.id}: ${k} is refused with no later step that shows it active (a control with a right certificate)`);
      }
      // A refusal must show that no credential left the client.
      c.steps.forEach((s, i) => {
        if (s.expect?.rejected && Object.keys(s.expect.rejected).length && !('credentials_leaked' in s.expect)) fail(`${c.id} step ${i + 1}: a refusal must also assert credentials_leaked`);
      });
    }
    if (failures === b0) ok(`cases/${f} (${doc.cases.length} cases)`);
  }
  for (const r of ruleIds) if (!cited.has(r) && !unverified.has(r)) fail(`no case exercises the rule ${r}`);
  for (const r of profile.discovery.ignore_reasons) if (!asserted.ignored.has(r)) fail(`no case asserts the ignore reason ${r}`);
  for (const r of profile.trust.tls_reasons) if (!asserted.rejected.has(r)) fail(`no case asserts the certificate refusal ${r}`);
  for (const r of profile.trust.management_refusals) if (!asserted.management.has(r)) fail(`no case asserts the management refusal ${r}`);
  for (const k of SWITCH_KINDS) if (!asserted.kinds.has(k)) fail(`no case asserts a switch of kind ${k}`);
  ok(`every rule is cited and every reason and switch kind is asserted (${caseCount} cases)`);
  return { checked, failures, cases: caseCount };
}

if (process.argv[1]?.endsWith('validate-broker-discovery.mjs')) {
  const r = validateBrokerDiscovery();
  console.log(`${r.checked} checks, ${r.failures} failures`);
  process.exit(r.failures ? 1 : 0);
}
