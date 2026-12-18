import { pub, pinOf, CONTRACT_VERSION } from '../../endpoint-discovery-reference.mjs';
const ROOT_N1 = pub('key-d1-n1');
// The cases of the endpoint discovery contract, first half: catalogue, trust, sessions. Imported by cases.mjs.
const ALL = ['ep-local', 'ep-cloud', 'ep-proxy'];
const nat = (extra = {}) => ({ client: 'native', enrolled: { via: 'ep-local', deployment: 'D1' }, login: ['ep-local'], ...extra });
const web = (at = 'ep-cloud', extra = {}) => ({ client: 'web', enrolled: { via: at, deployment: 'D1' }, login: [at], ...extra });
const bare = (extra = {}) => ({ client: 'native', ...extra });
const files = {};
const add = (group, prefix, list) => {
  files[group] = { contract: `mecon-endpoint-discovery/${CONTRACT_VERSION}`, synthetic: true, group, cases: list.map((c, i) => ({ id: `${prefix}-${String(i + 1).padStart(2, '0')}`, ...c })) };
};
const adv = (s, expect) => ({ do: 'advance', s, ...(expect ? { expect } : {}) });
const chk = (expect, extra = {}) => ({ do: 'check', expect, ...extra });
const ctl = (step) => ({ ...step, control: true });
const enrol = (via, expect, extra = {}) => ({ do: 'enrol', via, deployment: 'D1', expect, ...extra });
const serveCat = (endpoint, catalogue) => ({ do: 'serve_catalogue', endpoint, catalogue });
const down = (ep) => ({ do: 'net', target: ep, mode: 'refused' });
const T = (title, rules, setup, steps, control_exempt) => ({ title, ...(control_exempt ? { control_exempt } : {}), rules, setup, steps });

