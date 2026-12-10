// Generates cases/*.json and cases/world.json: the replayable cases of the access tokens contract. Run by gen-access-tokens.mjs.
import { emit } from './common.mjs';
import { WORLD } from './world.mjs';
import { CONTRACT_VERSION, SESSION_LOOKUP_VERSION } from '../../access-tokens-reference.mjs';

const T0 = WORLD.now;
const DAY = 86400;
const file = (group, cases) => ({ contract: `mecon-access-tokens/${CONTRACT_VERSION}`, synthetic: true, group, cases });
const c = (id, title, rules, steps, setup) => ({ id, title, rules, ...(setup ? { setup } : {}), steps });
const e = (status, code, more = {}) => ({ status, ...(code ? { code } : {}), ...more });
const mint = (actor, body, expect, as, bearer) => ({ do: 'mint', actor, body, ...(bearer ? { bearer } : {}), ...(as ? { as } : {}), expect });
const list = (actor, expect, bearer) => ({ do: 'list', actor, ...(bearer ? { bearer } : {}), expect });
const revoke = (actor, token, expect, bearer) => ({ do: 'revoke', actor, token, ...(bearer ? { bearer } : {}), expect });
const api = (token, area, expect, o = {}) => ({ do: 'use', via: 'api', token, area, ...o, expect });
const hold = (token, device, expect) => ({ do: 'use', via: 'hold', token, device, expect });
const dfu = (token, job, expect) => ({ do: 'use', via: 'dfu', token, job, expect });
const lookup = (credential, purpose, expect, kind = 'agent_token', more = {}) => ({ do: 'lookup', credential, credential_kind: kind, purpose, origin: null, sec_fetch_site: null, ...more, expect });
const tick = (seconds) => ({ do: 'tick', seconds });
const world = (op, o = {}) => ({ do: 'world', op, ...o });
const peek = (what, expect) => ({ do: 'peek', what, expect });
const bad = (step) => ({ ...step, schema_invalid: true });

/** A secret no mint ever returned: the right form, made up. */
const UNKNOWN = `mtk_${'e'.repeat(64)}`;
const agentBody = (areas, access, more = {}) => ({ class: 'agent', label: 'ops agent', binding: { areas, access }, ...more });
const devBody = (cls, device, more = {}) => ({ class: cls, label: `${cls} for ${device}`, binding: { device_id: device }, ...more });
const ok401 = e(401, 'unauthenticated');
const READ_ALL = { devices: 'available', messaging: 'forbidden', send: 'forbidden', events: 'available', observations: 'forbidden', fleet: 'forbidden', admin: 'forbidden' };

