// Reads reader-core/v1/cutover.yaml: which reader-core cases each capability Issue must pass against the public core.
// `node reader-core-cutover.mjs` prints them; reader-core-cutover.test.mjs checks that nothing is left out.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const read = (dir, f) => parse(readFileSync(join(dir, f), 'utf8'));

export const load = (dir) => ({
  cutover: read(dir, 'cutover.yaml'),
  operations: Object.values(read(dir, 'openapi.yaml').paths).flatMap((p) => Object.values(p).map((o) => o.operationId)),
  cases: readdirSync(join(dir, 'cases')).filter((f) => f.endsWith('.json'))
    .flatMap((f) => JSON.parse(readFileSync(join(dir, 'cases', f), 'utf8')).cases ?? []),
});

/** What is wrong with the file, one line each. `capabilities`: the names session-lookup has. */
export const problems = ({ cutover, operations, cases }, capabilities) => {
  const { order, capabilities: turnedOnBy, operations: ops, cases: exceptions } = cutover;
  const ids = new Set(cases.map((c) => c.id));
  return [
    ...capabilities.filter((c) => !(c in turnedOnBy)).map((c) => `${c}: in session-lookup, not in cutover.yaml`),
    ...Object.keys(turnedOnBy).filter((c) => !capabilities.includes(c)).map((c) => `${c}: session-lookup has no such capability`),
    ...operations.filter((o) => !(o in ops)).map((o) => `${o}: in the contract, not in cutover.yaml`),
    ...Object.keys(ops).filter((o) => !operations.includes(o)).map((o) => `${o}: in cutover.yaml, not in the contract`),
    ...Object.entries(ops).filter(([, v]) => !order.includes(v.issue)).map(([o, v]) => `${o}: Issue ${v.issue} is not in the order`),
    ...Object.entries(ops).filter(([, v]) => v.capability !== null && !capabilities.includes(v.capability))
      .map(([o, v]) => `${o}: session-lookup has no capability ${v.capability}`),
    ...Object.keys(exceptions).filter((c) => !ids.has(c)).map((c) => `${c}: there is no such case`),
    ...Object.entries(exceptions).filter(([, v]) => !order.includes(v.issue)).map(([c, v]) => `${c}: Issue ${v.issue} is not in the order`),
  ];
};

/** Issue (or `served`) -> the ids of the cases it must pass, in the order of cutover.yaml. */
export const acceptance = ({ cutover, cases }) => {
  const { order, operations: ops, cases: exceptions } = cutover;
  const issueOf = (c) => exceptions[c.id]?.issue
    ?? order[Math.max(0, ...c.steps.filter((s) => s.request).map((s) => order.indexOf(ops[s.request.operation].issue)))];
  return new Map(order.map((i) => [i, cases.filter((c) => issueOf(c) === i).map((c) => c.id).sort()]));
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const [issue, ids] of acceptance(load('reader-core/v1')))
    console.log(`${issue === 'served' ? 'Served' : `Issue ${issue}`}, ${ids.length} cases: ${ids.join(', ')}\n`);
}