// ---------------------------------------------------------------- catalogue
add('catalogue', 'cat', [
  T('A catalogue signed by the Deployment root key is accepted at enrolment, and the endpoints it lists are adopted', ['cat-signed', 'cat-genesis'], bare(), [
    enrol('ep-local', { accepted: true, version: 1 }),
    chk({ state: 'probing', catalogue: { version: 1, state: 'valid', endpoints: ['ep-cloud', 'ep-local', 'ep-proxy'], error: null } }),
  ]),
  T('A catalogue altered after signing is refused at enrolment', ['cat-signed'], bare({ catalogue_at: { 'ep-local': 'cat-v1-tampered' } }), [
    enrol('ep-local', { accepted: false, reason: 'bad_signature' }),
    chk({ state: 'not_enrolled', catalogue: { version: null, state: 'none' } }),
    ctl(enrol('ep-cloud', { accepted: true, version: 1 })),
  ]),
  T('A catalogue of another Deployment, or one with the right Deployment id but another genesis key, is refused at enrolment', ['cat-deployment', 'cat-genesis', 'neg-cross-deployment'], bare({ catalogue_at: { 'ep-local': 'cat-foreign' } }), [
    enrol('ep-local', { accepted: false, reason: 'deployment_mismatch' }),
    serveCat('ep-local', 'cat-forged-id'),
    enrol('ep-local', { accepted: false, reason: 'genesis_mismatch' }),
    ctl(enrol('ep-cloud', { accepted: true, version: 1 })),
  ]),
  T('An origin that is not plain https, or carries a path, is refused', ['cat-origin', 'neg-internal'], bare({ catalogue_at: { 'ep-local': 'cat-http' } }), [
    enrol('ep-local', { accepted: false, reason: 'insecure_origin' }),
    serveCat('ep-local', 'cat-path'),
    enrol('ep-local', { accepted: false, reason: 'origin_has_path' }),
    ctl(enrol('ep-cloud', { accepted: true, version: 1 })),
  ]),
  T('A catalogue past its limits is refused: a repeated endpoint, too long a validity, too many endpoints, an unknown kind', ['cat-limits'], bare({ catalogue_at: { 'ep-local': 'cat-duplicate' } }), [
    enrol('ep-local', { accepted: false, reason: 'duplicate_endpoint' }),
    serveCat('ep-local', 'cat-too-long'),
    enrol('ep-local', { accepted: false, reason: 'validity_too_long' }),
    serveCat('ep-local', 'cat-nine'),
    enrol('ep-local', { accepted: false, reason: 'too_many_endpoints' }),
    serveCat('ep-local', 'cat-kind'),
    enrol('ep-local', { accepted: false, reason: 'unknown_kind' }),
    ctl(enrol('ep-cloud', { accepted: true, version: 1 })),
  ]),
  T('A newer catalogue is adopted; an older one is refused as a rollback and the held one stays; the same version again is accepted', ['cat-rollback', 'cat-refresh'], nat(), [
    adv(2),
    serveCat('ep-local', 'cat-v2'),
    { do: 'refresh_catalogue', expect: { version: 2, error: null } },
    serveCat('ep-local', 'cat-v1'),
    { do: 'refresh_catalogue', expect: { version: 2, error: 'rollback' } },
    serveCat('ep-local', 'cat-v2'),
    ctl({ do: 'refresh_catalogue', expect: { version: 2, error: null } }),
  ]),
  T('An endpoint dropped from the catalogue is forgotten: no probe, no session, and the session record is deleted', ['cat-update', 'cat-refresh'], nat(), [
    adv(2, { sessions: { 'ep-local': 'login', 'ep-cloud': 'exchange', 'ep-proxy': 'exchange' } }),
    serveCat('ep-local', 'cat-v3-no-proxy'),
    { do: 'refresh_catalogue', expect: { version: 3 } },
    chk({ catalogue: { version: 3, endpoints: ['ep-cloud', 'ep-local'] }, sessions: { 'ep-local': 'login', 'ep-cloud': 'exchange' }, status: { 'ep-local': 'up', 'ep-cloud': 'up' } }),
  ]),
  T('An instance the catalogue revokes is dropped at once; the active endpoint is not disturbed', ['cat-revoked', 'cat-refresh'], nat(), [
    adv(2, { active: 'ep-local', sessions: { 'ep-cloud': 'exchange' } }),
    serveCat('ep-local', 'cat-v3-revoked-cloud'),
    { do: 'refresh_catalogue', expect: { version: 3 } },
    chk({ active: 'ep-local', state: 'connected', catalogue: { endpoints: ['ep-local', 'ep-proxy'] }, sessions: { 'ep-local': 'login', 'ep-proxy': 'exchange' } }),
  ]),
  T('An endpoint of another Deployment inside a genuine catalogue is adopted and then refused by its identity, never used', ['neg-cross-deployment', 'id-proof'], nat({ default_catalogue: 'cat-with-foreign-endpoint' }), [
    adv(2, { active: 'ep-local', refused: { 'ep-foreign': 'deployment_mismatch' }, status: { 'ep-foreign': 'refused' }, credentialed: { 'ep-foreign': 0 } }),
    adv(120, { active: 'ep-local', sessions: { 'ep-foreign': null }, switches: ['initial:ep-local'] }),
  ], 'The endpoint really is another Deployment\'s, so there is no right answer it could give; the genuine endpoints beside it are the control.'),
  T('A newer catalogue is learnt within one probe interval from the version an endpoint names, even when the first endpoint is down', ['cat-refresh', 'id-catalogue-version'], nat(), [
    adv(2),
    down('ep-local'),
    serveCat('ep-cloud', 'cat-v2'),
    adv(16, { catalogue: { version: 2 } }),
  ]),
  T('A catalogue past its expiry is stale but its endpoints are still used; a fresh one clears it', ['cat-expiry'], nat({ default_catalogue: 'cat-short' }), [
    adv(2, { catalogue: { state: 'valid' } }),
    { do: 'jump', s: 7300, expect: { catalogue: { state: 'stale', version: 1 } } },
    adv(2, { catalogue: { state: 'stale' } }),
    serveCat('ep-local', 'cat-short'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'expired' } },
    serveCat('ep-local', 'cat-fresh'),
    ctl({ do: 'refresh_catalogue', expect: { version: 2, error: null } }),
    chk({ catalogue: { state: 'valid', version: 2 } }),
  ]),
  T('A catalogue long past its expiry is dead: no endpoint is used until the client is enrolled again', ['cat-expiry'], nat({ default_catalogue: 'cat-short' }), [
    adv(2, { active: 'ep-local' }),
    { do: 'jump', s: 7800000, expect: { catalogue: { state: 'dead' }, active: null, state: 'catalogue_dead' } },
    adv(40, { active: null, state: 'catalogue_dead' }),
    serveCat('ep-local', 'cat-late'),
    ctl(enrol('ep-local', { accepted: true, version: 2 })),
    adv(2, { catalogue: { state: 'valid' } }),
  ]),
  T('A root key rotation is accepted only through a chain of links, each signed by the key before it; the old key is then no longer the root', ['cat-rotation', 'cat-chain'], nat(), [
    adv(2),
    serveCat('ep-local', 'cat-v4-old-root'),
    ctl({ do: 'refresh_catalogue', expect: { version: 4, error: null } }),
    serveCat('ep-local', 'cat-rot-new'),
    { do: 'refresh_catalogue', expect: { version: 5, error: null } },
    chk({ catalogue: { root: ROOT_N1 } }),
    serveCat('ep-local', 'cat-v4-old-root'),
    { do: 'refresh_catalogue', expect: { version: 5, error: 'unknown_root' } },
  ]),
  T('A catalogue signed by a key with no chain from the held root is refused, and a chained one is accepted', ['cat-rotation', 'cat-signed'], nat(), [
    adv(2),
    serveCat('ep-local', 'cat-rot-unannounced'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'unknown_root' } },
    serveCat('ep-local', 'cat-rot-new'),
    ctl({ do: 'refresh_catalogue', expect: { version: 5, error: null } }),
  ]),
  T('A client enrolled after a rotation verifies the chain from the genesis key; a broken chain is refused', ['cat-chain', 'cat-rotation'], bare({ catalogue_at: { 'ep-local': 'cat-bad-chain' } }), [
    enrol('ep-local', { accepted: false, reason: 'bad_chain' }),
    serveCat('ep-local', 'cat-rot-new'),
    ctl(enrol('ep-local', { accepted: true, version: 5 })),
  ]),
  T('A different document under the version already held is refused, and the same one again is accepted', ['cat-rollback'], nat(), [
    adv(2),
    serveCat('ep-local', 'cat-v1-alt'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'version_conflict' } },
    chk({ catalogue: { endpoints: ['ep-cloud', 'ep-local', 'ep-proxy'] } }),
    serveCat('ep-local', 'cat-v1'),
    ctl({ do: 'refresh_catalogue', expect: { version: 1, error: null } }),
  ]),
  T('A client that was offline during a revocation learns of it from the first honest endpoint it reaches, before any credential goes to the revoked one', ['id-catalogue-version', 'cat-revoked'], nat({ enrolled: { via: 'ep-cloud', deployment: 'D1' }, catalogue_at: { 'ep-local': 'cat-v3-revoked-cloud' } }), [
    adv(2, { catalogue: { version: 3, endpoints: ['ep-local', 'ep-proxy'] }, credentialed: { 'ep-cloud': 0 }, requests: { 'ep-cloud': 0 }, active: 'ep-local' }),
  ]),
  T('An endpoint probed earlier in the round that the catalogue then revokes gets no credential either', ['id-catalogue-version', 'cat-revoked'], nat({ catalogue_at: { 'ep-cloud': 'cat-v3-revoked-local' } }), [
    adv(2, { catalogue: { version: 3, endpoints: ['ep-cloud'] }, credentialed: { 'ep-local': 0, 'ep-proxy': 0 }, active: 'ep-cloud' }),
  ]),
  T('Re-issuing a catalogue only to extend its expiry raises the version: at the same version it is refused, at a higher one it is accepted and the validity is longer', ['cat-rollback', 'cat-expiry'], nat(), [
    adv(2, { catalogue: { expires_at: 2592000 } }),
    serveCat('ep-local', 'cat-v1-ext-same'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'version_conflict' } },
    chk({ catalogue: { expires_at: 2592000 } }),
    serveCat('ep-local', 'cat-v2-ext'),
    ctl({ do: 'refresh_catalogue', expect: { version: 2, error: null } }),
    chk({ catalogue: { expires_at: 2593000 } }),
    { do: 'jump', s: 2592500, expect: { catalogue: { state: 'valid', version: 2 } } },
  ]),
  T('A public-form catalogue that lists a pinned key or an address literal is refused', ['cat-forms'], bare({ catalogue_at: { 'ep-local': 'cat-bad-public' } }), [
    enrol('ep-local', { accepted: false, reason: 'address_in_public_form' }),
    ctl(enrol('ep-cloud', { accepted: true, version: 1 })),
  ]),
  T('A caller with no session or invitation is given the public form; a signed-in caller or an invited one, the full form', ['cat-forms'], nat({ default_catalogue: 'cat-v2' }), [
    adv(2),
    { do: 'fetch_catalogue', endpoint: 'ep-local', expect: { form: 'public', endpoints: ['ep-cloud', 'ep-local', 'ep-proxy'] } },
    { do: 'fetch_catalogue', endpoint: 'ep-local', signed_in: true, expect: { form: 'full', endpoints: ['ep-cloud', 'ep-lan', 'ep-local', 'ep-proxy'] } },
    { do: 'fetch_catalogue', endpoint: 'ep-local', invitation: true, expect: { form: 'full', endpoints: ['ep-cloud', 'ep-lan', 'ep-local', 'ep-proxy'] } },
  ]),
  T('A refresh that is given the public form never removes an entry only the full form carries', ['cat-forms'], bare({ default_catalogue: 'cat-v2', enrolled: { via: 'ep-local', deployment: 'D1' } }), [
    adv(2, { catalogue: { version: 2, endpoints: ['ep-cloud', 'ep-lan', 'ep-local', 'ep-proxy'] } }),
    { do: 'refresh_catalogue', expect: { version: 2, error: null } },
    chk({ catalogue: { endpoints: ['ep-cloud', 'ep-lan', 'ep-local', 'ep-proxy'] } }),
  ]),
  T('A web client accepts a given Deployment id from its own origin on first contact, and pins the pair', ['cat-id-form', 'cat-given-pin'], { client: 'web', own_endpoint: 'ep-given' }, [
    { do: 'enrol', via: 'ep-given', deployment: 'D3', expect: { accepted: true, version: 1 } },
    chk({ state: 'probing', catalogue: { version: 1, state: 'valid', endpoints: ['ep-given'], error: null } }),
  ]),
  T('A given Deployment id on first contact is refused from any source but the web client\'s own origin, and by a client that has no own origin', ['cat-id-form', 'cat-given-pin'], { client: 'web', own_endpoint: 'ep-given' }, [
    { do: 'enrol', via: 'ep-given-b', deployment: 'D3', expect: { accepted: false, reason: 'given_id_unpinned' } },
    chk({ state: 'not_enrolled', catalogue: { version: null, state: 'none' } }),
    ctl({ do: 'enrol', via: 'ep-given', deployment: 'D3', expect: { accepted: true, version: 1 } }),
  ]),
  T('A native client refuses a given Deployment id on first contact whatever endpoint serves it', ['cat-id-form', 'cat-given-pin'], bare(), [
    { do: 'enrol', via: 'ep-given', deployment: 'D3', expect: { accepted: false, reason: 'given_id_unpinned' } },
    chk({ state: 'not_enrolled', catalogue: { version: null, state: 'none' } }),
    serveCat('ep-local', 'cat-d1-explicit'),
    ctl(enrol('ep-local', { accepted: true, version: 1 })),
  ]),
  T('Once a given pair is pinned, a catalogue with another id, another genesis key or another id form is refused and the held one stays; the same pair is accepted', ['cat-given-pin'], { client: 'web', own_endpoint: 'ep-given', enrolled: { via: 'ep-given', deployment: 'D3' }, login: ['ep-given'] }, [
    adv(2),
    serveCat('ep-given', 'cat-g-other-id'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'pinned_pair_mismatch' } },
    serveCat('ep-given', 'cat-g-other-genesis'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'pinned_pair_mismatch' } },
    serveCat('ep-given', 'cat-g-labelled-derived'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'pinned_pair_mismatch' } },
    serveCat('ep-given', 'cat-g2'),
    ctl({ do: 'refresh_catalogue', expect: { version: 2, error: null } }),
  ]),
  T('The pinned pair of a given id is the Deployment id and its genesis key, not its root key: a client enrolled after a root rotation keeps accepting the same pair', ['cat-given-pin', 'cat-rotation'], { client: 'web', own_endpoint: 'ep-given', catalogue_at: { 'ep-given': 'cat-g-rot' }, enrolled: { via: 'ep-given', deployment: 'D3' }, login: ['ep-given'] }, [
    adv(2, { catalogue: { version: 3 } }),
    serveCat('ep-given', 'cat-g-other-genesis'),
    { do: 'refresh_catalogue', expect: { version: 3, error: 'pinned_pair_mismatch' } },
    serveCat('ep-given', 'cat-g-rot-2'),
    ctl({ do: 'refresh_catalogue', expect: { version: 4, error: null } }),
  ]),
  T('A client that pinned a derived Deployment id refuses a catalogue that names the same id as given with another genesis key', ['cat-given-pin', 'cat-genesis'], nat(), [
    adv(2),
    serveCat('ep-local', 'cat-forged-id-given'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'pinned_pair_mismatch' } },
    serveCat('ep-local', 'cat-v2'),
    ctl({ do: 'refresh_catalogue', expect: { version: 2, error: null } }),
  ]),
  T('A derived Deployment id is checked as before, declared or not: an id that is not the hash of the genesis key is refused, also when the catalogue does not say it is given', ['cat-id-form', 'cat-genesis'], { client: 'web', own_endpoint: 'ep-given', catalogue_at: { 'ep-given': 'cat-forged-id-explicit' } }, [
    { do: 'enrol', via: 'ep-given', deployment: 'D1', expect: { accepted: false, reason: 'genesis_mismatch' } },
    serveCat('ep-given', 'cat-g-unlabelled'),
    { do: 'enrol', via: 'ep-given', deployment: 'D3', expect: { accepted: false, reason: 'genesis_mismatch' } },
    serveCat('ep-given', 'cat-d1-explicit'),
    ctl({ do: 'enrol', via: 'ep-given', deployment: 'D1', expect: { accepted: true, version: 1 } }),
  ]),
  T('An id form the client does not know is refused, at enrolment and on refresh', ['cat-id-form'], bare({ catalogue_at: { 'ep-local': 'cat-id-form-unknown' } }), [
    enrol('ep-local', { accepted: false, reason: 'unknown_id_form' }),
    serveCat('ep-local', 'cat-v1'),
    ctl(enrol('ep-local', { accepted: true, version: 1 })),
    adv(2),
    serveCat('ep-local', 'cat-id-form-unknown'),
    { do: 'refresh_catalogue', expect: { version: 1, error: 'unknown_id_form' } },
  ]),
]);

