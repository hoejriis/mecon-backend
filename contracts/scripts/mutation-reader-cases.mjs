#!/usr/bin/env node
/**
 * Mutation check for the static case validator (validate-reader-cases.mjs), which checks the conformance cases of the
 * Reader API, observations, session lookup, reader-core and the public map against their OpenAPI documents. Those
 * cases have no reference model: the validator is the only thing that checks them here, so each of its rules is broken
 * once and a test in reader-cases-check.test.mjs must fail. (The `absent` and `spans` checks themselves are covered by
 * mutation-public-map.mjs, and the `observe` step also by mutation-reader-push.mjs.) The g mutants break the plumbing under
 * those rules: how the document's $refs, the case files and captures are read (Issue #242). Two pieces of plumbing have no
 * mutant because every change to them is equivalent: the case schema makes an observe name non-empty, and requires every
 * match to carry a count or an at_least of 1 or more, so the `count: 0` check's skip of the other matches cannot be observed.
 * Run from contracts/:   node scripts/mutation-reader-cases.mjs
 *
 * It runs the unmutated tests first as a control and aborts if they fail. Each mutant then breaks one rule in the
 * source (the pattern must occur exactly once), in a private copy of this directory, and runs
 * `node --test reader-cases-check.test.mjs`. A mutant counts as killed only when the run names at least one failing
 * test; a crash, a syntax error or a timeout is "inconclusive", never a kill. Several copies run at once
 * (MUTATION_WORKERS, default 4). Any survivor, inconclusive mutant or failing control makes the exit code non-zero.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoPath, selectChanged } from './lib/select-changed.mjs';
import { makeTestRunner } from './lib/run-tests.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V = 'validate-reader-cases.mjs';
const m = (id, description, ...edits) => ({ id, description, file: V, edits });

/** @type {Array<{id:string, description:string, file:string, edits:Array<[string,string]>}>} */
const MUTANTS = [
  // files
  m('f1', 'worlds.json may name another version', ["if (worldsFile.contract !== contract) fail(", "if (false) fail("]),
  m('f2', 'a directory with no case files passes', ["if (!files.length) fail('no case files in cases/');", ''] ),
  m('f3', 'a case file is not checked against cases.schema.json', ['if (!fileSchema(data)) {', 'if (false) {']),
  m('f4', 'a case file that fails its schema is checked further', ['ajv.errorsText(fileSchema.errors)}`); continue; }', 'ajv.errorsText(fileSchema.errors)}`); }']),
  m('f5', 'a case file may name another version', ['if (data.contract !== contract) fail(`cases/${f} names', 'if (false) fail(`cases/${f} names']),
  m('f6', "a case file's group may differ from its name", ['if (`${data.group}.json` !== f) fail(', 'if (false) fail(']),
  // cases
  m('c1', 'case ids may repeat', ["if (ids.has(c.id)) fail(`${where}: duplicate case id`);", '']),
  m('c2', 'ids are not remembered across cases', ['      ids.add(c.id);\n', '']),
  m('c3', 'a case id need not start with its group', ["if (data.group !== 'shared' && !c.id.startsWith(`${data.group}-`)) fail(", 'if (false) fail(']),
  m('c4', 'a case may name an unknown world', ['if (!worldsFile.worlds[c.world]) fail(', 'if (false) fail(']),
  m('c5', 'captures carry over from one case to the next', ['      const defined = new Set();\n', '']),
  m('c6', 'a failing case is counted as checked', ['if (failures === before) ok(`${dir}/${where}`);', 'ok(`${dir}/${where}`);']),
  // observe
  m('o1', 'an observe step may name an unknown observable', ["if (!o) { fail(`${at}: unknown observable ${s.observe}`); return; }", 'if (!o) return;']),
  m('o2', 'an observe step may read an observable its world does not offer', ["if (!(world?.observables ?? []).includes(s.observe)) fail(", 'if (false) fail(']),
  m('o3', 'an observe match may be at a pointer below the list', ["if (m.at !== '') fail(", 'if (false) fail(']),
  m('o4', 'an observe match may use any field', ['if (!o.fields.includes(k)) fail(', 'if (false) fail(']),
  m('o5', 'an observe count 0 needs nothing beside it', ['if (ms.some((m) => m.count === 0) && !(', 'if (false && !(']),
  m('o6', 'an observe count 0 is never paired by a total count', ['!(s.expect.count >= 1 ||', '!(false ||']),
  m('o7', 'an observe count 0 is never paired by an at_least match', ['ms.some((m) => m.at_least >= 1 || m.count >= 1))) fail(`${at}: an observe', 'ms.some((m) => m.count >= 1))) fail(`${at}: an observe']),
  m('o8', 'an observe count 0 is never paired by a count match', ['ms.some((m) => m.at_least >= 1 || m.count >= 1))) fail(`${at}: an observe', 'ms.some((m) => m.at_least >= 1))) fail(`${at}: an observe']),
  m('o9', 'an observe count 0 pairs with itself', ['ms.some((m) => m.at_least >= 1 || m.count >= 1))) fail(`${at}: an observe', 'ms.some((m) => m.at_least >= 1 || m.count >= 0))) fail(`${at}: an observe']),
  m('o10', 'an observe step may use values never captured', ["          use(s.expect, 'expect');\n          return;", '          return;']),
  // actions
  m('a1', 'a step may name an unknown action', ["if (!a) { fail(`${at}: unknown action ${s.action}`); return; }", "if (!a) return;"]),
  m('a2', 'an action may take any arguments', ['if (given !== [...a.args].sort().join(\',\')) fail(', 'if (false) fail(']),
  m('a3', 'an action may take fewer arguments', ['if (given !== [...a.args].sort().join(\',\')) fail(', "if (!given.split(',').every((g) => !g || a.args.includes(g))) fail("]),
  m('a4', 'an action may use values never captured', ['          use(s.args, s.action);\n', '']),
  m('a5', "an action's capture is not defined", ['          if (s.capture) defined.add(s.capture);\n', '']),
  m('a6', 'the action check falls through to the request checks', ["          if (s.capture) defined.add(s.capture);\n          return;", '          if (s.capture) defined.add(s.capture);']),
  // requests: operation and parameters
  m('r1', 'a request may name an unknown operation', ["if (!o) { fail(`${at}: unknown operation ${s.request.operation}`); return; }", 'if (!o) return;']),
  m('r2', 'a request may use values never captured', ["        use(s.request, 'request');\n", '']),
  m('r3', 'an expectation may use values never captured', ["        use(s.expect, 'expect');\n        // Path", '        // Path']),
  m('r4', 'path parameters are not checked', ['if (want !== got) fail(', 'if (false) fail(']),
  m('r5', 'extra path parameters are allowed', ['if (want !== got) fail(', "if (!want.split(',').every((w) => got.split(',').includes(w))) fail("]),
  m('r6', 'any query parameter is allowed', ['if (!q.includes(k)) fail(', 'if (false) fail(']),
  m('r7', 'a required query parameter may be left out', ["for (const p of params) if (p.in === 'query' && p.required && !s.request.invalid && !(p.name in (s.request.query ?? {}))) fail(", 'for (const p of params) if (false) fail(']),
  m('r8', 'an invalid request still needs its required query', ["p.required && !s.request.invalid && !(p.name in", 'p.required && !(p.name in']),
  m('r9', 'a required header may be left out', ['for (const p of hp) if (p.required && !given.includes(p.name)) fail(', 'for (const p of hp) if (false) fail(']),
  m('r10', 'any header is allowed', ['for (const h of given) if (!hp.some((p) => p.name === h)) fail(', 'for (const h of given) if (false) fail(']),
  m('r11', 'the CSRF token may be given as a header', ["const hp = params.filter((p) => p.in === 'header' && p.name !== 'X-CSRF-Token');", "const hp = params.filter((p) => p.in === 'header');\n        if (!hp.length) hp.push({ name: 'X-CSRF-Token' });"]),
  m('r12', 'the CSRF token is a required header like any other', ["const hp = params.filter((p) => p.in === 'header' && p.name !== 'X-CSRF-Token');", "const hp = params.filter((p) => p.in === 'header');"]),
  m('r13', 'csrf may be given to any operation', ['if (s.request.csrf && !hasCsrf) fail(', 'if (false) fail(']),
  m('r14', 'csrf counts as given only when valid', ['if (s.request.csrf && !hasCsrf) fail(', "if (s.request.csrf === 'valid' && !hasCsrf) fail("]),
  // requests: body
  m('b1', 'a body may be sent to an operation without one', ['if (s.request.body !== undefined && !s.request.invalid) fail(', 'if (false) fail(']),
  m('b2', 'a body to an operation without one fails even when marked invalid', ['if (s.request.body !== undefined && !s.request.invalid) fail(', 'if (s.request.body !== undefined) fail(']),
  m('b3', 'a required body may be left out', ['if (op.requestBody.required) fail(', 'if (false) fail(']),
  m('b4', 'an optional body is required', ['if (op.requestBody.required) fail(', 'if (true) fail(']),
  m('b5', 'a body marked invalid may match the schema', ['if (s.request.invalid && valid) fail(', 'if (false) fail(']),
  m('b6', 'a body that fails the schema passes', ['if (!s.request.invalid && !valid) fail(', 'if (false) fail(']),
  m('b7', 'captures are not substituted before the body is checked', ['const sample = substitute(s.request.body);', 'const sample = s.request.body;']),
  m('b9', 'a whole-capture member is not excused', ["=== PLACEHOLDER)) valid = true;", "=== PLACEHOLDER)) valid = false;"]),
  m('b10', 'a body marked invalid is excused too', ["if (!valid && !s.request.invalid && v.errors.every(", "if (!valid && v.errors.every("]),
  m('b11', 'a whole body that is a capture is excused', ["e.instancePath !== '' && at_(e.instancePath) === PLACEHOLDER", "at_(e.instancePath) === PLACEHOLDER"]),
  m('b12', 'one error at a capture excuses the others', ["v.errors.every((e) => e.instancePath", "v.errors.some((e) => e.instancePath"]),
  m('b8', 'an invalid body may expect any status', ['if (s.request.invalid && s.expect.status !== 422) fail(', 'if (false) fail(']),
  // expectation
  m('e1', 'an undeclared status passes', ["if (!r) { fail(`${at}: ${s.expect.status} is not declared for ${s.request.operation}`); return; }", 'if (!r) return;']),
  m('e2', 'the expected schema is not compared', ['if (name !== s.expect.schema) fail(', 'if (false) fail(']),
  m('e3', 'a schema name that is not a component passes', ['if (s.expect.schema && !doc.components.schemas[s.expect.schema]) fail(', 'if (false) fail(']),
  m('e4', 'a response without a body is named by its first media type', ['if (!media) return null;', "if (!media) return 'Error';"]),
  m('e5', 'an inline schema has no name', ["return media.schema?.$ref?.split('/').pop() ?? '(inline)';", "return media.schema?.$ref?.split('/').pop() ?? null;"]),
  m('e6', 'any expected header passes', ["if (!dh.includes(h.toLowerCase()) && want !== 'absent') fail(", 'if (false) fail(']),
  m('e7', 'a header expected absent must still be declared', ["if (!dh.includes(h.toLowerCase()) && want !== 'absent') fail(", 'if (!dh.includes(h.toLowerCase())) fail(']),
  m('e8', 'header names are compared case-sensitively', ["Object.keys(r?.headers ?? {}).map((h) => h.toLowerCase());", 'Object.keys(r?.headers ?? {});']),
  m('e9', 'a stream may be expected of a JSON answer', ['if (s.expect.stream && !isStream) fail(', 'if (false) fail(']),
  m('e10', 'an event stream needs no bounded expectation', ['if (isStream && !s.expect.stream) fail(', 'if (false) fail(']),
  m('e11', 'a lease check may run on any response', ["if (s.expect.lease && s.expect.schema !== 'LeaseKeyList') fail(", 'if (false) fail(']),
  m('e12', 'an ids check may read an event stream', ['if (s.expect.ids && isStream) fail(', 'if (false) fail(']),
  m('e13', 'an ids check is refused on any answer', ['if (s.expect.ids && isStream) fail(', 'if (s.expect.ids) fail(']),
  m('e14', 'absent and spans are not checked', ['if (s.expect.absent || s.expect.spans) {', 'if (false) {']),
  m('e15', 'absent and spans may read an event stream', ["if (isStream) fail(`${at}: absent and spans read a JSON body, not an event stream`);\n          else if", 'if']),
  m('e16', 'absent and spans need no response schema', ["else if (!rootSchema) fail(`${at}: absent and spans need a response schema`);\n          else {", 'else if (rootSchema) {']),
  m('e17', "the absence check's failures are dropped", ['for (const e of checkAbsent(s.expect.absent, { ...ctx, positive })) fail(`${at}: ${e}`);', 'checkAbsent(s.expect.absent, { ...ctx, positive });']),
  m('e18', "the span check's failures are dropped", ['for (const e of checkSpans(s.expect.spans, ctx)) fail(`${at}: ${e}`);', 'checkSpans(s.expect.spans, ctx);']),
  m('e19', 'a positive match does not count beside an absence', ["const positive = (s.expect.match ?? []).some((m) => m.at_least >= 1 || m.count >= 1) ||", 'const positive =']),
  m('e20', 'a body check does not count beside an absence', ['|| Object.keys(s.expect.body ?? {}).length > 0;', '|| false;']),
  // count 0 beside a positive match
  m('z1', 'a body or stream count 0 needs nothing beside it', ['if (!ms.some((o) => o.at === m.at && (o.at_least >= 1 || o.count >= 1))) fail(', 'if (false) fail(']),
  m('z2', 'a positive match anywhere pairs a count 0', ['if (!ms.some((o) => o.at === m.at && (o.at_least >= 1 || o.count >= 1))) fail(', 'if (!ms.some((o) => (o.at_least >= 1 || o.count >= 1))) fail(']),
  m('z3', 'only an at_least match pairs a count 0', ['(o.at_least >= 1 || o.count >= 1))) fail(', '(o.at_least >= 1))) fail(']),
  m('z4', 'only a count match pairs a count 0', ['(o.at_least >= 1 || o.count >= 1))) fail(', '(o.count >= 1))) fail(']),
  m('z5', 'a stream count 0 is not checked', ["['stream', s.expect.stream?.match ?? []]", "['stream', []]"]),
  m('z6', 'a body count 0 is not checked', ["[['body', s.expect.match ?? []],", "[['body', []],"]),
  m('z7', "a response's captures are not defined", ['        for (const n of Object.keys(s.capture ?? {})) defined.add(n);\n', '']),
  // coverage
  m('v1', 'an operation without a case passes', ["for (const id of Object.keys(ops)) if (!covered.has(id)) fail(", 'for (const id of Object.keys(ops)) if (false) fail(']),
  m('v2', 'the coverage line counts even when an operation has no case', ["if (Object.keys(ops).every((id) => covered.has(id))) ok(", 'if (true) ok(']),
  m('v3', 'a request does not count toward coverage', ['        covered.add(s.request.operation);\n', '']),
  // the plumbing under those rules (Issue #242): how the document, the case files and captures are read
  m('g1', 'a parameter given by $ref is not resolved', ["(p.$ref ? doc.components.parameters[p.$ref.split('/').pop()] : p)", 'p']),
  m('g2', 'a response given by $ref is not resolved', ["    if (r?.$ref) r = doc.components.responses[r.$ref.split('/').pop()];\n", '']),
  m('g3', "a request schema's component references are not rewritten for ajv", ["JSON.parse(JSON.stringify(s).replaceAll('\"#/components/', '\"openapi#/components/'))", 's']),
  m('g4', 'only the first capture in a value is substituted', ['.replace(VAR, PLACEHOLDER)', '.replace(new RegExp(VAR.source), PLACEHOLDER)']),
  m('g5', 'a capture name may hold only letters', ['const VAR = /\\$\\{([a-z][a-z0-9_]*)\\}/g;', 'const VAR = /\\$\\{([a-z]+)\\}/g;']),
  m('g6', 'only the last placeholder of a path template is a path parameter', ['[...o.path.matchAll(/\\{([^}]+)\\}/g)]', '[...o.path.matchAll(/\\{([^}]+)\\}$/g)]']),
  m('g7', 'a header or path parameter counts as a query parameter', ["params.filter((p) => p.in === 'query').map((p) => p.name)", 'params.map((p) => p.name)']),
  m('g8', 'a request body of any content type is checked as JSON', ["op.requestBody?.content?.['application/json']", 'Object.values(op.requestBody?.content ?? {})[0]']),
  m('g9', 'any response with a body is an event stream', ["Object.keys(r.content ?? {}).includes('text/event-stream')", 'Object.keys(r.content ?? {}).length > 0']),
  m('g10', 'cases.schema.json is read as a case file', [" && f !== 'cases.schema.json').sort();", ').sort();']),
  m('g11', 'worlds.json is read as a case file', [" && f !== 'worlds.json' &&", ' &&']),
  m('g12', 'a file that is not JSON is read as a case file', ["readdirSync(casesDir).filter((f) => f.endsWith('.json') && ", 'readdirSync(casesDir).filter((f) => ']),
];