const agent = file('agent', [
  c('agent-01', 'An Instance Admin mints an agent token without an expiry: it gets the default of 30 days, the secret once, and the record without it', ['at-agent-mint', 'at-expiry-default', 'at-secret-once', 'at-audit'], [
    mint('u-admin', agentBody(['devices', 'events'], 'read'), e(201, null, { fixture: 'mint-agent', body: { token: { id: 'tok-1', class: 'agent', binding: { areas: ['devices', 'events'], access: 'read' }, fleet_id: null, minted_by: 'u-admin', created_at: T0, expires_at: T0 + 30 * DAY, last_used_at: null, revoked_at: null, revoked_reason: null, rate_limit_per_min: 120 }, secret: `mtk_${'1'.padStart(64, '0')}` } }), 't1'),
    peek('audit', { count: 1, items: [{ action: 'token_minted', actor_id: 'u-admin', class: 'agent', token_id: 'tok-1', binding: { areas: ['devices', 'events'], access: 'read' }, expires_at: T0 + 30 * DAY }] }),
  ]),
  c('agent-02', 'An agent token above its cap of 365 days, or below the floor of 60 seconds, is refused and not clamped; the cap and the floor themselves are accepted', ['at-expiry-bounds'], [
    bad(mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 365 * DAY + 1 }), e(422, 'invalid_expiry', { fixture: 'error-invalid-expiry' }))),
    bad(mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 59 }), e(422, 'invalid_expiry'))),
    mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 365 * DAY }), e(201, null, { body: { token: { expires_at: T0 + 365 * DAY } } })),
    mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 60 }), e(201, null, { body: { token: { expires_at: T0 + 60 } } })),
    peek('audit', { count: 2 }),
  ]),
  c('agent-03', 'No token is "until revoked": an expiry of null, a fraction of a second or a string is refused', ['at-expiry-bounds'], [
    bad(mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: null }), e(422, 'invalid_expiry'))),
    bad(mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 3600.5 }), e(422, 'invalid_expiry'))),
    bad(mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 'never' }), e(422, 'invalid_expiry'))),
    list('u-admin', e(200, null, { body: { tokens: [] } })),
  ]),
  c('agent-04', 'Only an enabled Instance Admin mints an agent token: a Fleet Owner, a Device User and an outsider are refused, and no session or a disabled account is unauthenticated', ['at-agent-mint', 'at-session'], [
    mint('u-owner-a', agentBody(['devices'], 'read'), e(403, 'forbidden')),
    mint('u-user-1', agentBody(['devices'], 'read'), e(403, 'forbidden')),
    mint('u-outsider', agentBody(['devices'], 'read'), e(403, 'forbidden')),
    mint(null, agentBody(['devices'], 'read'), ok401),
    mint('u-gone', agentBody(['devices'], 'read'), ok401),
    list(null, ok401),
    revoke(null, 'tok-1', ok401),
    peek('audit', { count: 0 }),
  ]),
  c('agent-05', 'An agent binding is a non-empty set of known areas, each once, with read or write; a label is 1 to 64 characters; a class is one of three', ['at-binding-shape'], [
    bad(mint('u-admin', agentBody([], 'read'), e(422, 'invalid_value'))),
    bad(mint('u-admin', agentBody(['devices', 'devices'], 'read'), e(422, 'invalid_value'))),
    bad(mint('u-admin', agentBody(['radio'], 'read'), e(422, 'invalid_value'))),
    bad(mint('u-admin', agentBody(['devices'], 'admin'), e(422, 'invalid_value'))),
    bad(mint('u-admin', { class: 'agent', label: 'x', binding: { areas: ['devices'], access: 'read', device_id: 'dev-1' } }, e(422, 'invalid_value'))),
    bad(mint('u-admin', agentBody(['devices'], 'read', { label: '' }), e(422, 'invalid_value'))),
    bad(mint('u-admin', agentBody(['devices'], 'read', { label: 'x'.repeat(65) }), e(422, 'invalid_value'))),
    mint('u-admin', agentBody(['devices'], 'read', { label: 'x'.repeat(64) }), e(201)),
    bad(mint('u-admin', { class: 'master', label: 'x', binding: { areas: ['devices'], access: 'read' } }, e(422, 'invalid_value'))),
  ]),
  c('agent-06', 'An agent token opens the routes of its areas as its account; another area, and a write with a read token, are refused', ['at-agent-live', 'at-opens', 'at-live-check'], [
    mint('u-admin', agentBody(['devices', 'events'], 'read'), e(201), 't1'),
    api('$t1', 'devices', e(200, null, { body: { user_id: 'u-admin', token_id: 'tok-1' } })),
    api('$t1', 'events', e(200)),
    api('$t1', 'messaging', e(403, 'forbidden')),
    api('$t1', 'admin', e(403, 'forbidden')),
    api('$t1', 'devices', e(403, 'forbidden'), { write: true }),
    hold('$t1', 'dev-1', e(403)),
    dfu('$t1', 'job-1', e(404)),
  ]),
  c('agent-07', 'A write made with an agent token is audited with the token id beside the account; a read is not an audit entry', ['at-audit-write', 'at-agent-live'], [
    mint('u-admin', agentBody(['devices'], 'write'), e(201), 't1'),
    api('$t1', 'devices', e(200)),
    api('$t1', 'devices', e(200), { write: true }),
    peek('audit', { count: 2, items: [{ action: 'token_minted' }, { action: 'token_write', actor_id: 'u-admin', token_id: 'tok-1', area: 'devices' }] }),
  ]),
  c('agent-08', 'An agent token works until its expiry and not at it', ['at-live-check', 'at-indistinguishable'], [
    mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 3600 }), e(201), 't1'),
    tick(3599),
    api('$t1', 'devices', e(200)),
    tick(1),
    api('$t1', 'devices', ok401),
    lookup('$t1', 'read', e(403, null, { body: { reason: 'unknown', retryable: false } })),
  ]),
  c('agent-09', 'A revoke takes effect at once: the next request is refused and the token ends on the revocation feed with the reason revoked', ['at-revoke', 'at-revoke-signal', 'at-audit'], [
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't1'),
    api('$t1', 'devices', e(200)),
    revoke('u-admin', '$t1', e(200, null, { fixture: 'revoked', body: { id: 'tok-1', revoked_at: T0, revoked_reason: 'revoked' } })),
    api('$t1', 'devices', ok401),
    peek('feed', { count: 1, items: [{ type: 'revocation', session_ref: 'tok-1', reason: 'revoked' }] }),
    peek('audit', { count: 2, items: [{ action: 'token_minted' }, { action: 'token_revoked', actor_id: 'u-admin', token_id: 'tok-1', class: 'agent', reason: 'revoked', expires_at: T0 + 30 * DAY }] }),
    revoke('u-admin', '$t1', e(200, null, { body: { revoked_at: T0, revoked_reason: 'revoked' } })),
    peek('audit', { count: 2 }),
  ]),
  c('agent-10', 'An agent token presented to the mint, list and revoke routes is refused, even with a session beside it: no token mints its successor', ['at-no-token-mint'], [
    mint('u-admin', agentBody(['admin', 'devices'], 'write'), e(201), 't1'),
    mint('u-admin', agentBody(['admin'], 'write'), e(403, 'token_cannot_mint', { fixture: 'error-token-cannot-mint' }), null, '$t1'),
    mint(null, agentBody(['admin'], 'write'), e(403, 'token_cannot_mint'), null, '$t1'),
    list(null, e(403, 'token_cannot_mint'), '$t1'),
    revoke(null, '$t1', e(403, 'token_cannot_mint'), '$t1'),
    mint(null, agentBody(['admin'], 'write'), e(403, 'token_cannot_mint'), null, UNKNOWN),
    api('$t1', 'admin', e(200), { write: true }),
    peek('audit', { count: 2 }),
  ]),
  c('agent-11', 'The minting account must still be an enabled Instance Admin at every use: a withdrawn role refuses the next request, with no cache', ['at-agent-live', 'at-live-check', 'at-indistinguishable'], [
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't1'),
    api('$t1', 'devices', e(200)),
    world('unadmin', { user: 'u-admin' }),
    api('$t1', 'devices', ok401),
    world('readmin', { user: 'u-admin' }),
    api('$t1', 'devices', e(200)),
  ]),
  c('agent-12', 'Disabling the minting account revokes every token it minted, each with its audit entry and the reason account_disabled', ['at-cascade', 'at-revoke-signal', 'at-audit'], [
    mint('u-admin-2', agentBody(['devices'], 'read'), e(201), 't1'),
    mint('u-admin-2', devBody('connector', 'dev-2'), e(201), 't2'),
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't3'),
    world('disable', { user: 'u-admin-2', actor: 'u-admin' }),
    api('$t1', 'devices', ok401),
    hold('$t2', 'dev-2', e(403)),
    api('$t3', 'devices', e(200)),
    list('u-admin', e(200, null, { body: { tokens: [{ id: 'tok-1', revoked_reason: 'account_disabled' }, { id: 'tok-2', revoked_reason: 'account_disabled' }, { id: 'tok-3', revoked_at: null }] } })),
    peek('feed', { count: 1, items: [{ session_ref: 'tok-1', reason: 'revoked' }] }),
    peek('audit', { count: 5, items: [{}, {}, {}, { action: 'token_revoked', actor_id: 'u-admin', token_id: 'tok-1', reason: 'account_disabled' }, { action: 'token_revoked', token_id: 'tok-2', reason: 'account_disabled' }] }),
  ]),
  c('agent-13', 'An agent token has a per-minute limit, 120 by default and at most 600; above it the answer is 429 rate_limited with Retry-After to the next minute', ['at-rate-limit'], [
    mint('u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 2 }), e(201, null, { body: { token: { rate_limit_per_min: 2 } } }), 't1'),
    api('$t1', 'devices', e(200)),
    tick(20),
    api('$t1', 'devices', e(200)),
    tick(10),
    api('$t1', 'devices', e(429, 'rate_limited', { retry_after_s: 30, retryable: true })),
    tick(30),
    api('$t1', 'devices', e(200)),
    bad(mint('u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 601 }), e(422, 'invalid_value'))),
    bad(mint('u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 0 }), e(422, 'invalid_value'))),
    mint('u-admin', agentBody(['devices'], 'read', { rate_limit_per_min: 600 }), e(201, null, { body: { token: { rate_limit_per_min: 600 } } })),
  ]),
  c('agent-14', 'last_used_at moves at most once a minute', ['at-last-used'], [
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't1'),
    api('$t1', 'devices', e(200)),
    tick(59),
    api('$t1', 'devices', e(200)),
    list('u-admin', e(200, null, { body: { tokens: [{ last_used_at: T0 }] } })),
    tick(1),
    api('$t1', 'devices', e(200)),
    list('u-admin', e(200, null, { body: { tokens: [{ last_used_at: T0 + 60 }] } })),
  ]),
  c('agent-15', 'An agent token bound to a fleet sees that fleet\'s devices and nothing outside it; a fleet that does not exist is refused at the mint', ['at-fleet-bound'], [
    mint('u-admin', agentBody(['devices'], 'read', { fleet_id: 'fl-a' }), e(201, null, { body: { token: { fleet_id: 'fl-a' } } }), 't1'),
    api('$t1', 'devices', e(200), { device: 'dev-1' }),
    api('$t1', 'devices', e(404, 'not_found'), { device: 'dev-3' }),
    api('$t1', 'devices', e(404, 'not_found'), { device: 'dev-nobody' }),
    mint('u-admin', agentBody(['devices'], 'read', { fleet_id: 'fl-nobody' }), e(404, 'not_found')),
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't2'),
    api('$t2', 'devices', e(200), { device: 'dev-3' }),
  ]),
]);

const bridge = file('bridge', [
  c('bridge-01', 'The assigned user mints a bridge token without an expiry: 24 hours, bound to one device, the secret once', ['at-bridge-mint', 'at-expiry-default', 'at-secret-once', 'at-audit'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201, null, { fixture: 'mint-bridge', body: { token: { id: 'tok-1', class: 'bridge', binding: { device_id: 'dev-1' }, fleet_id: null, minted_by: 'u-user-1', created_at: T0, expires_at: T0 + DAY } } }), 't1'),
    peek('audit', { count: 1, items: [{ action: 'token_minted', actor_id: 'u-user-1', class: 'bridge', token_id: 'tok-1', binding: { device_id: 'dev-1' }, expires_at: T0 + DAY }] }),
  ]),
  c('bridge-02', 'A bridge token above its cap of 7 days is refused; 7 days and the floor are accepted', ['at-expiry-bounds'], [
    bad(mint('u-user-1', devBody('bridge', 'dev-1', { expires_in_s: 7 * DAY + 1 }), e(422, 'invalid_expiry'))),
    bad(mint('u-user-1', devBody('bridge', 'dev-1', { expires_in_s: 59 }), e(422, 'invalid_expiry'))),
    mint('u-user-1', devBody('bridge', 'dev-1', { expires_in_s: 7 * DAY }), e(201, null, { body: { token: { expires_at: T0 + 7 * DAY } } })),
    mint('u-user-1', devBody('bridge', 'dev-1', { expires_in_s: 60 }), e(201, null, { body: { token: { expires_at: T0 + 60 } } })),
  ]),
  c('bridge-03', 'Who mints a bridge token: the assigned user, an owner of the device\'s fleet and an Instance Admin; anyone else cannot tell the device exists', ['at-bridge-mint'], [
    mint('u-owner-a', devBody('bridge', 'dev-1'), e(201)),
    mint('u-admin', devBody('bridge', 'dev-1'), e(201)),
    mint('u-owner-b', devBody('bridge', 'dev-1'), e(404, 'not_found')),
    mint('u-user-1', devBody('bridge', 'dev-2'), e(404, 'not_found')),
    mint('u-outsider', devBody('bridge', 'dev-1'), e(404, 'not_found', { fixture: 'error-not-found' })),
    mint('u-admin', devBody('bridge', 'dev-nobody'), e(404, 'not_found')),
    bad(mint('u-admin', { class: 'bridge', label: 'x', binding: { device_id: 'dev-1', areas: ['devices'] } }, e(422, 'invalid_value'))),
    bad(mint('u-admin', devBody('bridge', 'dev-1', { rate_limit_per_min: 10 }), e(422, 'invalid_value'))),
  ]),
  c('bridge-04', 'A bridge token opens its device\'s hold socket and nothing else: another device\'s socket, the DFU fetch and the API are refused', ['at-bridge-live', 'at-opens'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    hold('$t1', 'dev-1', e(101)),
    hold('$t1', 'dev-2', e(403)),
    dfu('$t1', 'job-1', e(404)),
    api('$t1', 'devices', ok401),
    lookup('$t1', 'read', e(403, null, { body: { reason: 'unknown' } })),
  ]),
  c('bridge-05', 'A bridge token works until its expiry and not at it, with the refusal an unknown token gets', ['at-live-check', 'at-indistinguishable'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    tick(DAY - 1),
    hold('$t1', 'dev-1', e(101)),
    tick(1),
    hold('$t1', 'dev-1', e(403)),
    hold(UNKNOWN, 'dev-1', e(403)),
  ]),
  c('bridge-06', 'Revoking a bridge token sends the open hold socket the refused frame and close 1008, and refuses the next upgrade', ['at-revoke', 'at-revoke-signal', 'at-audit'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    hold('$t1', 'dev-1', e(101)),
    peek('holds', { count: 1, items: [{ token_id: 'tok-1', device_id: 'dev-1' }] }),
    revoke('u-user-1', '$t1', e(200, null, { body: { revoked_reason: 'revoked' } })),
    peek('frames', { count: 1, items: [{ token_id: 'tok-1', device_id: 'dev-1', frame: { type: 'refused', reason: 'connector token revoked' }, close: 1008 }] }),
    peek('holds', { count: 0 }),
    hold('$t1', 'dev-1', e(403)),
    peek('feed', { count: 0 }),
    peek('audit', { count: 2, items: [{}, { action: 'token_revoked', actor_id: 'u-user-1', class: 'bridge', token_id: 'tok-1', binding: { device_id: 'dev-1' }, reason: 'revoked' }] }),
  ]),
  c('bridge-07', 'A bridge token presented to the mint, list and revoke routes is refused', ['at-no-token-mint'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    mint('u-user-1', devBody('bridge', 'dev-1'), e(403, 'token_cannot_mint'), null, '$t1'),
    list('u-user-1', e(403, 'token_cannot_mint'), '$t1'),
    revoke('u-user-1', '$t1', e(403, 'token_cannot_mint'), '$t1'),
    hold('$t1', 'dev-1', e(101)),
  ]),
  c('bridge-08', 'The live check: the minter must still hold the device as its assigned user, an owner of its fleet or an Instance Admin', ['at-bridge-live', 'at-live-check', 'at-indistinguishable'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    world('assign', { device: 'dev-1', user: 'u-outsider' }),
    hold('$t1', 'dev-1', e(403)),
    world('assign', { device: 'dev-1', user: 'u-user-1' }),
    hold('$t1', 'dev-1', e(101)),
  ]),
  c('bridge-09', 'Revoking a device\'s enrolment revokes every token bound to it, and only those', ['at-cascade', 'at-revoke-signal'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't2'),
    mint('u-owner-a', devBody('connector', 'dev-2'), e(201), 't3'),
    hold('$t2', 'dev-1', e(101)),
    world('revoke_enrolment', { device: 'dev-1', actor: 'u-owner-a' }),
    hold('$t1', 'dev-1', e(403)),
    hold('$t3', 'dev-2', e(101)),
    peek('frames', { count: 1, items: [{ token_id: 'tok-2', close: 1008 }] }),
    list('u-owner-a', e(200, null, { body: { tokens: [{ revoked_reason: 'enrolment_revoked' }, { revoked_reason: 'enrolment_revoked' }, { revoked_reason: null }] } })),
  ]),
  c('bridge-10', 'Retiring a device revokes every token bound to it, and no new one can be minted for it', ['at-cascade'], [
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't1'),
    world('retire_device', { device: 'dev-1', actor: 'u-admin' }),
    hold('$t1', 'dev-1', e(403)),
    mint('u-admin', devBody('bridge', 'dev-1'), e(404, 'not_found')),
    peek('audit', { count: 2, items: [{}, { action: 'token_revoked', actor_id: 'u-admin', reason: 'device_retired' }] }),
  ]),
  c('bridge-11', 'A bridge token bound to a fleet: the device must be in it at the mint and at every use', ['at-fleet-bound', 'at-live-check'], [
    mint('u-admin', devBody('bridge', 'dev-1', { fleet_id: 'fl-b' }), e(422, 'fleet_mismatch', { fixture: 'error-fleet-mismatch' })),
    mint('u-admin', devBody('bridge', 'dev-1', { fleet_id: 'fl-a' }), e(201, null, { body: { token: { fleet_id: 'fl-a' } } }), 't1'),
    hold('$t1', 'dev-1', e(101)),
    world('move_device', { device: 'dev-1', fleet: 'fl-b' }),
    hold('$t1', 'dev-1', e(403)),
  ]),
]);