// ---------------------------------------------------------------- identity and trust
const rogueCase = (title, as, reason, rule, ep = 'ep-cloud', first = false) => T(title, ['id-proof', rule], nat({ default_catalogue: 'cat-v1' }), [
  ...(first ? [adv(2, { status: { [ep]: 'up' } })] : []),
  { do: 'serve_identity', endpoint: ep, as },
  adv(first ? 16 : 2, { status: { [ep]: 'refused' }, refused: { [ep]: reason }, ...(first ? {} : { credentialed: { [ep]: 0 } }) }),
  { do: 'clear_identity', endpoint: ep },
  ctl(adv(16, { status: { [ep]: 'up' }, refused: {} })),
]);
add('trust', 'tr', [
  rogueCase('An endpoint that advertises a catalogue version it cannot show is refused and gets nothing', { catalogue_version: 9 }, 'catalogue_unproven', 'id-catalogue-version'),
  T('The identity route answers 600 requests a minute per source and then 429; one source does not use up another\'s share', ['id-rate'], nat(), [
    { do: 'identity_requests', endpoint: 'ep-local', source: 'other', n: 700, expect: { answered: 600, throttled: 100, retry_after: 60 } },
    adv(2, { status: { 'ep-local': 'up' } }),
    { do: 'jump', s: 60 },
    { do: 'identity_requests', endpoint: 'ep-local', source: 'other', n: 1, expect: { answered: 1, throttled: 0 } },
  ]),
  T('A client that is answered 429 on the identity route is not told the instance is down; it asks again after Retry-After', ['id-rate'], nat(), [
    { do: 'identity_requests', endpoint: 'ep-local', source: 'client', n: 600, expect: { answered: 600, throttled: 0 } },
    adv(2, { status: { 'ep-local': 'unknown' } }),
    adv(60, { status: { 'ep-local': 'up' } }),
  ]),
  T('An endpoint that is up stays up when it answers 429; the next probe waits Retry-After', ['id-rate'], nat(), [
    adv(2, { status: { 'ep-local': 'up' }, active: 'ep-local' }),
    { do: 'identity_requests', endpoint: 'ep-local', source: 'client', n: 600, expect: { answered: 599, throttled: 1, retry_after: 59 } },
    adv(16, { status: { 'ep-local': 'up' }, active: 'ep-local', probes: { 'ep-local': 2 } }),
    adv(60, { status: { 'ep-local': 'up' }, active: 'ep-local', probes: { 'ep-local': 4 } }),
  ]),
  T('An endpoint that answers only 429 stays up for the down window and is then counted down, so a failover does not pick it', ['id-rate'], nat({ login: ALL }), [
    adv(2, { active: 'ep-local', status: { 'ep-cloud': 'up' } }),
    { do: 'net', target: 'ep-cloud', mode: 'throttle' },
    adv(45, { status: { 'ep-cloud': 'up' } }),
    adv(15, { status: { 'ep-cloud': 'down' } }),
    down('ep-local'),
    adv(2, { active: 'ep-proxy', switches: ['initial:ep-local', 'failover:ep-proxy'] }),
  ]),
  T('The active endpoint that answers only 429 is counted down after the window and the client fails over', ['id-rate', 'sw-failover'], nat({ login: ALL }), [
    adv(2, { active: 'ep-local' }),
    { do: 'net', target: 'ep-local', mode: 'throttle' },
    adv(45, { active: 'ep-local', status: { 'ep-local': 'up' } }),
    adv(15, { active: 'ep-cloud', status: { 'ep-local': 'down' }, switches: ['initial:ep-local', 'failover:ep-cloud'] }),
  ]),
  T('An endpoint that is down is not brought up by a 429, and comes up at the first answer after Retry-After', ['id-rate'], nat(), [
    { do: 'net', target: 'ep-local', mode: 'refused' },
    adv(50, { status: { 'ep-local': 'down' } }),
    { do: 'net', target: 'ep-local', mode: 'ok' },
    { do: 'identity_requests', endpoint: 'ep-local', source: 'client', n: 600, expect: { answered: 600, throttled: 0 } },
    adv(16, { status: { 'ep-local': 'down' } }),
    adv(60, { status: { 'ep-local': 'up' } }),
  ]),
  T('Every configured endpoint is proven by a challenge before any credential is sent to it', ['id-proof'], nat(), [
    adv(1, { status: { 'ep-local': 'up', 'ep-cloud': 'up', 'ep-proxy': 'up' }, refused: {} }),
  ]),
  rogueCase('An endpoint that signs with a key the catalogue does not list is refused', { key: 'key-rogue' }, 'bad_signature', 'id-refusals'),
  rogueCase('An endpoint that answers as another instance is refused', { instance: 'C9' }, 'instance_mismatch', 'id-refusals'),
  rogueCase('An endpoint that answers as another Deployment is refused', { deployment: 'D2' }, 'deployment_mismatch', 'id-refusals'),
  rogueCase('An endpoint that relays the genuine answer of another endpoint is refused: the signed host is not the origin probed', { relay_of: 'ep-local' }, 'host_mismatch', 'id-refusals', 'ep-proxy'),
  rogueCase('An endpoint that repeats an earlier answer is refused: the signed nonce is not the challenge', { replay: true }, 'nonce_mismatch', 'id-refusals', 'ep-cloud', true),
  T('A native client pins a local endpoint by public key; a changed key is refused and nothing is sent', ['tls-pin', 'id-refusals'], nat({ default_catalogue: 'cat-v2' }), [
    { do: 'swap_pin', endpoint: 'ep-lan', spki: pinOf('other') },
    adv(2, { status: { 'ep-lan': 'refused', 'ep-local': 'up' }, refused: { 'ep-lan': 'pin_mismatch' }, credentialed: { 'ep-lan': 0 } }),
    { do: 'swap_pin', endpoint: 'ep-lan', spki: pinOf('lan') },
    ctl(adv(16, { status: { 'ep-lan': 'up' }, refused: {} })),
  ]),
  T('A web client cannot pin: a pinned endpoint is unsupported, not down, and the others work', ['tls-web'], web('ep-cloud', { default_catalogue: 'cat-v2' }), [
    adv(2, { status: { 'ep-lan': 'unsupported', 'ep-cloud': 'up', 'ep-proxy': 'up' }, active: 'ep-cloud' }),
    adv(120, { status: { 'ep-lan': 'unsupported' }, active: 'ep-cloud', switches: ['initial:ep-cloud'] }),
  ]),
]);

