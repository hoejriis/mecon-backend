// The cases of the endpoint discovery contract, second half, and the writing of every case file. Run by gen-endpoint-discovery.mjs.
import { emit } from './common.mjs';
import { files, ALL, nat, web, bare, add, adv, chk, ctl, enrol, serveCat, T, grant, down } from './cases-a.mjs';
const all = (extra = {}) => nat({ login: ALL, ...extra });
const up = (ep) => ({ do: 'net', target: ep, mode: 'ok' });
const inst = (instance, state, extra = {}) => ({ do: 'instance', instance, state, ...extra });
const until = (active, expect, max_s = 3000) => ({ do: 'advance_until', active, max_s, expect });

add('selection', 'sel', [
  T('The order is the local endpoint, then the cloud, then the local one through the Proxy, among those that are up and signed in', ['sel-order', 'sel-eligible'], all({ }), [
    down('ep-local'),
    adv(2, { active: 'ep-cloud', switches: ['initial:ep-cloud'] }),
    down('ep-cloud'),
    adv(2, { active: 'ep-proxy', switches: ['initial:ep-cloud', 'failover:ep-proxy'] }),
  ]),
  T('Only an endpoint with a session is chosen while one has; the others get one by exchange and are returned to after the hold-down', ['sel-session', 'sw-failback'], nat({ enrolled: { via: 'ep-cloud', deployment: 'D1' }, login: ['ep-cloud'] }), [
    adv(2, { active: 'ep-cloud', sessions: { 'ep-local': 'exchange', 'ep-proxy': 'exchange' }, switches: ['initial:ep-cloud'] }),
    adv(70, { active: 'ep-local', switches: ['initial:ep-cloud', 'failback:ep-local'] }),
  ]),
  T('An endpoint that answers too few probes is demoted below a healthy one of lower preference, and returned to when it recovers', ['sel-measured'], all(), [
    { do: 'lossy', target: 'ep-local', pattern: 'ssf' },
    adv(2, { active: 'ep-local', degraded: [] }),
    adv(140, { active: 'ep-cloud', degraded: ['ep-local'], status: { 'ep-local': 'up' }, switches: ['initial:ep-local', 'failback:ep-cloud'] }),
    { do: 'lossy', target: 'ep-local', pattern: null },
    ctl(until('ep-local', { degraded: [], status: { 'ep-local': 'up' }, switches: ['initial:ep-local', 'failback:ep-cloud', 'failback:ep-local'] })),
  ]),
  T('The client stays on an endpoint when another of the same kind becomes available, and prefers the one with the lower measured round trip', ['sel-stay', 'sel-order'], all({ default_catalogue: 'cat-v2', login: ['ep-local', 'ep-lan', 'ep-cloud', 'ep-proxy'] }), [
    adv(2, { active: 'ep-lan', switches: ['initial:ep-lan'] }),
    down('ep-lan'),
    adv(2, { active: 'ep-local', switches: ['initial:ep-lan', 'failover:ep-local'] }),
    up('ep-lan'),
    adv(400, { active: 'ep-local', switches: ['initial:ep-lan', 'failover:ep-local'] }),
  ]),
  T('Within a kind the endpoint with the lower round trip hint is chosen, though its id sorts later', ['sel-order'], all({ default_catalogue: 'cat-v2-rtt', login: ['ep-local', 'ep-lan', 'ep-cloud', 'ep-proxy'] }), [
    adv(2, { active: 'ep-local', switches: ['initial:ep-local'] }),
  ]),
  T('With no endpoint reachable the client says so, keeps its drafts, probes less often, and returns at once when one answers', ['sel-none', 'part-client'], nat(), [
    adv(2, { active: 'ep-local' }),
    { do: 'draft', id: 'd1' },
    { do: 'roam', reach: [] },
    adv(400, { active: null, state: 'no_endpoint', status: { 'ep-local': 'down', 'ep-cloud': 'down', 'ep-proxy': 'down' }, probes: { 'ep-local': 11, 'ep-cloud': 11, 'ep-proxy': 11 }, drafts: ['d1'] }),
    { do: 'send', attempt: 'a1', draft: 'd1', expect: { posted: false, reason: 'no_endpoint' } },
    { do: 'roam', reach: ALL },
    adv(2, { active: 'ep-local', state: 'connected', switches: ['initial:ep-local', 'recover:ep-local'], drafts: ['d1'], attempts: {} }),
  ]),
]);