const connector = file('connector', [
  c('connector-01', 'An owner of the device\'s fleet mints a connector token without an expiry: 90 days, bound to one device', ['at-connector-mint', 'at-expiry-default', 'at-secret-once', 'at-audit'], [
    mint('u-owner-a', devBody('connector', 'dev-2'), e(201, null, { fixture: 'mint-connector', body: { token: { id: 'tok-1', class: 'connector', binding: { device_id: 'dev-2' }, minted_by: 'u-owner-a', expires_at: T0 + 90 * DAY } } }), 't1'),
    peek('audit', { count: 1, items: [{ action: 'token_minted', class: 'connector', token_id: 'tok-1', expires_at: T0 + 90 * DAY }] }),
  ]),
  c('connector-02', 'A connector token above its cap of 365 days is refused; 365 days is accepted', ['at-expiry-bounds'], [
    bad(mint('u-owner-a', devBody('connector', 'dev-2', { expires_in_s: 365 * DAY + 1 }), e(422, 'invalid_expiry'))),
    bad(mint('u-owner-a', devBody('connector', 'dev-2', { expires_in_s: 59 }), e(422, 'invalid_expiry'))),
    mint('u-owner-a', devBody('connector', 'dev-2', { expires_in_s: 365 * DAY }), e(201, null, { body: { token: { expires_at: T0 + 365 * DAY } } })),
  ]),
  c('connector-03', 'Who mints a connector token: an owner of the device\'s fleet and an Instance Admin; the assigned user is refused, the owner of another fleet cannot tell the device exists', ['at-connector-mint'], [
    mint('u-admin', devBody('connector', 'dev-1'), e(201)),
    mint('u-user-1', devBody('connector', 'dev-1'), e(403, 'forbidden', { fixture: 'error-forbidden' })),
    mint('u-owner-b', devBody('connector', 'dev-1'), e(404, 'not_found')),
    mint('u-gone', devBody('connector', 'dev-1'), ok401),
  ]),
  c('connector-04', 'A connector token opens its device\'s hold socket and the DFU fetch of an open job of that device, and nothing else', ['at-connector-live', 'at-opens'], [
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't1'),
    hold('$t1', 'dev-1', e(101)),
    dfu('$t1', 'job-1', e(200)),
    dfu('$t1', 'job-2', e(404)),
    dfu('$t1', 'job-9', e(404)),
    dfu('$t1', 'job-nobody', e(404)),
    hold('$t1', 'dev-2', e(403)),
    api('$t1', 'devices', ok401),
  ]),
  c('connector-05', 'A connector token works until its expiry and not at it', ['at-live-check', 'at-indistinguishable'], [
    mint('u-owner-a', devBody('connector', 'dev-1', { expires_in_s: 120 }), e(201), 't1'),
    tick(119),
    dfu('$t1', 'job-1', e(200)),
    tick(1),
    dfu('$t1', 'job-1', e(404)),
    hold('$t1', 'dev-1', e(403)),
  ]),
  c('connector-06', 'A revoked connector token closes its open socket with the refused frame and 1008 and is refused after; an owner of the fleet may revoke a token another owner minted, and the owner of another fleet cannot find it', ['at-revoke', 'at-revoke-signal', 'at-list'], [
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't1'),
    hold('$t1', 'dev-1', e(101)),
    revoke('u-owner-b', '$t1', e(404, 'not_found')),
    revoke('u-user-1', '$t1', e(404, 'not_found')),
    revoke('u-owner-a2', '$t1', e(200, null, { body: { revoked_reason: 'revoked' } })),
    peek('frames', { count: 1, items: [{ frame: { type: 'refused', reason: 'connector token revoked' }, close: 1008 }] }),
    dfu('$t1', 'job-1', e(404)),
    revoke('u-owner-a', 'tok-nobody', e(404, 'not_found')),
  ]),
  c('connector-07', 'A connector token presented to the mint route is refused', ['at-no-token-mint'], [
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't1'),
    mint('u-owner-a', devBody('connector', 'dev-1'), e(403, 'token_cannot_mint'), null, '$t1'),
    list('u-owner-a', e(403, 'token_cannot_mint'), '$t1'),
  ]),
  c('connector-08', 'The live check: the minter must still be an owner of the device\'s fleet or an enabled Instance Admin; an Instance Admin whose role is withdrawn stops the token with the same refusal as an unknown one', ['at-connector-live', 'at-live-check', 'at-indistinguishable'], [
    mint('u-admin', devBody('connector', 'dev-1'), e(201), 't1'),
    dfu('$t1', 'job-1', e(200)),
    world('unadmin', { user: 'u-admin' }),
    dfu('$t1', 'job-1', e(404)),
    hold('$t1', 'dev-1', e(403)),
    dfu(UNKNOWN, 'job-1', e(404)),
    world('readmin', { user: 'u-admin' }),
    hold('$t1', 'dev-1', e(101)),
  ]),
  c('connector-09', 'An owner who loses the role: the token stops working with the indistinguishable refusal, and every bridge and connector token they minted for that fleet\'s devices is revoked at once, one audit entry each, reason minter_lost_role', ['at-minter-lost-role', 'at-connector-live', 'at-indistinguishable', 'at-audit'], [
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't1'),
    mint('u-owner-a', devBody('bridge', 'dev-2'), e(201), 't2'),
    mint('u-owner-a2', devBody('connector', 'dev-2'), e(201), 't3'),
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't4'),
    hold('$t1', 'dev-1', e(101)),
    world('remove_owner', { fleet: 'fl-a', user: 'u-owner-a', actor: 'u-owner-a2' }),
    hold('$t1', 'dev-1', e(403)),
    dfu('$t1', 'job-1', e(404)),
    hold('$t2', 'dev-2', e(403)),
    hold('$t3', 'dev-2', e(101)),
    hold('$t4', 'dev-1', e(101)),
    peek('frames', { count: 1, items: [{ token_id: 'tok-1', close: 1008 }] }),
    peek('audit', { count: 6, items: [{}, {}, {}, {}, { action: 'token_revoked', actor_id: 'u-owner-a2', token_id: 'tok-1', reason: 'minter_lost_role' }, { action: 'token_revoked', token_id: 'tok-2', reason: 'minter_lost_role' }] }),
    list('u-owner-a2', e(200, null, { body: { tokens: [{ id: 'tok-1', revoked_reason: 'minter_lost_role' }, { id: 'tok-2', revoked_reason: 'minter_lost_role' }, { id: 'tok-3', revoked_at: null }, { id: 'tok-4', revoked_at: null }] } })),
  ]),
  c('connector-10', 'An owner who loses the role of one fleet keeps the tokens they minted for another fleet\'s devices', ['at-minter-lost-role'], [
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't1'),
    mint('u-owner-a', devBody('connector', 'dev-3'), e(201), 't2'),
    world('remove_owner', { fleet: 'fl-b', user: 'u-owner-a', actor: 'u-admin' }),
    hold('$t1', 'dev-1', e(101)),
    hold('$t2', 'dev-3', e(403)),
    peek('audit', { count: 3, items: [{}, {}, { token_id: 'tok-2', reason: 'minter_lost_role' }] }),
  ], { fleets: { 'fl-b': { owners: ['u-owner-b', 'u-owner-a'] } } }),
  c('connector-11', 'A fleet transferred: every bridge and connector token for its devices is revoked at once with the reason fleet_transferred, whoever minted it, an Instance Admin included; agent tokens and other fleets are untouched', ['at-fleet-transferred', 'at-revoke-signal', 'at-audit'], [
    mint('u-admin', devBody('connector', 'dev-1'), e(201), 't1'),
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't2'),
    mint('u-owner-a2', devBody('connector', 'dev-2'), e(201), 't3'),
    mint('u-owner-b', devBody('connector', 'dev-3'), e(201), 't4'),
    mint('u-admin', agentBody(['devices'], 'read', { fleet_id: 'fl-a' }), e(201), 't5'),
    hold('$t1', 'dev-1', e(101)),
    world('transfer', { fleet: 'fl-a', from: 'u-owner-a', to: 'u-outsider', actor: 'u-owner-a' }),
    hold('$t1', 'dev-1', e(403)),
    hold('$t2', 'dev-1', e(403)),
    hold('$t3', 'dev-2', e(403)),
    hold('$t4', 'dev-3', e(101)),
    api('$t5', 'devices', e(200), { device: 'dev-1' }),
    peek('frames', { count: 1, items: [{ token_id: 'tok-1', close: 1008 }] }),
    peek('audit', { count: 8, items: [{}, {}, {}, {}, {}, { action: 'token_revoked', actor_id: 'u-owner-a', token_id: 'tok-1', reason: 'fleet_transferred' }, { token_id: 'tok-2', reason: 'fleet_transferred' }, { token_id: 'tok-3', reason: 'fleet_transferred' }] }),
  ]),
  c('connector-12', 'After a transfer the new owner mints their own tokens, which work', ['at-fleet-transferred', 'at-connector-mint'], [
    world('transfer', { fleet: 'fl-a', from: 'u-owner-a', to: 'u-outsider', actor: 'u-owner-a' }),
    mint('u-owner-a', devBody('connector', 'dev-1'), e(404, 'not_found')),
    mint('u-outsider', devBody('connector', 'dev-1'), e(201), 't1'),
    hold('$t1', 'dev-1', e(101)),
  ]),
]);