// ---------------------------------------------------------------- sessions
const grant = (extra) => ({ from: 'L1', aud: 'C1', user: 'u1', jti: 'g1', ...extra });
add('sessions', 'ses', [
  T('A native client keeps a session for every endpoint it may fail over to, each obtained by an exchange from the active one', ['ses-exchange', 'ses-per-endpoint'], nat(), [
    adv(2, { active: 'ep-local', state: 'connected', sessions: { 'ep-local': 'login', 'ep-cloud': 'exchange', 'ep-proxy': 'exchange' } }),
  ]),
  T('A session id is sent only to the endpoint that issued it', ['ses-per-endpoint', 'neg-cookie'], nat(), [
    adv(20),
    chk({ sids_seen: { 'ep-cloud': ['C1-s1'], 'ep-local': ['L1-s1'], 'ep-proxy': ['L1-s2'] } }),
  ]),
  T('A grant is refused when it is for another audience, expired, replayed, from an unknown or foreign instance, or forged; a good one is accepted', ['ses-exchange-refusals'], nat({ reach: ['ep-local', 'ep-proxy'] }), [
    adv(2, { sessions: { 'ep-cloud': null } }),
    { do: 'roam', reach: ALL },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ aud: 'L1' }), expect: { accepted: false, refused: 'wrong_audience' } },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ ttl_s: -1 }), expect: { accepted: false, refused: 'grant_expired' } },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ from: 'Z9', key: 'key-z9' }), expect: { accepted: false, refused: 'unknown_issuer' } },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ from: 'X2' }), expect: { accepted: false, refused: 'foreign_deployment' } },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ key: 'key-rogue' }), expect: { accepted: false, refused: 'bad_signature' } },
    ctl({ do: 'exchange', endpoint: 'ep-cloud', grant: grant(), expect: { accepted: true } }),
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant(), expect: { accepted: false, refused: 'grant_replayed' } },
  ]),
  T('A grant for a user disabled at the target is refused there, and only there', ['ses-exchange-refusals', 'ses-revocation'], nat({ reach: ['ep-local', 'ep-proxy'] }), [
    adv(2),
    { do: 'roam', reach: ALL },
    { do: 'disable_user', instance: 'C1', user: 'u1' },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ jti: 'g2' }), expect: { accepted: false, refused: 'user_not_authorized' } },
    { do: 'converge' },
    chk({ sessions: { 'ep-local': 'login' } }),
    { do: 'exchange', endpoint: 'ep-proxy', grant: grant({ aud: 'L1', jti: 'g3' }), expect: { accepted: false, refused: 'user_not_authorized' } },
    ctl({ do: 'exchange', endpoint: 'ep-cloud', grant: grant({ jti: 'g4', user: 'u2' }), expect: { accepted: true } }),
  ]),
  T('A user disabled at one instance loses the session there at the next probe, and the exchange there is refused; the other endpoints keep theirs', ['ses-revocation'], nat(), [
    adv(2, { sessions: { 'ep-cloud': 'exchange' } }),
    { do: 'disable_user', instance: 'C1', user: 'u1' },
    adv(16, { active: 'ep-local', sessions: { 'ep-local': 'login', 'ep-cloud': null, 'ep-proxy': 'exchange' }, exchange_errors: ['ep-cloud:user_not_authorized'] }),
    { do: 'converge' },
    chk({ sessions: { 'ep-cloud': null } }),
  ]),
  T('Signing out revokes the session at every reachable endpoint and queues the rest, retried when they answer', ['ses-revocation'], nat(), [
    adv(2, { sessions: { 'ep-cloud': 'exchange', 'ep-proxy': 'exchange' } }),
    { do: 'net', target: 'ep-cloud', mode: 'blackhole' },
    { do: 'logout', expect: { revoked: ['ep-local', 'ep-proxy'], pending: ['ep-cloud'] } },
    chk({ state: 'needs_signin', sessions: { 'ep-local': null, 'ep-cloud': null, 'ep-proxy': null } }),
    { do: 'net', target: 'ep-cloud', mode: 'ok' },
    adv(20, { pending_revoke: [] }),
  ]),
  T('A peer cut off from the others longer than the staleness limit refuses to issue or accept exchanges and to send from an exchanged session; its own sign-in still works', ['ses-stale'], nat(), [
    adv(2, { sessions: { 'ep-cloud': 'exchange' } }),
    { do: 'partition' },
    { do: 'jump', s: 3700, expect: { state: 'connected' } },
    adv(2),
    { do: 'login', endpoint: 'ep-local', expect: { accepted: true } },
    { do: 'exchange', endpoint: 'ep-cloud', grant: grant({ jti: 'g9' }), expect: { accepted: false, refused: 'authorization_stale' } },
    { do: 'heal' },
    ctl({ do: 'exchange', endpoint: 'ep-cloud', grant: grant({ jti: 'g10' }), expect: { accepted: true } }),
  ]),
  T('An exchanged session ends within twelve hours and is exchanged again from the active endpoint', ['ses-lifetime'], nat(), [
    adv(2, { sessions: { 'ep-cloud': 'exchange' } }),
    { do: 'jump', s: 43300, expect: { sessions: { 'ep-local': 'login', 'ep-cloud': null } } },
    adv(40, { sessions: { 'ep-local': 'login', 'ep-cloud': 'exchange' } }),
  ]),
  T('A web client holds a session per origin it signed in at; it does not exchange silently, and an origin with none needs a sign-in', ['ses-reauth', 'web-navigate'], web('ep-cloud'), [
    adv(2, { active: 'ep-cloud', sessions: { 'ep-cloud': 'login', 'ep-local': null, 'ep-proxy': null } }),
    { do: 'net', target: 'ep-cloud', mode: 'refused' },
    adv(2, { active: 'ep-proxy', state: 'needs_signin', sessions: { 'ep-proxy': null } }),
    { do: 'login', endpoint: 'ep-proxy', expect: { accepted: true } },
    chk({ state: 'connected', sessions: { 'ep-proxy': 'login' } }),
  ]),
  T('With no session at the endpoint left, the client asks for a sign-in; it keeps the drafts and sends nothing', ['ses-reauth', 'cmd-draft'], web('ep-cloud'), [
    adv(2, { active: 'ep-cloud' }),
    { do: 'draft', id: 'd1' },
    { do: 'net', target: 'ep-cloud', mode: 'refused' },
    adv(2, { active: 'ep-proxy', state: 'needs_signin' }),
    { do: 'send', attempt: 'a1', draft: 'd1', expect: { posted: false, reason: 'needs_signin' } },
    chk({ drafts: ['d1'], attempts: {}, instances: { L1: { posts: {} } } }),
  ]),
  T('An instance that loses its sessions in a restart is signed in again by an exchange from another endpoint', ['ses-exchange', 'ses-per-endpoint'], nat({ login: ['ep-local', 'ep-cloud'] }), [
    adv(2, { active: 'ep-local' }),
    { do: 'instance', instance: 'C1', state: 'down' },
    { do: 'instance', instance: 'C1', state: 'up', lose_sessions: true },
    adv(40, { sessions: { 'ep-cloud': 'exchange' } }),
  ]),
]);
for (const f of Object.values(files)) for (const c of f.cases) void c;
export { files, ALL, nat, web, bare, add, adv, chk, ctl, enrol, serveCat, T, grant, down };
