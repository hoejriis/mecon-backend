// Tests of the coverage ingestion contract checks: that the shipped contract passes, that the pinned identifier values
// and the parsing helpers behave, and that the validator refuses what it must (a request with no expectation, a rule no
// case exercises, a fixture that is not what its case produces). The mutation script
// (scripts/mutation-coverage-ingestion.mjs) breaks the reference and the checks one rule at a time and requires a test
// here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCoverageIngestion, subset } from './validate-coverage-ingestion.mjs';
import { adapterObservationId, fixed6, stable, digest, mapMeshMapperItem, parseRadioFreq, repeaterId, validateNative, PARAMS } from './coverage-ingestion-reference.mjs';

/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'cov-'));
  const messages = [];
  const e = console.error;
  const l = console.log;
  try {
    cpSync('coverage-ingestion/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    console.log = () => {};
    const r = validateCoverageIngestion({ dir });
    return { failures: r.failures, messages };
  } finally {
    console.error = e;
    console.log = l;
    rmSync(dir, { recursive: true, force: true });
  }
};

test('the shipped contract passes every check', () => {
  const l = console.log;
  console.log = () => {};
  try {
    const r = validateCoverageIngestion();
    assert.equal(r.failures, 0);
    assert.ok(r.checked >= 30);
  } finally { console.log = l; }
});

test('the identifier of a forwarded item is pinned', () => {
  const item = { type: 'RX', lat: 11.5, lon: 21.5, heard_repeats: '4E(5.00)', timestamp: 1768762843 };
  const id = adapterObservationId('src_aaaa000000000002', item);
  assert.match(id, /^a_[0-9a-f]{32}$/);
  // The same text hashed by another tool: printf '%s' 'coverage-adapter-v1|src_aaaa000000000002|RX|1768762843|11.500000|21.500000||4E(5.00)' | shasum -a 256
  assert.equal(id, 'a_941473070c905631db742cd3b0c6adfe');
});

test('identifier inputs: what identifies the item changes it, attribution does not, the source does', () => {
  const base = { type: 'RX', lat: 11.5, lon: 21.5, heard_repeats: '4E(5.00)', timestamp: 1768762843 };
  const id = (o, s = 'src_aaaa000000000002') => adapterObservationId(s, { ...base, ...o });
  assert.equal(id({ contact: 'AAAAAAAA', iata: 'ZZ', power: '1.0w' }), id({}));
  assert.equal(id({ heard_repeats: '4e(5.00)' }), id({}));
  for (const o of [{ heard_repeats: '77(5.00)' }, { timestamp: 1768762844 }, { lat: 11.500001 }, { lon: 21.500001 }, { radio_freq: '910.525,62.5,7,5' }, { type: 'TX' }]) assert.notEqual(id(o), id({}));
  assert.notEqual(id({}, 'src_aaaa000000000003'), id({}));
});

test('helpers', () => {
  assert.deepEqual(repeaterId('4e'), { repeater_id: '4E', id_bytes: 1 });
  assert.equal(repeaterId('4'), null);
  assert.equal(repeaterId('4E2F4E2F4E'), null);
  assert.equal(repeaterId('ZZ'), null);
  assert.deepEqual(parseRadioFreq('910.525,62.5,7,5'), { frequency_mhz: 910.525, bandwidth_khz: 62.5, spreading_factor: 7, coding_rate: 5 });
  assert.equal(parseRadioFreq('910.525,62.5,13,5'), null);
  assert.equal(parseRadioFreq('910.525,62.5,7,9'), null);
  assert.equal(parseRadioFreq('50,62.5,7,5'), null);
  assert.ok(subset({ a: [1, { b: 2 }] }, { a: [1, { b: 2, c: 3 }], d: 1 }));
  assert.ok(!subset({ a: [1] }, { a: [1, 2] }));
});

test('the bounds are the ones the contract states', () => {
  assert.equal(PARAMS.native_max_batch, 200);
  assert.equal(PARAMS.adapter_max_batch, 50);
  assert.equal(PARAMS.max_body_bytes, 262144);
  assert.equal(PARAMS.catchup_max_limit, 500);
});

test('a fixture that is not what its case produces is refused', () => {
  const r = withCopy((read, write) => { const f = read('fixtures/native-response.json'); f.accepted = 3; write('fixtures/native-response.json', f); });
  assert.ok(r.failures > 0);
  assert.ok(r.messages.some((m) => /not the body this case produces/.test(m)));
});

test('a request with no expectation is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/ingestion.json'); delete f.cases[0].steps[0].expect; write('cases/ingestion.json', f); });
  assert.ok(r.messages.some((m) => /no expectation/.test(m)));
});

test('a rule no case exercises is refused', () => {
  const r = withCopy((read, write) => {
    const f = read('cases/federation.json');
    for (const c of f.cases) c.rules = c.rules.filter((x) => x !== 'fed-conflict');
    write('cases/federation.json', f);
  });
  assert.ok(r.messages.some((m) => /rule fed-conflict is not exercised/.test(m)));
});

test('a case citing a rule that does not exist is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/adapter.json'); f.cases[0].rules.push('no-such-rule'); write('cases/adapter.json', f); });
  assert.ok(r.messages.some((m) => /no-such-rule/.test(m)));
});

