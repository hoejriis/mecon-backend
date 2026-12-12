// Validates every fixture referenced by `externalValue` in each OpenAPI
// document against the schema of the response or request it illustrates,
// and fails on any fixture file that no operation references.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { validateHold } from './validate-hold.mjs';
import { validateObservationProcessing } from './validate-observation-processing.mjs';
import { validateObservationSubscription } from './validate-observation-subscription.mjs';
import { validateRawCapture } from './validate-raw-capture.mjs';
import { validateReaderCases } from './validate-reader-cases.mjs';
import { validateReaderCore } from './validate-reader-core.mjs';
import { validatePublicMap } from './validate-public-map.mjs';

const docs = ['reader-api/v1/openapi.yaml', 'observations/v1/openapi.yaml', 'session-lookup/v1/openapi.yaml',
  'reader-core/v1/openapi.yaml', 'public-map/v1/openapi.yaml', 'coverage-ingestion/v1/openapi.yaml',
  'fleet-receivers/v1/openapi.yaml'];
// Privacy: no observation fixture or schema may carry these fields (see the contract's description).
const FORBIDDEN_KEY = /route|path|hop|relay|hash|payload|content|text|transmitter|sender|raw|bytes/i;
const forbiddenKeys = (v, trail = '') =>
  v && typeof v === 'object'
    ? Object.entries(v).flatMap(([k, c]) => (FORBIDDEN_KEY.test(k) ? [trail + k] : []).concat(forbiddenKeys(c, `${trail}${k}.`)))
    : [];
let failures = 0;
let checked = 0;

for (const docPath of docs) {
  const base = dirname(resolve(docPath));
  const doc = parse(readFileSync(docPath, 'utf8'));
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  // Register components so $refs resolve inside Ajv.
  ajv.addSchema({ $id: 'openapi', components: doc.components });
  const fixRef = (s) =>
    JSON.parse(JSON.stringify(s).replaceAll('"#/components/', '"openapi#/components/'));

  const used = new Set();
  const visit = (node, schema) => {
    if (!node || typeof node !== 'object') return;
    if (node.$ref?.startsWith('#/components/responses/')) {
      visit(doc.components.responses[node.$ref.split('/').pop()], schema);
      return;
    }
    for (const media of Object.values(node.content ?? {})) {
      for (const ex of Object.values(media.examples ?? {})) {
        if (!ex.externalValue) continue;
        const file = join(base, ex.externalValue);
        used.add(resolve(file));
        const validate = ajv.compile(fixRef(media.schema));
        const data = JSON.parse(readFileSync(file, 'utf8'));
        checked++;
        if (!validate(data)) {
          failures++;
          console.error(`FAIL ${ex.externalValue}:`, JSON.stringify(validate.errors));
        } else {
          console.log(`ok   ${ex.externalValue}`);
        }
      }
    }
  };
  for (const item of Object.values(doc.paths)) {
    for (const op of Object.values(item)) {
      visit(op.requestBody);
      for (const r of Object.values(op.responses ?? {})) visit(r);
    }
  }
  // The lease token's payload is not a response body, so decode and check it separately.
  const issuedPath = join(base, 'fixtures/lease-issued.json');
  if (doc.components.schemas.LeasePayload) {
    const token = JSON.parse(readFileSync(issuedPath, 'utf8')).lease;
    const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
    const validate = ajv.compile(fixRef({ $ref: '#/components/schemas/LeasePayload' }));
    checked++;
    const days = (Date.parse(payload.expires_at) - Date.parse(payload.issued_at)) / 86_400_000;
    if (!validate(payload) || days > 7 || days <= 0) {
      failures++;
      console.error('FAIL lease payload:', JSON.stringify(validate.errors), `lifetime ${days} days`);
    } else {
      console.log('ok   lease payload decoded from fixtures/lease-issued.json');
    }
  }
  if (docPath.startsWith('observations/')) {
    const schemaKeys = forbiddenKeys(
      Object.fromEntries(Object.entries(doc.components.schemas).map(([k, v]) => [k, v.properties ?? {}])),
    );
    if (schemaKeys.length) {
      failures++;
      console.error('FAIL observation schema has forbidden fields:', schemaKeys.join(', '));
    }
    for (const f of readdirSync(join(base, 'fixtures')).filter((f) => f.endsWith('.json'))) {
      const bad = forbiddenKeys(JSON.parse(readFileSync(join(base, 'fixtures', f), 'utf8')));
      if (bad.length) {
        failures++;
        console.error(`FAIL ${f} has forbidden fields: ${bad.join(', ')}`);
      }
    }
    checked++;
    console.log('ok   observation schemas and fixtures carry no route/content/hash/transmitter fields');
  }
  const fixturesDir = join(base, 'fixtures');
  for (const f of readdirSync(fixturesDir).filter((f) => f.endsWith('.json'))) {
    if (!used.has(resolve(join(fixturesDir, f)))) {
      failures++;
      console.error(`FAIL fixture not referenced by any operation: ${f}`);
    }
  }
}
// The Reader API conformance cases: replayable requests and expectations, checked against the document.
const cases = validateReaderCases();
checked += cases.checked;
failures += cases.failures;
// The observation API's conformance cases, in the same format.
const obsCases = validateReaderCases('observations/v1', 'mecon-observations');
checked += obsCases.checked;
failures += obsCases.failures;
// The session lookup contract's conformance cases, in the same format.
const lookupCases = validateReaderCases('session-lookup/v1', 'mecon-session-lookup');
checked += lookupCases.checked;
failures += lookupCases.failures;
// The reader-core contract's conformance cases, in the same format, and its own rules (schemas shared with the
// Reader API identical, the caller reference and transport answers on every operation).
for (const r of [validateReaderCases('reader-core/v1', 'mecon-reader-core'), validateReaderCore()]) {
  checked += r.checked;
  failures += r.failures;
}
// The Reader API's chat send extension cases, executed against a reference Backend (identity, budget, scope, paths).
import { validateReaderChatSend } from './validate-reader-chat-send.mjs';
const chatSend = validateReaderChatSend();
checked += chatSend.checked;
failures += chatSend.failures;
// The Reader API's contact and channel write cases, executed against a reference Backend (contacts, channels, device writes).
import { validateReaderWrites } from './validate-reader-writes.mjs';
const writes = validateReaderWrites();
checked += writes.checked;
failures += writes.failures;

