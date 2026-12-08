// The fleet receivers contract (fleet-receivers/v1): every case replayed against the reference core
// (fleet-receivers-reference.mjs), every 200 body checked against the document's schema, and the case set checked for
// the behaviours the document requires a case for. validate.mjs checks the fixtures against the schema.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import { createCore, TOKENS } from './fleet-receivers-reference.mjs';

const DIR = 'fleet-receivers/v1';

// Each must be exercised by at least one case, or the case set is incomplete.
export const REQUIRED = {
  token_absent: (s) => s.request?.service_token === 'absent' && s.expect.status === 401,
  token_wrong: (s) => s.request?.service_token === 'wrong' && s.expect.status === 401,
  token_other_operation: (s) => s.request?.service_token === 'other_operation' && s.expect.status === 401,
  not_modified: (s) => s.request?.if_none_match && s.expect.status === 304,
  stale_version: (s) => s.request?.if_none_match && s.expect.status === 200 && s.expect.version_differs_from,
  too_many: (s) => s.expect?.error === 'too_many',
  at_bound: (s) => s.expect?.fleeted_count === 10000,
  unavailable: (s) => s.expect?.error === 'core_unavailable',
  unfleeted_in_neither: (s) => s.expect?.not_in?.length > 0,
  join_other_fleet: (s, c) => c.steps.some((t) => t.act?.to === 'other' && t.act?.move) && s.expect?.fleeted,
};

const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && a.every((k) => b.includes(k));

/** Replays one case against `makeCore(world)`; returns its error messages. */
export const replayCase = (c, world, makeCore = createCore, validateBody = () => true) => {
  const errors = [];
  const core = makeCore(world);
  const captured = {};
  const keyOf = (name) => {
    const r = world.receivers[name];
    if (!r) throw new Error(`unknown receiver ${name}`);
    return r.key.toUpperCase();
  };
  c.steps.forEach((step, i) => {
    const at = `${c.name} step ${i}`;
    if (step.act) { core.act(step.act); return; }
    const req = step.request ?? {};
    const token = req.service_token ?? 'valid';
    const authorization = token === 'absent' ? undefined : `Bearer ${TOKENS[token]}`;
    const ifNoneMatch = req.if_none_match ? `"${captured[req.if_none_match]}"` : undefined;
    const r = core.handle({ authorization, ifNoneMatch });
    const e = step.expect;
    if (r.status !== e.status) { errors.push(`${at}: status ${r.status}, expected ${e.status}`); return; }
    if (e.error && r.body?.error !== e.error) errors.push(`${at}: error ${r.body?.error}, expected ${e.error}`);
    if (r.status === 304 && r.body !== null) errors.push(`${at}: a 304 has a body`);
    if (r.status !== 200) return;
    const b = r.body;
    if (!validateBody(b)) errors.push(`${at}: the body is not a FleetReceivers`);
    if (r.headers?.['cache-control'] !== 'no-store') errors.push(`${at}: Cache-Control is not no-store`);
    if (r.headers?.etag !== `"${b.version}"`) errors.push(`${at}: the ETag is not the quoted version`);
    const own = b.own.map((k) => k.toUpperCase());
    const fleeted = b.fleeted.map((k) => k.toUpperCase());
    if (!own.every((k) => fleeted.includes(k))) errors.push(`${at}: own is not a subset of fleeted`);
    if (e.own && !sameSet(own, e.own.map(keyOf))) errors.push(`${at}: own differs`);
    if (e.fleeted && !sameSet(fleeted, e.fleeted.map(keyOf))) errors.push(`${at}: fleeted differs`);
    if (e.own_count !== undefined && own.length !== e.own_count) errors.push(`${at}: own has ${own.length} keys`);
    if (e.fleeted_count !== undefined && fleeted.length !== e.fleeted_count) errors.push(`${at}: fleeted has ${fleeted.length} keys`);
    for (const n of e.not_in ?? []) if (own.includes(keyOf(n)) || fleeted.includes(keyOf(n))) errors.push(`${at}: ${n} is listed`);
    if (e.version_differs_from && b.version === captured[e.version_differs_from]) errors.push(`${at}: the version did not change`);
    if (e.capture_version) captured[e.capture_version] = b.version;
  });
  return errors;
};

export const validateFleetReceivers = ({ dir = DIR, makeCore = createCore } = {}) => {
  let failures = 0;
  let checked = 0;
  const fail = (m) => { failures++; console.error(`FAIL fleet-receivers: ${m}`); };
  const doc = parse(readFileSync(join(dir, 'openapi.yaml'), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const validateBody = ajv.compile({ $ref: 'openapi#/components/schemas/FleetReceivers' });
  const { world, cases } = JSON.parse(readFileSync(join(dir, 'cases', 'cases.json'), 'utf8'));
  for (const c of cases) {
    checked++;
    let errors;
    try { errors = replayCase(c, world, makeCore, validateBody); } catch (e) { errors = [`${c.name}: ${e.message}`]; }
    for (const m of errors) fail(m);
    if (!errors.length) console.log(`ok   fleet-receivers: ${c.name}`);
  }
  for (const [name, test] of Object.entries(REQUIRED)) {
    if (!cases.some((c) => c.steps.some((s) => s.expect && test(s, c)))) fail(`no case covers ${name}`);
  }
  return { checked, failures };
};