// On a pull request (MUTATION_BASE set) only the mutants on changed lines run; otherwise every mutant does.
const SELECTED = selectChanged(MUTANTS, {
  fileOf: (m) => repoPath(m.file, ROOT),
  patternsOf: (m) => m.edits.map(([from]) => from),
  always: ['scripts/mutation-reader-cases.mjs', 'reader-cases-check.test.mjs'].map((p) => repoPath(p, ROOT)),
});
if (SELECTED.length === 0) { console.log('no mutants in the changed code; nothing to run'); process.exit(0); }

const WORKERS = Number(process.env.MUTATION_WORKERS ?? 4);
// MUTATION_ONLY=g,f1 runs only some mutants: a token of letters only is a prefix (g runs every g mutant), any other
// token is one exact id, within the mutants selected above. The control still runs the whole test file.
const only = (process.env.MUTATION_ONLY ?? '').split(',').map((t) => t.trim()).filter(Boolean);
const selected = only.length ? SELECTED.filter((mu) => only.some((t) => (/^[a-z]+$/.test(t) ? mu.id.replace(/\d+$/, '') === t : mu.id === t))) : SELECTED;
if (only.length && !selected.length) { console.error(`MUTATION_ONLY=${process.env.MUTATION_ONLY} selects no mutant`); process.exit(2); }