add('switching', 'sw', [
  T('When the active endpoint refuses connections the client moves to the next at once', ['sw-failover'], all(), [
    adv(2, { active: 'ep-local' }),
    inst('L1', 'down'),
    adv(2, { active: 'ep-cloud', state: 'connected', switches: ['initial:ep-local', 'failover:ep-cloud'] }),
  ]),
  T('When the active endpoint goes silent the client moves on by 50 s, not sooner', ['sw-failover'], all(), [
    adv(2, { active: 'ep-local' }),
    { do: 'net', target: 'ep-local', mode: 'blackhole' },
    adv(40, { active: 'ep-local' }),
    adv(12, { active: 'ep-cloud', switches: ['initial:ep-local', 'failover:ep-cloud'] }),
  ]),
  T('The client returns to a better endpoint only after it has answered three probes and stayed up for the hold-down', ['sw-failback'], all(), [
    adv(400, { active: 'ep-local', hold_down_s: { 'ep-local': 60 } }),
    inst('L1', 'down'),
    adv(2, { active: 'ep-cloud' }),
    inst('L1', 'up'),
    adv(55, { active: 'ep-cloud', status: { 'ep-local': 'up' } }),
    until('ep-local', { switches: ['initial:ep-local', 'failover:ep-cloud', 'failback:ep-local'], elapsed_s: 9 }),
  ]),
  T('A better endpoint that keeps failing soon after a return is waited for longer each time, up to a bound, and the wait resets after a stable stretch', ['sw-growth'], all(), [
    adv(400),
    inst('L1', 'down'), adv(2, { active: 'ep-cloud' }), inst('L1', 'up'), until('ep-local', { hold_down_s: { 'ep-local': 60 } }),
    inst('L1', 'down'), adv(2, { active: 'ep-cloud', hold_down_s: { 'ep-local': 120 } }), inst('L1', 'up'), until('ep-local'),
    inst('L1', 'down'), adv(2, { active: 'ep-cloud', hold_down_s: { 'ep-local': 240 } }), inst('L1', 'up'), until('ep-local'),
    inst('L1', 'down'), adv(2, { active: 'ep-cloud', hold_down_s: { 'ep-local': 480 } }), inst('L1', 'up'), until('ep-local'),
    inst('L1', 'down'), adv(2, { active: 'ep-cloud', hold_down_s: { 'ep-local': 900 } }), inst('L1', 'up'), until('ep-local'),
    inst('L1', 'down'), adv(2, { active: 'ep-cloud', hold_down_s: { 'ep-local': 900 } }), inst('L1', 'up'), until('ep-local'),
    adv(700, { active: 'ep-local', hold_down_s: { 'ep-local': 60 } }),
  ]),
  T('A return is deferred while a send is in flight, and made once it is settled', ['sw-safe-point'], all(), [
    down('ep-local'),
    adv(2, { active: 'ep-cloud' }),
    up('ep-local'),
    { do: 'draft', id: 'd1' },
    adv(70, { active: 'ep-cloud' }),
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['pending'], expect: { posted: true, state: 'posting' } },
    adv(8, { active: 'ep-cloud', attempts: { a1: { state: 'posting' } }, status: { 'ep-local': 'up' } }),
    { do: 'resolve', attempt: 'a1', outcome: 'ok', expect: { state: 'accepted' } },
    adv(2, { active: 'ep-local', switches: ['initial:ep-cloud', 'failback:ep-local'] }),
  ]),
  T('Moving away from home and back: the client fails over when the local endpoint is out of reach and returns after the hold-down', ['sw-roam', 'sw-failover'], all(), [
    adv(400, { active: 'ep-local' }),
    { do: 'roam', reach: ['ep-cloud', 'ep-proxy'] },
    adv(60, { active: 'ep-cloud', status: { 'ep-local': 'down' } }),
    { do: 'roam', reach: ALL },
    adv(3, { status: { 'ep-local': 'up' } }),
    until('ep-local', { switches: ['initial:ep-local', 'failover:ep-cloud', 'failback:ep-local'] }),
  ]),
  T('After a restart of the client the choice is made again at once from what was kept, with no hold-down, and drafts and attempts are still there', ['sw-restart', 'cmd-draft'], all(), [
    adv(2, { active: 'ep-local' }),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['ok'], expect: { state: 'accepted' } },
    inst('L1', 'down'),
    adv(2, { active: 'ep-cloud' }),
    inst('L1', 'up'),
    adv(20, { active: 'ep-cloud', status: { 'ep-local': 'up' } }),
    { do: 'restart_client', expect: { active: null, state: 'probing', cursors: { L1: '@start' }, drafts: ['d1'], attempts: { a1: { state: 'accepted' } }, sessions: { 'ep-local': 'login', 'ep-cloud': 'login' } } },
    adv(2, { active: 'ep-local', state: 'connected', switches: ['initial:ep-local', 'failover:ep-cloud', 'initial:ep-local'] }),
  ]),
  T('An endpoint that is not the active one can fail without any effect on the connection', ['sw-quiet'], all(), [
    adv(2, { active: 'ep-local' }),
    { do: 'net', target: 'ep-proxy', mode: 'blackhole' },
    adv(100, { active: 'ep-local', status: { 'ep-proxy': 'down', 'ep-local': 'up' }, switches: ['initial:ep-local'], state: 'connected' }),
  ]),
  T('A change of network that changes nothing does not start the hold-down again', ['sw-roam', 'sw-failback'], all(), [
    adv(400, { active: 'ep-local' }),
    inst('L1', 'down'),
    adv(2, { active: 'ep-cloud' }),
    inst('L1', 'up'),
    adv(30, { active: 'ep-cloud', status: { 'ep-local': 'up' } }),
    { do: 'roam', reach: ALL },
    until('ep-local', { switches: ['initial:ep-local', 'failover:ep-cloud', 'failback:ep-local'], elapsed_s: 34 }),
  ]),
  T('A better endpoint that answers only every other probe is never returned to', ['sw-failback', 'sel-measured'], all(), [
    adv(400),
    inst('L1', 'down'),
    adv(2, { active: 'ep-cloud' }),
    inst('L1', 'up'),
    { do: 'lossy', target: 'ep-local', pattern: 'sf' },
    adv(600, { active: 'ep-cloud', switches: ['initial:ep-local', 'failover:ep-cloud'] }),
  ]),
]);

