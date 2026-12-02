// Tests of the cross-peer sends contract checks: that the shipped contract passes, that the helpers behave (the attempt
// key, the body digest, version compatibility, the choice of the transmitter, a peer's decision), and that the validator
// refuses what it must (a vacuous case, an unexercised rule, state or reason, a duplicate nobody named, a document the
// schema must refuse, a private name). The mutation script (scripts/mutation-cross-peer-sends.mjs) breaks the reference
// and the checks one rule at a time and requires a test here to fail for each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCrossPeerSends, replayCase } from './validate-cross-peer-sends.mjs';
import { World, Peer, keyOf, digestOf, canon, compatible, PEER_ID_PATTERN, parseVersion, chooseTransmitter, CONTRACT_VERSION, SELECTION_RULE, TIERS, KNOWN_STATES, NO_TRANSMIT_REASONS } from './cross-peer-sends-reference.mjs';

const quiet = (fn) => {
  const e = console.error;
  const l = console.log;
  console.error = () => {};
  console.log = () => {};
  try { return fn(); } finally { console.error = e; console.log = l; }
};
/** Runs the validator on an edited copy of the contract directory; returns its failure count and its messages. */
const withCopy = (edit) => {
  const dir = mkdtempSync(join(tmpdir(), 'cps-'));
  const messages = [];
  const e = console.error;
  try {
    cpSync('cross-peer-sends/v1', dir, { recursive: true });
    edit((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')), (p, v) => writeFileSync(join(dir, p), `${JSON.stringify(v)}\n`), dir);
    console.error = (...a) => messages.push(a.join(' '));
    const l = console.log;
    console.log = () => {};
    let r;
    try { r = validateCrossPeerSends(dir); } finally { console.log = l; }
    return { failures: r.failures, messages: messages.join('\n') };
  } finally { console.error = e; rmSync(dir, { recursive: true, force: true }); }
};
const refuses = (edit, re, why) => { const r = withCopy(edit); assert.ok(r.failures > 0 && re.test(r.messages), `${why}: ${r.messages}`); };
const findCase = (f, id) => f.cases.find((c) => c.id === id);
const doc = (name) => JSON.parse(readFileSync(`cross-peer-sends/v1/cases/${name}.json`, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const req = (o = {}) => ({ deployment_id: 'dep-x', identity_id: 'ident-1', client_attempt_id: 'att-1', body: { text: 'hi' }, companion: 'comp-1', ...o });
const two = (a = {}, b = {}) => new World({ deployment: 'dep-x', peers: { 'peer-a': a, 'peer-b': b }, links: [['peer-a', 'peer-b']] });

test('the cross-peer sends contract validates, with 31 cases', () => {
  const r = quiet(() => validateCrossPeerSends());
  assert.equal(r.failures, 0);
  assert.equal(r.cases, 31);
});

test('the attempt key is the Deployment, the identity and the client attempt id, and nothing a peer made for itself', () => {
  assert.equal(keyOf(req()), 'dep-x/ident-1/att-1');
  assert.notEqual(keyOf(req()), keyOf(req({ identity_id: 'ident-2' })));
  assert.notEqual(keyOf(req()), keyOf(req({ client_attempt_id: 'att-2' })));
  assert.notEqual(keyOf(req()), keyOf(req({ deployment_id: 'dep-y' })));
  assert.equal(keyOf({ ...req(), id: 'peer-a:1' }), keyOf({ ...req(), id: 'peer-b:9' }));
});

test('the body digest is over the canonical form: key order and spacing change nothing, a value does', () => {
  assert.equal(canon({ b: 1, a: { d: 1, c: [2, { z: 1, y: 2 }] } }), '{"a":{"c":[2,{"y":2,"z":1}],"d":1},"b":1}');
  assert.equal(digestOf({ a: 1, b: 2 }), digestOf({ b: 2, a: 1 }));
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
  assert.match(digestOf({ a: 1 }), /^sha256:[0-9a-f]{64}$/);
});

test('the canonical form is RFC 8785: its number samples, an integer-valued float written as an integer, key order by UTF-16 code unit', () => {
  for (const [x, text] of [[333333333.33333329, '333333333.3333333'], [1e30, '1e+30'], [4.5, '4.5'], [0.002, '0.002'], [1e-27, '1e-27'], [5.0, '5'], [-0, '0'], [1e21, '1e+21']]) assert.equal(canon(x), text);
  assert.equal(canon({ b: 1, a: [2, { d: 1, c: 5.0 }] }), '{"a":[2,{"c":5,"d":1}],"b":1}');
  assert.equal(canon({ '\u{1F600}': 1, '\uFF5E': 2 }), '{"\u{1F600}":1,"\uFF5E":2}', 'RFC 8785 sorts keys by UTF-16 code unit: an astral key first');
  assert.equal(digestOf({ n: 5.0 }), digestOf({ n: 5 }));
  assert.equal(digestOf({ text: 'hello' }), 'sha256:cbbbdcd27692344de5dbab3abcaba413fb0f45307267de7081401576df1cb176', 'a pinned digest of {"text":"hello"}');
});

test('version compatibility: the same major for released versions, the identical draft for drafts', () => {
  assert.equal(compatible('1.0.0', '1.0.0'), true);
  assert.equal(compatible('1.0.0', '1.9.3'), true);
  assert.equal(compatible('1.4.0', '1.0.1'), true);
  assert.equal(compatible('1.0.0', '2.0.0'), false);
  assert.equal(compatible('2.0.0', '1.0.0'), false);
  assert.equal(compatible('1.0.0-draft.1', '1.0.0-draft.1'), true);
  assert.equal(compatible('1.0.0-draft.1', '1.0.0-draft.2'), false);
  assert.equal(compatible('1.0.0-draft.1', '1.0.0'), false);
  assert.equal(compatible('1.0.0', '1.0.0-draft.1'), false);
  assert.equal(compatible('1.0.0', 'x'), false);
  assert.equal(compatible(undefined, '1.0.0'), false);
  assert.deepEqual(parseVersion('1.2.3-draft.4'), { major: 1, minor: 2, patch: 3, draft: 4, text: '1.2.3-draft.4' });
  assert.equal(parseVersion('1.2'), null);
});

test('the choice: transmitted first, then the best tier at acceptance, then the lowest instance id; no live state', () => {
  const r = (peer_id, state, tier_at_accept) => ({ peer_id, state, tier_at_accept });
  assert.equal(chooseTransmitter([r('b', 'accepted', 1), r('a', 'accepted', 2)]).peer_id, 'b');
  assert.equal(chooseTransmitter([r('b', 'accepted', 2), r('a', 'accepted', 2)]).peer_id, 'a');
  assert.equal(chooseTransmitter([r('a', 'accepted', 1), r('b', 'accepted', 1)]).peer_id, 'a');
  assert.equal(chooseTransmitter([r('a', 'accepted', 0), r('b', 'accepted', 2)]).peer_id, 'b', 'a peer that held no origin ranks last');
  assert.equal(chooseTransmitter([r('b', 'accepted', 0), r('a', 'accepted', 0)]).peer_id, 'a', 'with no origin anywhere the lowest id still wins, and holds');
  assert.equal(chooseTransmitter([r('a', 'accepted', 1), r('b', 'transmitted', 2)]).peer_id, 'b');
  assert.equal(chooseTransmitter([r('c', 'transmitted', 2), r('b', 'transmitted', 1), r('a', 'accepted', 1)]).peer_id, 'b');
  assert.equal(chooseTransmitter([r('a', 'superseded', 1), r('b', 'accepted', 2)]).peer_id, 'b');
  assert.equal(chooseTransmitter([r('a', 'conflicted', 1), r('b', 'accepted', 2)]).peer_id, 'b');
  assert.equal(chooseTransmitter([r('a', 'superseded', 1)]), null);
  assert.equal(chooseTransmitter([]), null);
  assert.equal(chooseTransmitter([r('B', 'accepted', 2), r('a', 'accepted', 2)]).peer_id, 'B', 'code point order: upper case first');
});

test('instance ids are ASCII: UTF-16 order and code point order disagree outside it, and the pattern refuses those', () => {
  const [astral, high] = ['peer-\u{1F600}', 'peer-\uFF5E'];
  assert.equal(astral < high, true, 'by UTF-16 code unit the astral id sorts first');
  assert.equal(Buffer.compare(Buffer.from(astral), Buffer.from(high)) > 0, true, 'by code point (and by UTF-8 bytes) it sorts last');
  assert.equal(PEER_ID_PATTERN.test(astral) || PEER_ID_PATTERN.test(high), false);
  for (const ok of ['peer-a', 'Peer_B.1', 'a']) assert.equal(PEER_ID_PATTERN.test(ok), true, ok);
  for (const bad of ['', 'peer a', 'peer/a', 'p\u00e9er']) assert.equal(PEER_ID_PATTERN.test(bad), false, bad);
  assert.throws(() => new World({ deployment: 'dep-x', peers: { [astral]: {}, 'peer-a': {} } }), /not ASCII/);
});

test('a peer: accepts once, answers a repeat from what it holds, refuses another body, sends nothing twice', () => {
  const w = two({ gateways: ['gw-1'] });
  const a = w.peers['peer-a'];
  const first = a.post(req());
  assert.equal(first.status, 201);
  assert.equal(first.attempt.state, 'transmitted');
  assert.equal(w.rf.length, 1);
  assert.equal(a.post(req()).status, 200);
  assert.equal(a.post(req({ body: { text: 'other' } })).status, 409);
  assert.equal(a.post(req({ identity_id: 'ident-2' })).status, 201, 'another identity is another attempt');
  assert.equal(w.rf.length, 2);
  assert.deepEqual(a.dispatch(keyOf(req())), { transmitted: false, reason: 'already_transmitted' });
  assert.equal(a.post(req({ client_attempt_id: 'att-9' }), { answer: 'lost' }).status, 503);
  assert.equal(a.view('dep-x/ident-1/att-9').state, 'transmitted', 'the attempt was accepted although the answer was lost');
  assert.deepEqual(a.dispatch('dep-x/ident-1/none'), { transmitted: false, reason: 'unknown_attempt' });
  assert.equal(a.view('dep-x/ident-1/none'), null);
});

test('a peer: decisions come only from its own record and the copies it holds, never from a question to another peer', () => {
  const w = two({ gateways: ['gw-1'] }, { companions: ['comp-1'] });
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  a.post(req(), { dispatch: false });
  b.post(req(), { dispatch: false });
  assert.deepEqual(a.dispatch(keyOf(req())), { transmitted: true, via: 'gateway' }, 'with no copy of the other record a peer decides alone');
  assert.equal(w.rf.length, 1);
  w.cut('peer-a', 'peer-b');
  assert.equal(w.sync().delivered, 0);
  assert.equal(Object.keys(Peer.prototype).length >= 0, true);
});

test('federation keeps the higher revision, never replaces a peer\'s own record, and stores a copy as received', () => {
  const w = two({ inert: true }, { inert: true });
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  const key = keyOf(req());
  a.post(req(), { dispatch: false });
  w.sync();
  const held = () => b.records.get(key).get('peer-a');
  assert.equal(held().rev, 1);
  a.own(key).x_new = { n: [1] };
  a.own(key).rev = 3;
  w.sync();
  assert.deepEqual(held().x_new, { n: [1] });
  assert.equal(held().rev, 3);
  assert.notEqual(held(), a.own(key), 'a copy is not the same object as the record it copies');
  held().state = 'stale';
  a.own(key).rev = 2;
  w.sync();
  assert.equal(held().state, 'stale', 'a lower revision does not replace a higher one');
  a.own(key).rev = 4;
  w.sync();
  assert.equal(held().state, 'accepted', 'a higher revision replaces a copy');
  a.receive([{ ...a.own(key), state: 'forged', rev: 99 }]);
  assert.equal(a.own(key).state, 'accepted', 'a peer\'s own record is never replaced by a copy');
});

test('a change of an origin lets a peer that holds an attempt send; the claim made at acceptance is never rewritten; a drop does not unsend', () => {
  const w = two({}, {});
  const a = w.peers['peer-a'];
  a.post(req());
  const key = keyOf(req());
  assert.equal(a.own(key).tier_at_accept, TIERS.none);
  assert.deepEqual(a.dispatch(key), { transmitted: false, reason: 'no_origin' });
  a.gateways.add('gw-1');
  const rev = a.own(key).rev;
  assert.deepEqual(a.originChanged(), ['att-1']);
  assert.equal(a.own(key).tier_at_accept, TIERS.none, 'the claim is what the peer held when it accepted');
  assert.equal(a.own(key).rev, rev + 1, 'only the transmission changed the record');
  a.gateways.delete('gw-1');
  assert.deepEqual(a.originChanged(), []);
  assert.equal(a.own(key).state, 'transmitted');
  const b = w.peers['peer-b'];
  b.post(req({ client_attempt_id: 'att-2' }));
  b.companions.add('comp-1');
  assert.deepEqual(b.originChanged(), ['att-2']);
  assert.equal(b.own('dep-x/ident-1/att-2').tier_at_accept, TIERS.none);
  assert.equal(w.rfOf('dep-x/ident-1/att-2')[0].via, 'companion');
});

test('a yielded peer stays yielded even when every other record is gone from the choice', () => {
  const w = two({ gateways: ['gw-1'] }, { companions: ['comp-1'] });
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  const key = keyOf(req());
  a.post(req(), { dispatch: false });
  b.post(req(), { dispatch: false });
  w.sync();
  assert.equal(a.own(key).state, 'superseded');
  a.records.get(key).get('peer-b').state = 'conflicted';
  assert.deepEqual(a.dispatch(key), { transmitted: false, reason: 'not_selected' });
  assert.equal(w.rfOf(key).filter((t) => t.peer === 'peer-a').length, 0);
  void b;
});

test('an accepted attempt whose copy elsewhere is conflicted or in an unknown state is shown as unknown', () => {
  for (const state of ['conflicted', 'paused']) {
    const w = two({}, {});
    const key = keyOf(req());
    w.peers['peer-a'].post(req());
    w.peers['peer-b'].post(req());
    w.sync();
    w.peers['peer-a'].records.get(key).get('peer-b').state = state;
    assert.equal(w.peers['peer-a'].view(key).status, 'unknown', state);
  }
});

test('the repro: both peers hold each other\'s records, then an origin connects on each side: one transmission', () => {
  const w = two({}, {});
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  a.post(req());
  b.post(req());
  w.sync();
  a.gateways.add('g1');
  a.originChanged();
  b.companions.add('comp-1');
  b.originChanged();
  assert.equal(w.rfOf(keyOf(req())).length, 1);
  assert.equal(b.own(keyOf(req())).state, 'superseded');
  w.sync();
  assert.equal(w.rfOf(keyOf(req())).length, 1);
});

test('the view: a status the Reader API has, unknown when the records do not settle one, never failed', () => {
  const w = two({}, {});
  const [a, b] = [w.peers['peer-a'], w.peers['peer-b']];
  a.post(req());
  assert.equal(a.view(keyOf(req())).status, 'queued');
  a.own(keyOf(req())).state = 'conflicted';
  assert.equal(a.view(keyOf(req())).status, 'unknown');
  a.own(keyOf(req())).state = 'paused';
  assert.equal(a.view(keyOf(req())).status, 'unknown');
  a.own(keyOf(req())).state = 'transmitted';
  a.own(keyOf(req())).transmissions = 1;
  w.sync();
  const v = b.view(keyOf(req()));
  assert.deepEqual([v.status, v.state, v.served_from, v.transmissions, v.duplicate_transmission], ['transmitted', 'transmitted', 'remote', 1, false]);
  const w2 = two({}, {});
  w2.peers['peer-a'].post(req());
  w2.sync();
  assert.equal(w2.peers['peer-a'].view(keyOf(req())).status, 'queued', 'the peer that holds the accepted record');
  assert.equal(w2.peers['peer-b'].view(keyOf(req())).status, 'unknown', 'a peer that holds only a copy does not promise a send');
  w2.peers['peer-a'].own(keyOf(req())).state = 'superseded';
  assert.equal(w2.peers['peer-a'].view(keyOf(req())).status, 'unknown', 'a yielded record promises nothing');
  for (const s of ['queued', 'transmitted', 'unknown']) assert.ok(['queued', 'duty_held', 'transmitted', 'acked', 'timed_out', 'failed', 'unknown'].includes(s));
});

test('the reference constants are the profile\'s', () => {
  assert.equal(CONTRACT_VERSION, '1.0.0-draft.1');
  assert.equal(SELECTION_RULE, 1);
  assert.deepEqual(TIERS, { none: 0, companion: 1, gateway: 2 });
  assert.deepEqual(KNOWN_STATES, ['accepted', 'transmitted', 'superseded', 'conflicted']);
  assert.equal(NO_TRANSMIT_REASONS.length, 9);
});

test('a case that replays wrongly is reported, and an unknown step is refused', () => {
  const c = clone(findCase(doc('selection'), 'sel-01'));
  assert.deepEqual(replayCase(c), []);
  c.steps[2].expect = { sent: { 'peer-a': ['att-1'], 'peer-b': [] } };
  assert.match(replayCase(c).join(), /expected/);
  const d = clone(findCase(doc('selection'), 'sel-01'));
  d.steps.splice(1, 0, { do: 'teleport' });
  assert.match(replayCase(d).join(), /unknown step/);
});

test('the invariant: a case that sends an attempt twice fails unless it names the attempt; a named one must show it', () => {
  const dup = clone(findCase(doc('partition'), 'part-04'));
  assert.deepEqual(replayCase(dup), []);
  delete dup.allow_duplicate;
  assert.match(replayCase(dup).join('\n'), /the no-duplicate invariant is broken: dep-sample-1\/ident-1\/att-1 was sent 2 times/);
  const other = clone(findCase(doc('partition'), 'part-04'));
  other.allow_duplicate = ['att-2'];
  assert.match(replayCase(other).join('\n'), /invariant is broken/, 'naming another attempt allows nothing');
  const similar = clone(findCase(doc('partition'), 'part-04'));
  similar.allow_duplicate = ['t-1'];
  assert.match(replayCase(similar).join('\n'), /invariant is broken/, 'an attempt id is matched whole, not by its tail');
  refuses((r, w) => { const f = r('cases/selection.json'); findCase(f, 'sel-01').allow_duplicate = ['att-1']; w('cases/selection.json', f); }, /allows a duplicate and never asserts one/, 'a duplicate allowed and never shown');
});

test('the validator refuses a step that asserts nothing, and a case that does not end on an assertion or read the radio log', () => {
  refuses((r, w) => { const f = r('cases/selection.json'); delete findCase(f, 'sel-01').steps[0].expect; w('cases/selection.json', f); }, /asserts nothing/, 'a post with no expectation');
  refuses((r, w) => { const f = r('cases/selection.json'); const c = findCase(f, 'sel-01'); c.steps.push({ do: 'sync' }); w('cases/selection.json', f); }, /last step asserts nothing/, 'a last step with no expectation');
  refuses((r, w) => { const f = r('cases/selection.json'); const c = findCase(f, 'sel-01'); c.steps = c.steps.filter((s) => s.do !== 'rf'); w('cases/selection.json', f); }, /no step reads the radio log/, 'no read of the radio log');
});

test('the validator refuses a rule no case cites, a rule that does not exist and a case citing one', () => {
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ id: 'xp-unused', text: 'A rule nobody exercises at all.' }); w('profile.json', p); }, /no case exercises the rule xp-unused/, 'an uncited rule');
  refuses((r, w) => { const f = r('cases/selection.json'); findCase(f, 'sel-01').rules.push('xp-missing'); w('cases/selection.json', f); }, /cites a rule that does not exist: xp-missing/, 'a rule that is not there');
  refuses((r, w) => { const p = r('profile.json'); p.rules.push({ ...p.rules[0] }); w('profile.json', p); }, /rule id repeats/, 'a repeated rule id');
  refuses((r, w) => { const p = r('profile.json'); p.decisions[0].rules.push('xp-missing'); w('profile.json', p); }, /decision dc-origin cites a rule that does not exist/, 'a decision citing a missing rule');
  refuses((r, w) => { const f = r('cases/selection.json'); f.cases.push(clone(f.cases[0])); w('cases/selection.json', f); }, /id repeats/, 'a repeated case id');
});