const shared = file('shared', [
  c('shared-01', 'The list shows id, class, label, binding, creation, expiry, last use and revocation, and never the secret or its hash', ['at-list', 'at-secret-once'], [
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't1'),
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201), 't2'),
    api('$t1', 'devices', e(200)),
    list('u-admin', e(200, null, { fixture: 'token-list', body: { tokens: [{ id: 'tok-1', class: 'agent', label: 'ops agent', binding: { areas: ['devices'], access: 'read' }, fleet_id: null, minted_by: 'u-admin', created_at: T0, expires_at: T0 + 30 * DAY, last_used_at: T0, revoked_at: null, revoked_reason: null, rate_limit_per_min: 120 }, { id: 'tok-2', class: 'bridge' }] } })),
  ]),
  c('shared-02', 'Who sees which token: its minter, an Instance Admin, and for a device token the owners of the device\'s fleet; an outsider sees none', ['at-list'], [
    mint('u-admin', agentBody(['devices'], 'read'), e(201)),
    mint('u-user-1', devBody('bridge', 'dev-1'), e(201)),
    mint('u-owner-b', devBody('connector', 'dev-3'), e(201)),
    list('u-user-1', e(200, null, { body: { tokens: [{ id: 'tok-2' }] } })),
    list('u-owner-a2', e(200, null, { body: { tokens: [{ id: 'tok-2' }] } })),
    list('u-owner-b', e(200, null, { body: { tokens: [{ id: 'tok-3' }] } })),
    list('u-admin-2', e(200, null, { body: { tokens: [{ id: 'tok-1' }, { id: 'tok-2' }, { id: 'tok-3' }] } })),
    list('u-outsider', e(200, null, { body: { tokens: [] } })),
    revoke('u-owner-a', 'tok-1', e(404, 'not_found')),
    revoke('u-user-1', 'tok-3', e(404, 'not_found')),
  ]),
  c('shared-03', 'An unknown, an expired and a revoked token get the same answer at the facade, at the hold socket and at the DFU fetch', ['at-indistinguishable'], [
    mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 60 }), e(201), 'a1'),
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 'a2'),
    mint('u-owner-a', devBody('connector', 'dev-1', { expires_in_s: 60 }), e(201), 'c1'),
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 'c2'),
    revoke('u-admin', '$a2', e(200)),
    revoke('u-owner-a', '$c2', e(200)),
    tick(60),
    api(UNKNOWN, 'devices', e(401, 'unauthenticated', { fixture: 'error-unauthenticated' })),
    api('$a1', 'devices', ok401),
    api('$a2', 'devices', ok401),
    hold(UNKNOWN, 'dev-1', e(403)),
    hold('$c1', 'dev-1', e(403)),
    hold('$c2', 'dev-1', e(403)),
    dfu(UNKNOWN, 'job-1', e(404)),
    dfu('$c1', 'job-1', e(404)),
    dfu('$c2', 'job-1', e(404)),
  ]),
]);