// The Reader API's Web Push cases, executed against a reference Backend (subscriptions, preferences, the pushes it sends).
import { validateReaderPush } from './validate-reader-push.mjs';
const push = validateReaderPush();
checked += push.checked;
failures += push.failures;

// The Reader API's device assignment offer cases, executed against a reference Backend (offers, accepts, declines, assignments).
import { validateReaderOffers } from './validate-reader-offers.mjs';
const offers = validateReaderOffers();
checked += offers.checked;
failures += offers.failures;

// The Reader API's native coverage credential cases, executed against a reference Backend (sources, credentials, consent, rotation, revocation).
import { validateReaderNative } from './validate-reader-native.mjs';
const native = validateReaderNative();
checked += native.checked;
failures += native.failures;

// The anonymous public map feed: conformance cases (with their absence and span checks) and its own rules.
const publicMap = validatePublicMap();
checked += publicMap.checked;
failures += publicMap.failures;
// The device dispatch and job lifecycle contracts: catalogue, schemas, fixtures replayed through their reference models.
import { validateDeviceDispatch } from './validate-device-dispatch.mjs';
import { validateJobLifecycle } from './validate-job-lifecycle.mjs';
for (const r of [validateDeviceDispatch(), validateJobLifecycle()]) {
  checked += r.checked;
  failures += r.failures;
}
// The WebSocket hold contract: frame schemas, fixtures A-F, rejected frames, and the README's references.
const hold = validateHold();
checked += hold.checked;
failures += hold.failures;
// The receive-only observation subscription profile, the raw capture append and observation processing: schemas,
// fixtures, their rules.
for (const r of [validateObservationSubscription(), validateRawCapture(), validateObservationProcessing()]) {
  checked += r.checked;
  failures += r.failures;
}
// The broker and Proxy contracts: profile and contract documents, the route allowlist against the OpenAPI documents
// it is drawn from, and every case replayed against the fake broker, device, Backend and Proxy.
import { validateBroker } from './validate-broker.mjs';
import { validateProxy } from './validate-proxy.mjs';
// The broker discovery and failover contract: profile, fixtures, and every case replayed against the fake selector.
import { validateBrokerDiscovery } from './validate-broker-discovery.mjs';
// The coverage ingestion contract: its OpenAPI document, the rules, and every case replayed against the fake Deployment.
import { validateCoverageIngestion } from './validate-coverage-ingestion.mjs';
// The Reader endpoint discovery and failover contract: profile, schemas, fixtures, and every case replayed against the fake client and fake Deployment.
import { validateEndpointDiscovery } from './validate-endpoint-discovery.mjs';
// The cross-peer sends contract: profile, record schema, fixtures, and every case replayed against the fake peers.
import { validateCrossPeerSends } from './validate-cross-peer-sends.mjs';
// The federation contract: profile, schemas, fixtures, and every case replayed against the fake peers.
import { validateFederation } from './validate-federation.mjs';
// The settings and fleet scopes contract: the OpenAPI document, profile, schemas, fixtures, and every case replayed against the reference model.
import { validateSettingsScopes } from './validate-settings-scopes.mjs';
// The access tokens contract: the OpenAPI document, profile, schemas, fixtures, the session lookup's draft 9, and every case replayed against the reference model.
import { validateAccessTokens } from './validate-access-tokens.mjs';
// The join and recovery contract: profile, schemas, fixtures, and every case replayed against the fake world of peers, joiners and a new host.
import { validateJoinRecovery } from './validate-join-recovery.mjs';
// The Admin API contract: the OpenAPI document, profile, schema, fixtures, and every case replayed against the reference model.
import { validateAdminApi } from './validate-admin-api.mjs';
// The Device Management API contract: the OpenAPI document, profile, schemas, fixtures, and every case replayed against the reference model.
import { validateDeviceManagement } from './validate-device-management.mjs';
// The identity custody contract: the export, sealed copy, custody and audit schemas against their examples, and the README's rules and refusals.
import { validateIdentityCustody } from './validate-identity-custody.mjs';
// The fleet receivers contract: every case replayed against the reference core, and the case set's required coverage.
import { validateFleetReceivers } from './validate-fleet-receivers.mjs';
for (const r of [validateBroker(), validateProxy(), validateBrokerDiscovery(), validateCoverageIngestion(), validateEndpointDiscovery(), validateCrossPeerSends(), validateFederation(), validateJoinRecovery(), validateSettingsScopes(), validateDeviceManagement(), validateAdminApi(), validateIdentityCustody(), validateFleetReceivers(), validateAccessTokens()]) {
  checked += r.checked;
  failures += r.failures;
}
console.log(`${checked} fixtures checked, ${failures} failures`);
process.exit(failures ? 1 : 0);