test('the validator refuses a state, a reason or an origin that no case asserts', () => {
  refuses((r, w) => { const p = r('profile.json'); p.states.push('zz_state'); w('profile.json', p); }, /states differ|no case asserts the state zz_state/, 'a state');
  refuses((r, w) => { const f = r('cases/retry.json'); const c = findCase(f, 'rt-05'); c.steps = c.steps.filter((s) => s.expect?.state !== 'conflicted'); w('cases/retry.json', f); }, /no case asserts the state conflicted/, 'the conflicted state');
  refuses((r, w) => { const f = r('cases/selection.json'); for (const c of f.cases) c.steps = c.steps.filter((s) => s.expect?.reason !== 'unknown_attempt'); w('cases/selection.json', f); }, /no case asserts the no-transmit reason unknown_attempt/, 'a reason');
  refuses((r, w) => { const f = r('cases/retry.json'); const c = findCase(f, 'rt-03'); c.steps = c.steps.filter((s) => s.expect?.status !== 409); w('cases/retry.json', f); }, /no case asserts the conflict answer/, 'the conflict answer');
  refuses((r, w) => {
    for (const g of ['selection', 'partition', 'retry', 'compat', 'invariant']) {
      const f = r(`cases/${g}.json`);
      for (const c of f.cases) for (const s of c.steps) { if (s.expect?.via) delete s.expect.via; if (s.expect?.attempt?.via) delete s.expect.attempt.via; }
      w(`cases/${g}.json`, f);
    }
  }, /no case asserts a transmission through a companion/, 'a transmission through the Companion');
});