const lookupCases = file('lookup', [
  c('lookup-01', `Session lookup ${SESSION_LOOKUP_VERSION}: an agent token is a Caller with credential agent_token, its token as session_ref, and every area outside the token forbidden`, ['at-lookup-agent'], [
    mint('u-admin', agentBody(['devices', 'events'], 'read'), e(201), 't1'),
    lookup('$t1', 'read', e(200, null, { body: { user_id: 'u-admin', session_ref: 'tok-1', role: 'instance_admin', break_glass: false, display_name: 'Admin (synthetic)', capabilities: READ_ALL, credential: 'agent_token' } })),
    lookup('$t1', 'stream', e(200, null, { body: { credential: 'agent_token' } })),
  ]),
  c('lookup-02', 'A write lookup with a read token is Denied out_of_scope', ['at-lookup-scope'], [
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't1'),
    lookup('$t1', 'write', e(403, null, { body: { reason: 'out_of_scope', retryable: false } })),
  ]),
  c('lookup-03', 'A write lookup with a write token needs no Origin and no CSRF token: a bearer is not an ambient credential, and no CSRF token is returned for it', ['at-lookup-no-csrf', 'at-lookup-agent'], [
    mint('u-admin', agentBody(['devices'], 'write'), e(201), 't1'),
    lookup('$t1', 'write', e(200, null, { body: { session_ref: 'tok-1' } })),
    lookup('$t1', 'write', e(200, null, { body: { credential: 'agent_token' } }), 'agent_token', { sec_fetch_site: 'cross-site', origin: 'https://elsewhere.example.test' }),
    lookup('$t1', 'session', e(200, null, { body: { credential: 'agent_token' } })),
  ]),
  c('lookup-04', 'An unknown, expired or revoked agent token, a device token and an agent token sent as a cookie are all unknown', ['at-lookup-agent', 'at-indistinguishable'], [
    mint('u-admin', agentBody(['devices'], 'read', { expires_in_s: 60 }), e(201), 't1'),
    mint('u-admin', agentBody(['devices'], 'read'), e(201), 't2'),
    mint('u-owner-a', devBody('connector', 'dev-1'), e(201), 't3'),
    revoke('u-admin', '$t2', e(200)),
    tick(60),
    lookup(UNKNOWN, 'read', e(403, null, { body: { reason: 'unknown' } })),
    lookup('$t1', 'read', e(403, null, { body: { reason: 'unknown' } })),
    lookup('$t2', 'read', e(403, null, { body: { reason: 'unknown' } })),
    lookup('$t3', 'read', e(403, null, { body: { reason: 'unknown' } })),
    lookup('$t2', 'read', e(403, null, { body: { reason: 'unknown' } }), 'cookie'),
  ]),
]);

const worldFile = { contract: `mecon-access-tokens/${CONTRACT_VERSION}`, synthetic: true, note: 'The world every case starts from. A case that has a setup patch changes it before the first step: objects merge, arrays are replaced.', world: WORLD };
emit('cases/world.json', JSON.stringify(worldFile, null, 1) + '\n');
for (const [name, doc] of Object.entries({ agent, bridge, connector, shared, lookup: lookupCases })) emit(`cases/${name}.json`, JSON.stringify(doc, null, 1) + '\n');
