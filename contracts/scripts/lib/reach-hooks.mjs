/**
 * Loaded before a test file (`node --import`): records which tests executed which code, in one run of the file.
 *
 * V8's precise coverage counts from the last time it was read, so reading it after each test gives that test's own counts.
 * What ran while the files were loaded, or between tests, belongs to every test. REACH_OUT names the file to write,
 * REACH_FILES (JSON) the URLs of the wanted files, REACH_CHILDREN a directory where the processes that the n-th test starts
 * leave their coverage, in n/. Only tests that run one after the other can be told apart. The top-level tests of a file do;
 * a test inside another is recorded under its own name, which the reporter's list lacks, and the reader then drops the map.
 */
import { Session } from 'node:inspector';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'node:test';

const wanted = new Set(JSON.parse(process.env.REACH_FILES));
const out = process.env.REACH_OUT;
const children = process.env.REACH_CHILDREN;
for (const k of ['REACH_OUT', 'REACH_FILES', 'REACH_CHILDREN']) delete process.env[k];
const session = new Session();
session.connect();
const post = (method, params) => {
  let answer;
  session.post(method, params, (err, r) => { if (err) throw err; answer = r; });
  return answer;
};
post('Profiler.enable');
const start = () => post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
start();
const take = () => post('Profiler.takePreciseCoverage').result.filter((e) => wanted.has(e.url))
  .map((e) => [e.url, e.functions.map((f) => f.ranges.map((r) => [r.startOffset, r.endOffset, r.count]))]);

let loaded = null;
const tests = [];
beforeEach(() => {
  process.env.NODE_V8_COVERAGE = join(children, String(tests.length)); // read by the processes this test starts, not by this one
  const before = take(); // what ran since the last test: the load of the files, or code between tests
  if (loaded === null) loaded = before;
  else loaded.push(...before.filter(([, functions]) => functions.some((ranges) => ranges.some((r) => r[2] > 0))));
  start(); // V8 does not count the calls of optimised code; a start drops that code, so the test's first call of a function counts
});
afterEach((t) => {
  tests.push([t.name, take()]);
});
process.on('exit', () => { if (loaded) writeFileSync(out, JSON.stringify({ loaded, tests })); });