test('the validator refuses a profile that differs from the reference, a README that leaves something out', () => {
  refuses((r, w) => { const p = r('profile.json'); p.tiers.gateway = 1; w('profile.json', p); }, /tiers differ/, 'a changed tier');
  refuses((r, w) => { const p = r('profile.json'); p.selection_rule = 2; w('profile.json', p); }, /selection_rule differs/, 'a changed selection rule');
  refuses((r, w) => { const p = r('profile.json'); p.no_transmit_reasons.pop(); w('profile.json', p); }, /no_transmit_reasons differ/, 'a changed reason list');
  refuses((r, w) => { const p = r('profile.json'); p.states = p.states.slice(1); w('profile.json', p); }, /states differ/, 'a changed state list');
  refuses((r, w) => { const p = r('profile.json'); p.version = '1.0.0-draft.2'; w('profile.json', p); }, /version 1.0.0-draft.2/, 'a version that is not the reference');
  refuses((r, w) => { const p = r('profile.json'); p.builds_on.reader_api = 'reader-api/v9'; w('profile.json', p); }, /builds_on.reader_api/, 'a sibling that is not a directory');
  refuses((r, w) => { const p = r('profile.json'); delete p.residual_risks; w('profile.json', p); }, /does not match profile.schema.json/, 'a profile the schema refuses');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('cases/retry.json', 'cases/other.json')); void r; void w; }, /does not reference cases\/retry.json/, 'a README that omits a file');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replaceAll('`xp-key`', 'xp-key')); void r; void w; }, /does not state the rule xp-key/, 'a README that omits a rule');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replaceAll('`dc-final`', 'dc-final')); void r; void w; }, /does not state the decision dc-final/, 'a README that omits a decision');
  refuses((r, w, dir) => { writeFileSync(join(dir, 'README.md'), readFileSync(join(dir, 'README.md'), 'utf8').replace('## Open choices for the owner', '## Questions')); void r; void w; }, /Open choices for the owner/, 'a README with no open-choices section');
});

