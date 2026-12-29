// Validates the fleet receivers contract's cases (fleet-receivers/v1/cases/cases.json) without running a core: each case
// is one a core can replay and proves something (known tokens, acts, fleets and receivers; a version only after the step
// that captured it; a status and an error the document declares; `own` inside `fleeted`; an assertion at the end), and
// the set covers the behaviours the document requires a case for. The cases are replayed against the public core
// (core/tests/test_fleet_receivers_cases.py). validate.mjs checks the fixtures against the schema.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

const DIR = 'fleet-receivers/v1';
const TOKENS = ['valid', 'absent', 'wrong', 'other_operation'];

// Each must be exercised by at least one case, or the case set is incomplete.
export const REQUIRED = {
  token_absent: (s) => s.request?.service_token === 'absent' && s.expect.status === 401,
  token_wrong: (s) => s.request?.service_token === 'wrong' && s.expect.status === 401,
  token_other_operation: (s) => s.request?.service_token === 'other_operation' && s.expect.status === 401,
  token_before_availability: (s, c) => s.expect.status === 401 && c.steps.some((t) => t.act?.unavailable === true),
  not_modified: (s) => s.request?.if_none_match && s.expect.status === 304,
  stale_version: (s) => s.request?.if_none_match && s.expect.status === 200 && s.expect.version_differs_from,
  version_follows_own: (s, c) => s.expect.version_differs_from && c.steps.some((t) => t.act?.transfer),
  too_many: (s) => s.expect?.error === 'too_many',
  at_bound: (s) => s.expect?.fleeted_count === 10000,
  unavailable: (s) => s.expect?.error === 'core_unavailable',
  unfleeted_in_neither: (s) => s.expect?.not_in?.length > 0,
  join_other_fleet: (s, c) => c.steps.some((t) => t.act?.to === 'other' && t.act?.move) && s.expect?.fleeted,
};

/** What is wrong with one case of `world`, as messages. */
export const caseProblems = (c, world, { statuses, errorCodes }) => {
  const out = [];
  const captured = new Set();
  const fleet = (name) => name in world.fleets;
  const receiver = (name) => name in world.receivers;
  const actOk = (a) => {
    if ('move' in a) return receiver(a.move) && (a.to === null || fleet(a.to));
    if ('transfer' in a) return fleet(a.transfer) && (a.to === world.owner || Object.values(world.fleets).some((f) => f.owner === a.to));
    if ('generate' in a) return Number.isInteger(a.generate) && a.generate > 0 && fleet(a.to);
    return typeof a.unavailable === 'boolean';
  };
  c.steps.forEach((s, i) => {
    const at = `${c.name} step ${i}`;
    if (s.act) { if (!actOk(s.act)) out.push(`${at}: an act no core can make: ${JSON.stringify(s.act)}`); return; }
    const e = s.expect;
    if (!s.request || !e) { out.push(`${at}: neither an act nor a request with an expectation`); return; }
    if (!TOKENS.includes(s.request.service_token ?? 'valid')) out.push(`${at}: unknown service_token ${s.request.service_token}`);
    for (const v of [s.request.if_none_match, e.version_differs_from]) if (v !== undefined && !captured.has(v)) out.push(`${at}: the version ${v} was not captured before`);
    if (!statuses.includes(e.status)) out.push(`${at}: the document declares no ${e.status}`);
    if (e.error !== undefined && !errorCodes.includes(e.error)) out.push(`${at}: the document has no error ${e.error}`);
    if ((e.status === 401 || e.status === 503) !== (e.error !== undefined)) out.push(`${at}: an error is expected with 401 and 503, and only then`);
    for (const n of [...(e.own ?? []), ...(e.fleeted ?? []), ...(e.not_in ?? [])]) if (!receiver(n)) out.push(`${at}: unknown receiver ${n}`);
    if (e.own && e.fleeted && !e.own.every((n) => e.fleeted.includes(n))) out.push(`${at}: own is not a subset of fleeted`);
    if (e.capture_version) captured.add(e.capture_version);
  });
  if (!c.steps.at(-1)?.expect) out.push(`${c.name}: the case does not end on an assertion`);
  return out;
};

export const validateFleetReceivers = ({ dir = DIR } = {}) => {
  let failures = 0;
  let checked = 0;
  const fail = (m) => { failures++; console.error(`FAIL fleet-receivers: ${m}`); };
  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  const declared = {
    statuses: Object.keys(doc.paths['/fleet-receivers'].get.responses).map(Number),
    errorCodes: doc.components.schemas.Error.properties.error.enum,
  };
  const { world, cases } = JSON.parse(readFileSync(join(dir, 'cases', 'cases.json'), 'utf8'));
  const names = new Set();
  for (const c of cases) {
    checked++;
    const problems = caseProblems(c, world, declared);
    if (names.has(c.name)) problems.push(`${c.name}: the name is used twice`);
    names.add(c.name);
    for (const m of problems) fail(m);
    if (!problems.length) console.log(`ok   fleet-receivers: ${c.name}`);
  }
  for (const [name, test] of Object.entries(REQUIRED)) {
    if (!cases.some((c) => c.steps.some((s) => s.expect && test(s, c)))) fail(`no case covers ${name}`);
  }
  return { checked, failures };
};
