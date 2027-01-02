// Compares what a running Backend answers to one signed-in user with the Reader API and observation contracts. It only
// reads: every request is a GET. It prints the operation, the status, and for an answer that breaks its schema the place
// and the rule, never a value, so the output can be posted. Members the contract does not name are allowed by it: no fault.
//
//   READER_BASE_URL=https://reader.example.test READER_COOKIE='name=value' node live-read-check.mjs
//
// The cookie is the whole Cookie header of a browser session. Exit 0: every answer fits; 1: some do not; 2: not started.
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';

const HERE = dirname(fileURLToPath(import.meta.url));
const MISSING = 'live-read-check-no-such-id';

const contract = (name) => {
  const doc = parse(readFileSync(join(HERE, name, 'v1/openapi.yaml'), 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: name, components: doc.components });
  const resolve = (o) => (o?.$ref ? resolve(o.$ref.slice(2).split('/').reduce((d, k) => d[k], doc)) : o);
  const ops = {};
  for (const [path, item] of Object.entries(doc.paths)) {
    if (!item.get) continue;
    const required = [...(item.parameters ?? []), ...(item.get.parameters ?? [])].map(resolve).filter((q) => q.required && q.in === 'query').map((q) => q.name);
    ops[item.get.operationId] = { path: doc.servers[0].url + path, responses: item.get.responses, required };
  }
  return { ajv, ops, name, resolve, members: memberNames(doc.components.schemas) };
};

/** Every member name the contract's schemas use. Any other key in an answer is data, so it is printed as `*`. */
const memberNames = (node, into = new Set()) => {
  if (Array.isArray(node)) for (const n of node) memberNames(n, into);
  else if (node && typeof node === 'object') {
    for (const k of Object.keys(node.properties ?? {})) into.add(k);
    for (const v of Object.values(node)) memberNames(v, into);
  }
  return into;
};

/** The places where a body breaks its schema: list positions and keys that are data as `*`, no values, each once. */
const faults = (c, operation, status, body) => {
  const declared = c.resolve(c.ops[operation].responses[status]);
  if (!declared) return ['the contract does not declare this status'];
  const schema = declared.content?.['application/json']?.schema;
  if (!schema) return [];
  if (body === undefined) return ['the body is not JSON'];
  const ok = c.ajv.compile(JSON.parse(JSON.stringify(schema).replaceAll('"#/', `"${c.name}#/`)));
  if (ok(body)) return [];
  return [...new Set(ok.errors.map((e) => {
    const member = e.params.additionalProperty ?? e.params.missingProperty;
    const named = (k) => (c.members.has(k) ? k : '*');
    return `${e.instancePath.split('/').map((k) => (k ? named(k) : k)).join('/') || '/'} ${e.keyword}${member ? ` ${named(member)}` : ''}`;
  }))];
};

/** The session cookie goes only over https, or to this machine. */
export const safeBase = (base) => {
  const url = URL.canParse(base) ? new URL(base) : null;
  return url?.protocol === 'https:' || (url?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
};

/** Runs the reads and returns one row per request: {operation, note, status, faults}. */
export async function check({ base, cookie, fetch: get = fetch }) {
  if (!safeBase(base)) throw new Error('the base URL is not https: the session cookie would be readable on the way');
  const api = contract('reader-api');
  const observations = contract('observations');
  const rows = [];
  const read = async (c, operation, { params = {}, query = {}, signedIn = true, expect, note = '' } = {}) => {
    const missing = c.ops[operation].required.filter((q) => !(q in query)); // a refusal would then be this script's fault
    if (missing.length) throw new Error(`${operation} needs ${missing.join(', ')}`);
    const path = c.ops[operation].path.replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(params[k]));
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    const r = await get(url, { headers: signedIn ? { Cookie: cookie } : {}, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    const body = await r.json().catch(() => undefined);
    const found = faults(c, operation, String(r.status), body);
    if (expect && r.status !== expect) found.unshift(`the contract answers ${expect} here`);
    rows.push({ operation, note, status: r.status, faults: found });
    return r.status === 200 ? body : undefined;
  };
  const first = (list) => list?.items?.[0]?.id;

  await read(api, 'getHealth', { signedIn: false });
  await read(api, 'getSession', { signedIn: false, expect: 401, note: 'without a session' });
  const session = await read(api, 'getSession');
  if (!session) return rows; // nothing below can be judged without a session
  await read(api, 'listDevices', { query: { limit: 5 } });
  const identities = await read(api, 'listIdentities');
  const conversation = first(await read(api, 'listConversations', { query: { limit: 5 } }));
  if (conversation) {
    await read(api, 'getConversation', { params: { conversation_id: conversation } });
    await read(api, 'listMessages', { params: { conversation_id: conversation }, query: { limit: 20 } });
  }
  await read(api, 'getConversation', { params: { conversation_id: MISSING }, expect: 404, note: 'an unknown id' });
  const contact = first(await read(api, 'listContacts', { query: { limit: 20 } }));
  await read(api, 'listChannels');
  // A capability the session does not report as available: its routes answer 404.
  const gated = (name) => ({ expect: session.capabilities?.[name] === 'available' ? 200 : 404, note: `${name}: ${session.capabilities?.[name] ?? 'not reported'}` });
  const identity = first(identities);
  if (identity && contact) {
    await read(api, 'getSendOptions', { query: { identity_id: identity, target_kind: 'contact', target_id: contact }, ...gated('send_extensions') });
  }
  await read(api, 'listChannelCatalogue', gated('contact_channel_writes'));
  for (const op of ['getPushKey', 'listPushSubscriptions', 'getPushPreferences']) await read(api, op, gated('web_push'));
  await read(api, 'listAssignmentOffers', gated('assignment_offers'));
  await read(api, 'listCoverageSources', gated('coverage_sources'));
  await read(api, 'listLeaseKeys');
  if (session.capabilities?.observations === 'available') {
    await read(observations, 'listObservers', { query: { scope: 'self', limit: 5 } });
    await read(observations, 'getObservationSnapshot', { query: { scope: 'self', limit: 20 } });
  }
  return rows;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { READER_BASE_URL: base, READER_COOKIE: cookie } = process.env;
  if (!base || !cookie) {
    console.error('set READER_BASE_URL and READER_COOKIE');
    process.exit(2);
  }
  const rows = await check({ base, cookie });
  for (const r of rows) {
    console.log(`${r.faults.length ? 'differs' : 'ok     '} ${r.operation}${r.note ? ` (${r.note})` : ''}: ${r.status}`);
    for (const f of r.faults) console.log(`          ${f}`);
  }
  const bad = rows.filter((r) => r.faults.length).length;
  console.log(`\n${rows.length} reads, ${bad} differ from the contract${rows.at(-1).operation === 'getSession' ? '; stopped: no session' : ''}`);
  process.exit(bad ? 1 : 0);
}