add('reconcile', 'rec', [
  T('Events resume from the cursor of the same instance when the client moves between two origins of it', ['rec-cursor', 'rec-snapshot'], all({ reach: ['ep-local', 'ep-proxy'] }), [
    adv(2, { active: 'ep-local', instances: { L1: { snapshots: 1 } } }),
    { do: 'emit', instance: 'L1', event: 'e1' },
    { do: 'emit', instance: 'L1', event: 'e2' },
    adv(2, { cursors: { L1: 'e2' } }),
    down('ep-local'),
    adv(2, { active: 'ep-proxy', stream: { instance: 'L1', resumed: 'e2', resync: false }, cache: { from: null, state: 'fresh' }, instances: { L1: { snapshots: 1, presented: ['e2'] } } }),
    { do: 'emit', instance: 'L1', event: 'e3' },
    adv(2, { cursors: { L1: 'e3' } }),
  ]),
  T('A cursor is never carried to another instance: the client takes a snapshot there first, and the rows it held are merged by id', ['rec-cursor', 'rec-snapshot', 'rec-id-scope'], all(), [
    adv(2),
    { do: 'emit', instance: 'L1', event: 'e1' },
    adv(2, { cursors: { L1: 'e1' } }),
    down('ep-local'),
    adv(2, { active: 'ep-cloud', stream: { instance: 'C1', resumed: null, resync: false }, instances: { C1: { snapshots: 1, presented: [] } }, cache: { from: 'L1', state: 'merge_by_id' } }),
  ]),
  T('Where an instance does not promise ids that are stable across the Deployment, the rows held from another instance are kept apart, not merged', ['rec-id-scope'], all({ id_scope: { C1: 'instance' } }), [
    adv(2, { cache: { from: null, state: 'fresh' } }),
    down('ep-local'),
    adv(2, { active: 'ep-cloud', cache: { from: 'L1', state: 'unproven' } }),
  ]),
  T('A cursor the instance no longer holds is answered with an expired cursor and the client resynchronises from a snapshot', ['rec-cursor', 'rec-resync'], all(), [
    adv(2),
    { do: 'emit', instance: 'L1', event: 'e1' },
    adv(2, { cursors: { L1: 'e1' } }),
    down('ep-local'),
    adv(2, { active: 'ep-cloud' }),
    { do: 'emit', instance: 'L1', event: 'e2' }, { do: 'emit', instance: 'L1', event: 'e3' }, { do: 'emit', instance: 'L1', event: 'e4' },
    { do: 'emit', instance: 'L1', event: 'e5' }, { do: 'emit', instance: 'L1', event: 'e6' }, { do: 'emit', instance: 'L1', event: 'e7' }, { do: 'emit', instance: 'L1', event: 'e8' },
    up('ep-local'),
    until('ep-local', { stream: { instance: 'L1', resync: true, resumed: null }, instances: { L1: { snapshots: 2 } } }),
  ]),
]);