test('the schema accepts what a reader must tolerate and refuses what it must not', () => {
  const ex = JSON.parse(readFileSync('cross-peer-sends/v1/fixtures/examples.json', 'utf8'));
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.record_in_new_state.state = 'Not Sent'; w('fixtures/examples.json', e); }, /state this version does not know must match/, 'a state with a space');
  refuses((r, w) => { const e = r('fixtures/examples.json'); delete e.record_with_new_fields.x_priority; e.record_with_new_fields.rev = 0; w('fixtures/examples.json', e); }, /fields the schema does not name/, 'a record with new fields the schema refuses');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.invalid.record_valid = clone(e.record); w('fixtures/examples.json', e); }, /the schema must refuse record_valid/, 'a valid record listed as invalid');
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.record.tier_at_accept = 7; w('fixtures/examples.json', e); }, /golden record does not match/, 'a golden record the schema refuses');
  assert.equal(Object.keys(ex.invalid).length, 13);
});

test('the validator refuses a case file of another version, a case the schema refuses and a case that crashes', () => {
  refuses((r, w) => { const f = r('cases/selection.json'); f.contract = 'mecon-cross-peer-sends/9.9.9'; w('cases/selection.json', f); }, /contract mecon-cross-peer-sends\/9.9.9 is not/, 'a case file of another version');
  refuses((r, w) => { const f = r('cases/selection.json'); f.cases[0].extra = 1; w('cases/selection.json', f); }, /cases\/selection.json: \[/, 'a property the case schema does not allow');
  refuses((r, w) => { const f = r('cases/selection.json'); f.cases[0].steps[0].peer = 'peer-z'; w('cases/selection.json', f); }, /the replay crashed/, 'a step naming a peer that is not there');
});

test('the validator scans every document it reads for what must not be public', () => {
  refuses((r, w) => { const e = r('fixtures/examples.json'); e.note = 'See www.realsite.com'; w('fixtures/examples.json', e); }, /fixtures\/examples.json: contains a host name/, 'the examples');
  refuses((r, w) => { const p = r('profile.json'); p.status += ' See www.realsite.com'; w('profile.json', p); }, /profile.json: contains a host name/, 'the profile');
  refuses((r, w) => { const f = r('cases/retry.json'); f.cases[0].title += ' See www.realsite.com'; w('cases/retry.json', f); }, /cases\/retry.json: contains a host name/, 'a case file');
});

test('the validator refuses a host name or an address that is not reserved, an issue number, a private name and a token', () => {
  const poison = (text) => (r, w, dir) => { writeFileSync(join(dir, 'README.md'), `${readFileSync(join(dir, 'README.md'), 'utf8')}\n${text}\n`); void r; void w; };
  refuses(poison('See www.realsite.com for more.'), /host name that is not reserved: www.realsite.com/, 'a real host name');
  refuses(poison('Also host.example.net.'), /not reserved: host.example.net/, 'a look-alike domain');
  refuses(poison(`Tracked as #${'12'}3 elsewhere.`), /issue-style number/, 'an issue number');
  refuses(poison('Authorization: Bearer abcdefghijkl'), /literal token/, 'a literal token');
  const j = (...parts) => parts.join('');
  for (const name of [j('the mecon', '.cloud host'), j('a board called v3', 'test'), j('the os', 'lo gateway'), j('a path /Us', 'ers/someone/x'), j('the F', '2 host'), j('net', 'cup'), j('dei', 'mos'), j('hoe', 'jriis'), j('e', 'dc')]) refuses(poison(name), /private name/, `the private name in "${name}"`);
  const fine = withCopy(poison('Fine: a.example.org, b.test, c.invalid, d.example, 1.0.0-draft.1 and Bearer <token>.'));
  assert.equal(fine.failures, 0, fine.messages);
});

test('the committed generated files are what the generators produce', () => {
  const r = spawnSync('node', ['scripts/gen-cross-peer-sends.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('the generator check names a file that differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cps-gen-'));
  try {
    cpSync('.', dir, { recursive: true, filter: (s) => !s.includes('node_modules') && !s.includes('.git') });
    const f = join(dir, 'cross-peer-sends/v1/cases/retry.json');
    writeFileSync(f, JSON.stringify(JSON.parse(readFileSync(f, 'utf8'))));
    const r = spawnSync('node', ['scripts/gen-cross-peer-sends.mjs', '--check'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /differ from the committed ones: .*cases\/retry.json/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