/** Runs the test file in a directory; returns the names of the tests that failed. */
const runTests = makeTestRunner('reader-cases-check.test.mjs');

// Each worker owns a copy of the contracts directory, so the real files are never edited and a killed run leaves nothing behind.
const copies = Array.from({ length: WORKERS }, (_, k) => {
  const dir = mkdtempSync(join(tmpdir(), `mut-rc-${k}-`));
  cpSync(ROOT, dir, { recursive: true, filter: (s) => !s.includes('node_modules') });
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  return dir;
});

// Every pattern must occur exactly once, checked before anything runs.
const bad = [];
for (const mu of MUTANTS) {
  let text = readFileSync(join(ROOT, mu.file), 'utf8');
  for (const [from, to] of mu.edits) {
    const n = text.split(from).length - 1;
    if (n !== 1) bad.push(`${mu.id}: pattern occurs ${n} times, not once: ${from.slice(0, 70)}`);
    else text = text.replace(from, () => to);
  }
}
if (bad.length) { console.error(bad.join('\n')); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(2); }
if (process.env.MUTATION_CHECK_ONLY) { console.log(`${MUTANTS.length} mutants, every pattern occurs once`); for (const d of copies) rmSync(d, { recursive: true, force: true }); process.exit(0); }

console.log('control: unmutated tests');
const control = await runTests(ROOT);
if (control.status !== 0 || control.named.length) {
  console.error('control failed; aborting\n', control.out.slice(-2000));
  for (const d of copies) rmSync(d, { recursive: true, force: true });
  process.exit(2);
}
console.log('control passed');