add('commands', 'cmd', [
  T('A send goes to the active endpoint only, once, with its draft and attempt identity', ['cmd-one', 'cmd-identity'], all(), [
    adv(2, { active: 'ep-local' }),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['ok'], expect: { posted: true, state: 'accepted' } },
    chk({ instances: { L1: { posts: { a1: 1 }, executions: { a1: 1 } }, C1: { posts: {}, executions: {} } }, attempts: { a1: { state: 'accepted', instance: 'L1' } } }),
  ]),
  T('A send with no answer is ambiguous; it is posted again, as the same attempt, to the same instance at most twice, and the instance acts once', ['cmd-ambiguous', 'cmd-identity'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['lost_response', 'lost_response', 'lost_response', 'ok'], expect: { posted: true, state: 'ambiguous' } },
    adv(20, { attempts: { a1: { state: 'ambiguous', instance: 'L1' } }, instances: { L1: { posts: { a1: 3 }, executions: { a1: 1 } } } }),
  ]),
  T('A send that did not arrive and one that arrived without an answer look the same: ambiguous, and never taken for a refusal', ['cmd-ambiguous'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['lost_request'], expect: { posted: true, state: 'ambiguous' } },
    adv(20, { attempts: { a1: { state: 'ambiguous' } }, instances: { L1: { posts: {}, executions: {} } } }),
  ]),
  T('A refusal is definite: it is not posted again', ['cmd-definite'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['reject_403'], expect: { posted: true, state: 'rejected', code: 'forbidden' } },
    adv(20, { attempts: { a1: { state: 'rejected' } }, instances: { L1: { posts: { a1: 1 }, executions: {} } } }),
  ]),
  T('An ambiguous send is never posted to another instance when the client fails over; it stays ambiguous, bound to the instance it went to', ['cmd-ambiguous', 'cmd-bound'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['lost_response', 'ok'], expect: { state: 'ambiguous' } },
    inst('L1', 'down'),
    adv(30, { active: 'ep-cloud', navigations: [], attempts: { a1: { state: 'ambiguous', instance: 'L1' } }, instances: { C1: { posts: {}, executions: {} }, L1: { posts: { a1: 1 }, executions: { a1: 1 } } } }),
  ]),
  T('A send in flight when the active endpoint dies becomes ambiguous, and is not posted to the next endpoint', ['cmd-ambiguous', 'cmd-bound', 'sw-safe-point'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['pending'], expect: { state: 'posting' } },
    inst('L1', 'down'),
    adv(30, { active: 'ep-cloud', attempts: { a1: { state: 'ambiguous', instance: 'L1' } }, instances: { C1: { posts: {} } } }),
  ]),
  T('A send with no answer in 20 seconds is ambiguous, not still in flight', ['cmd-ambiguous'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['pending'], expect: { state: 'posting' } },
    adv(19, { attempts: { a1: { state: 'posting' } } }),
    adv(2, { attempts: { a1: { state: 'ambiguous', instance: 'L1' } } }),
  ]),
  T('A send in flight is ambiguous the moment the connection is lost, even with nowhere to go', ['cmd-ambiguous', 'part-client'], nat({ reach: ['ep-local'] }), [
    adv(2, { active: 'ep-local', state: 'connected' }),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['pending'], expect: { state: 'posting' } },
    inst('L1', 'down'),
    adv(1, { active: null, state: 'no_endpoint', attempts: { a1: { state: 'ambiguous', instance: 'L1' } } }),
  ]),
  T('The user may check an ambiguous send at the instance it went to: the same attempt is posted again there, by the user, and nowhere else', ['cmd-recheck', 'cmd-bound'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['lost_response'], expect: { state: 'ambiguous' } },
    inst('L1', 'down'),
    adv(60, { active: 'ep-cloud', status: { 'ep-local': 'down', 'ep-proxy': 'down' } }),
    { do: 'recheck', attempt: 'a1', expect: { rechecked: false, reason: 'instance_unreachable' } },
    inst('L1', 'up'),
    adv(20, { status: { 'ep-local': 'up' } }),
    ctl({ do: 'recheck', attempt: 'a1', expect: { rechecked: true, state: 'accepted' } }),
    chk({ instances: { L1: { posts: { a1: 2 }, executions: { a1: 1 } }, C1: { posts: {}, executions: {} } } }),
  ]),
  T('A new attempt for the same draft is made only by an explicit user action, with a new identity, and the old one stays as it was', ['cmd-explicit', 'cmd-identity'], all(), [
    adv(2),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['lost_response'], expect: { state: 'ambiguous' } },
    inst('L1', 'down'),
    adv(30, { active: 'ep-cloud' }),
    { do: 'new_attempt', attempt: 'a2', draft: 'd1', replaces: 'a1', expect: { posted: true, state: 'accepted' } },
    chk({ attempts: { a1: { state: 'ambiguous', instance: 'L1' }, a2: { state: 'accepted', instance: 'C1', replaces: 'a1' } } }),
  ]),
  T('A send refused for stale authorization is a definite refusal, not an ambiguity, and the draft stays', ['ses-stale', 'cmd-definite', 'cmd-draft'], all({ login: ['ep-local'] }), [
    adv(2, { sessions: { 'ep-cloud': 'exchange' } }),
    { do: 'draft', id: 'd1' },
    inst('L1', 'down'),
    adv(2, { active: 'ep-cloud' }),
    { do: 'partition' },
    { do: 'jump', s: 3700 },
    adv(2, { active: 'ep-cloud' }),
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['ok'], expect: { posted: true, state: 'rejected', code: 'authorization_stale' } },
    chk({ drafts: ['d1'], instances: { C1: { executions: {} } } }),
  ]),
  T('A web client moves to the next origin with its drafts and attempt records, and an ambiguous send stays ambiguous there', ['web-navigate', 'cmd-draft', 'cmd-bound'], web('ep-cloud', { login: ['ep-cloud', 'ep-proxy'] }), [
    adv(2, { active: 'ep-cloud', shell: 'https://cloud.example.org', notice: null }),
    { do: 'draft', id: 'd1' },
    { do: 'send', attempt: 'a1', draft: 'd1', outcomes: ['lost_response'], expect: { state: 'ambiguous' } },
    inst('C1', 'down'),
    adv(30, { active: 'ep-proxy', shell: 'https://proxy.example.org', notice: 'endpoint_changed:ep-proxy', navigations: ['ep-cloud>ep-proxy'], handoff: { from: 'ep-cloud', to: 'ep-proxy', drafts: ['d1'], attempts: { a1: { state: 'ambiguous', instance: 'C1' } } }, instances: { L1: { posts: {} } } }),
  ]),
]);