test('a body marked schema_invalid that the schema accepts is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/ingestion.json'); const c = f.cases.find((x) => x.id === 'ingest-02'); c.steps[0].schema_invalid = true; write('cases/ingestion.json', f); });
  assert.ok(r.messages.some((m) => /the schema accepts it/.test(m)));
});

test('an item reason or an error code that no case asserts is refused', () => {
  const r = withCopy((read, write) => { const f = read('cases/adapter.json'); const c = f.cases.find((x) => x.id === 'adapter-04'); c.steps[0].expect.results = c.steps[0].expect.results.map((x) => (x.reason === 'repeater_id_key_mismatch' ? { ...x, reason: 'bad_kind' } : x)); write('cases/adapter.json', f); });
  assert.ok(r.messages.some((m) => /item reason repeater_id_key_mismatch is asserted by no case/.test(m)));
});

test('native and forwarded items of the same observation carry the same fields', () => {
  const fwd = mapMeshMapperItem({ type: 'RX', lat: 11.5, lon: 21.5, heard_repeats: '4E(5.00)', timestamp: 1768762843, noisefloor: -100 }, { sourceId: 'src_aaaa000000000002', now: 1768800000 });
  assert.equal(fwd.status, 'mapped');
  const { observation_id, source_id, origin, evidence, ...rest } = fwd.record;
  assert.equal(validateNative({ observation_id: `n_${'0'.repeat(32)}`, ...rest }, { now: 1768800000 }), null);
  assert.equal(evidence, 'coverage');
});

test('coordinates in an identifier are rounded half to even on the exact value, as C and Python do', () => {
  // Cross-checked with '%.6f' % x in Python. Ties exist only at odd multiples of 1/128.
  const want = [[0.0078125, '0.007812'], [0.0234375, '0.023438'], [-0.0078125, '-0.007812'], [0.007812, '0.007812'], [0, '0.000000'], [-0, '0.000000'], [-1e-9, '0.000000'], [45.26974, '45.269740'], [5e-7, '0.000000'], [1.5e-6, '0.000002'], [180, '180.000000'], [-179.9999995, '-180.000000']];
  for (const [x, text] of want) assert.equal(fixed6(x), text, String(x));
});

test('identifiers pinned from a second implementation (Python, hashlib, its own six-decimal formatting)', () => {
  const S = 'src_aaaa000000000002';
  const tie = adapterObservationId(S, { type: 'RX', lat: 0.0078125, lon: 0.0234375, timestamp: 1768762843, heard_repeats: '4E(5.00)' });
  assert.equal(tie, 'a_e64f0eda8bd1dab028b64ec35036a3d1');
  // 0.007812 and 0.023438 round to the same text, so they are the same observation
  assert.equal(adapterObservationId(S, { type: 'RX', lat: 0.007812, lon: 0.023438, timestamp: 1768762843, heard_repeats: '4E(5.00)' }), tie);
  assert.equal(adapterObservationId(S, { type: 'TX', lat: -0.0078125, lon: 45.26974, timestamp: 1768762843, radio_freq: '910.525,62.5,7,5', heard_repeats: '4E(12.25),77(8.50)' }), 'a_071e938017d1238a5e1ac5630c5b672d');
  // A negative value that rounds to zero is 0.000000 (Python's '%.6f' gives -0.000000; the contract departs from it there)
  const neg = adapterObservationId(S, { type: 'RX', lat: -1e-7, lon: 21.5, timestamp: 1768762843, heard_repeats: '4E(5.00)' });
  assert.equal(neg, 'a_b59496d4a49845e2c1b404fa8018e11a');
  assert.equal(adapterObservationId(S, { type: 'RX', lat: 0, lon: 21.5, timestamp: 1768762843, heard_repeats: '4E(5.00)' }), neg);
  // the radio preset is the text as sent: another spelling of the same preset is another item
  assert.notEqual(adapterObservationId(S, { type: 'TX', lat: -0.0078125, lon: 45.26974, timestamp: 1768762843, radio_freq: '910.5250,62.5,7,5', heard_repeats: '4E(12.25),77(8.50)' }), 'a_071e938017d1238a5e1ac5630c5b672d');
});

test('the canonical form is RFC 8785: its number samples, an integer-valued float written as an integer, and a pinned digest', () => {
  for (const [x, text] of [[333333333.33333329, '333333333.3333333'], [1e30, '1e+30'], [4.5, '4.5'], [0.002, '0.002'], [1e-27, '1e-27'], [5.0, '5'], [-0, '0'], [1e21, '1e+21']]) assert.equal(stable(x), text);
  assert.equal(stable({ b: 1, a: [2, { d: 1, c: 5.0 }] }), '{"a":[2,{"c":5,"d":1}],"b":1}');
  // Python: keys sorted, a float that is an integer written without ".0", sha256 of that text
  const rec = { observation_id: 'n_00000000000000000000000000000001', kind: 'rx', captured_at: 1768762843, position: { lat: 10.3, lon: 20.3 }, heard: [{ repeater_id: '4E', id_bytes: 1, snr_db: 5.0 }, { repeater_id: '77', id_bytes: 1, snr_db: 12.25 }], tx_power_w: 0.3, noise_floor_dbm: -103 };
  assert.equal(digest(rec), 'bbfb999e86c0df414f2634514771af902569eb5a56fc98924b3b6e962aa2d3a6');
});