let killed = 0;
const survivors = [];
const inconclusive = [];
const lines = new Array(selected.length);
const queue = selected.map((mu, k) => [mu, k]);
const worker = async (dir) => {
  while (queue.length) {
    const [mu, k] = queue.shift();
    const path = join(dir, mu.file);
    const backup = readFileSync(join(ROOT, mu.file), 'utf8');
    let text = backup;
    for (const [from, to] of mu.edits) {
      const n = text.split(from).length - 1;
      if (n !== 1) throw new Error(`${mu.id}: pattern occurs ${n} times, not once: ${from.slice(0, 60)}`);
      text = text.replace(from, () => to);
    }
    if (text === backup) throw new Error(`${mu.id}: mutation changed nothing`);
    writeFileSync(path, text);
    const r = await runTests.mutant(dir);
    writeFileSync(path, backup);
    let line = `${mu.id}: ${mu.description}\n`;
    if (r.named.length) { killed++; line += `  killed by: ${r.named.join('; ')}`; }
    else if (r.status === 0) { survivors.push(mu.id); line += '  SURVIVED'; }
    else { inconclusive.push(mu.id); line += `  inconclusive (exit ${r.status} ${r.signal ?? ''}, no named failing test)`; }
    lines[k] = line;
  }
};
try {
  await Promise.all(copies.map(worker));
} finally {
  for (const d of copies) rmSync(d, { recursive: true, force: true });
}
console.log(lines.join('\n'));
const after = await runTests(ROOT);
console.log(`${killed} of ${selected.length} mutants killed; survivors: ${survivors.join(', ') || 'none'}; inconclusive: ${inconclusive.join(', ') || 'none'}; baseline after: ${after.status === 0 ? 'passes' : 'FAILS'}`);
process.exit(killed === selected.length && after.status === 0 ? 0 : 1);