add('negative', 'neg', [
  T('A web client never probes or selects a Local Backend endpoint, even one that is up and one it could sign in at; it uses the Cloud and the Proxy', ['web-no-local'], web('ep-cloud', { default_catalogue: 'cat-v2', login: ['ep-cloud', 'ep-proxy'] }), [
    adv(200, { active: 'ep-cloud', status: { 'ep-local': 'unsupported', 'ep-lan': 'unsupported', 'ep-cloud': 'up', 'ep-proxy': 'up' }, requests: { 'ep-local': 0, 'ep-lan': 0 }, probes: { 'ep-local': 0, 'ep-lan': 0 } }),
    inst('C1', 'down'),
    adv(2, { active: 'ep-proxy', switches: ['initial:ep-cloud', 'failover:ep-proxy'], requests: { 'ep-local': 0, 'ep-lan': 0 } }),
    inst('L1', 'down'),
    adv(120, { active: null, state: 'no_endpoint', requests: { 'ep-local': 0, 'ep-lan': 0 }, status: { 'ep-local': 'unsupported' } }),
  ]),
  T('The client requests only the routes of the published contracts; an internal route, a path with dot segments or a doubled slash is never requested', ['neg-internal'], nat(), [
    adv(2),
    { do: 'request', endpoint: 'ep-local', path: '/api/session-lookup/v1/sessions/x', expect: { sent: false, reason: 'route_not_allowed' } },
    { do: 'request', endpoint: 'ep-local', path: '/api/reader-core/v1/conversations', expect: { sent: false, reason: 'route_not_allowed' } },
    { do: 'request', endpoint: 'ep-local', path: '/api/reader/v1/../session-lookup/v1/x', expect: { sent: false, reason: 'path_not_normal' } },
    { do: 'request', endpoint: 'ep-local', path: '//other.example.org/api/reader/v1/session', expect: { sent: false, reason: 'path_not_normal' } },
    { do: 'request', endpoint: 'ep-local', path: '/api/reader/v1/%2e%2e/x', expect: { sent: false, reason: 'path_not_normal' } },
    ctl({ do: 'request', endpoint: 'ep-local', path: '/api/reader/v1/session', expect: { sent: true } }),
  ]),
  T('A client of one Deployment never uses an endpoint, a grant or a catalogue of another, even when all three answer', ['neg-cross-deployment', 'ses-exchange-refusals', 'cat-deployment'], nat({ default_catalogue: 'cat-with-foreign-endpoint' }), [
    adv(300),
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ from: 'X2', jti: 'gx' }), expect: { accepted: false, refused: 'foreign_deployment' } },
    chk({ active: 'ep-local', status: { 'ep-foreign': 'refused' }, credentialed: { 'ep-foreign': 0 }, sessions: { 'ep-foreign': null }, switches: ['initial:ep-local'] }),
    ctl({ do: 'exchange', endpoint: 'ep-cloud', grant: grant({ jti: 'gy' }), expect: { accepted: true } }),
  ]),
]);

for (const [g, f] of Object.entries(files)) emit(`cases/${g}.json`, `${JSON.stringify(f, null, 1)}\n`);
