# Reader API v1 conformance cases

Replayable cases for `../openapi.yaml`. A Backend that claims to serve the Reader API replays every case and passes each one. Every name, address, key prefix and id here is made up.

What several peers of one Deployment do about the same send attempt (its identity across peers, which one transmits, a partition, compatibility) is the shared [cross-peer sends](../../cross-peer-sends/v1/README.md) rule; the cases here describe one Backend and are unchanged by it.

`contracts/validate.mjs` checks the cases against the document, so a case cannot expect a status, schema or header the document does not declare. Every operation has at least one case. The replay itself belongs to each implementation's own test suite.

## Files

- `cases.schema.json`: the shape of a case file.
- `worlds.json`: the precondition worlds the cases start from (users, fleets, devices, identities, contacts, channels, messages, switches), and the runner actions a case may take.
- `session.json`, `devices.json`, `messaging.json`, `send.json`, `events.json`, `leases.json`: one file of cases per group, in the `two-fleets` world.
- `identities.json`, `budget.json`, `scope.json`, `paths.json`, `history.json`, `compat.json`, `relay.json`: the chat send extensions (draft 12), 95 cases in the `chat-send` world, 26 of them the relay path; see below.
- `contacts.json`, `channels.json`: the contact and channel writes (draft 13), in the `contact-channel-writes` world.
- `push.json`: Web Push (draft 14), in the `web-push` world; see below.
- `offers.json`: device assignment offers (draft 16), in the `assignment-offers` world; see below.
- `session.json` cases `session-19` to `session-29` test the link pages and the confirmation code (drafts 18 and 19): opening a link approves nothing; a login link's confirmation signs in no one and the Reader that asked needs the code; five wrong codes end the request; a code before approval is `not_approved`; a mailed invitation activates and signs in no one; a printed bearer link signs the confirming browser in with a 303; a foreign Origin is refused; a well-formed request id never issued, still young, reads `pending` and its code is `not_approved`, as for an address with no account (no account oracle), while a malformed or too old one reads `expired` and its code is `not_found`. `session-06` and `session-07` follow the code: no poll sets the cookie. The actions `approve-login` (with `capture`, the code), `login-link`, `sign-in-link`, `invite-link` and `unissued-request-id` (a well-formed request id never issued, started `age_s` seconds ago) capture by the implementation's own test means. A page's body is checked as HTML (`HtmlPage`), never by its words.
- `session.json` case `session-30` tests agent tokens (draft 20): the action `agent-token` gives a client an agent token of an Instance Admin (`dora` of `fleet-roles`) by the implementation's own means, which it then presents as `Authorization: Bearer` instead of a cookie. Its `GET /session` answers `credential: agent_token` and no `csrf_token` (the `Session` schema requires `csrf_token` exactly when `credential` is absent), it reads like the cookie session of the same user, and its `POST /logout` is 403 `forbidden` and changes nothing. A runner that cannot issue an agent token reports the case as not applicable.
- `session.json` cases `session-17` and `session-18` test the session roles (draft 15) in the `fleet-roles` world: `two-fleets` where alice owns fleet `north`, dora is an Instance Admin, and frank is an ordinary `north` member with a conversation of his own, so the cases test the roles inside one fleet as well as across fleets.

## Replaying a case

1. **World.** Build the case's `world` from `worlds.json` in a fresh state, with both switches on. Map each symbolic name to whatever the implementation stores. Ids are the implementation's own: cases never assume one, and read them from responses instead.
2. **Clients.** `as` names a client: a cookie jar that persists for the whole case. A step without `as` uses a fresh anonymous client. The `sign-in` action gives a client a session by the implementation's own means, since the magic link is out of band.
3. **Requests.** Send the `operation` with its `path`, `query`, `headers` and `body`. `${name}` is replaced by an earlier capture: a whole-string value becomes the captured JSON value; inside a path it is the string.
   - **Origin.** `same` sends the Reader's own origin, `foreign` a different one, and `absent` none.
   - **CSRF.** On operations with an `X-CSRF-Token` parameter, `valid` sends the client's token from `GET /session` (the last one it read, when `GET /session` cannot answer, as during `session-authority-down`), `wrong` a different string of the same length, and `absent` none. A client that has no token to send (it never had a session, or its session ended) sends, for `valid` and `wrong`, a made-up token of valid form instead (`csrf_synthetic_no_session`): a Backend cannot judge it without resolving the session, so the cases pin no order between the CSRF check and session resolution.
4. **Expectations.**
   - `status` must equal.
   - The body must validate against the component `schema` (none for `null`).
   - Each `headers` entry is `present`, `absent` or an exact value; names are case-insensitive.
   - Each `body` pointer must equal its value.
   - Each `match` counts the items of the array at `at` whose pointers all equal the `where` values, and needs `count` exactly or `at_least`.
5. **Streams.** For an event stream, read the frames the Backend holds for that cursor and stop once caught up (at the first heartbeat, or after a short bound). Every `data:` frame must validate against `schema`, and `stream.match` counts frames (`at: ""`).
6. **Leases.**
   - `lease` decodes `token`, finds its `key_id` in `keys` (a pointer into this response or a capture), and verifies the Ed25519 signature as `LeaseToken` describes.
   - It checks `user_id`, that the lifetime is at most `max_lifetime_s`, and that every identity's operations include or exclude the listed ones.
7. **Session outages and revocations.** `session-authority-down` makes the Backend unable to establish who any session is, until `session-authority-up`. A client's cookie jar applies whatever `Set-Cookie` the Backend sends, so a session that works again afterwards proves no answer during the outage cleared the cookie. `end-session` ends a client's session on the server while the client keeps its cookie.
8. **Observations.** An `observe` step reads what the world's synthetic outside party has received so far, as a list of records (the `pushes` the push service accepted, for example). The world names the observables it offers, and `observables` in `worlds.json` declares each one's fields. `expect.count` must equal the number of records, and each `expect.match` counts the records whose pointers all equal the `where` values (`at` is always `""`, the list itself). An implementation observes with a stand-in for that party (for pushes, a push service on an allowed host that decrypts what it receives with the subscription's keys). A runner that cannot observe it reports the case as not applicable, never as passed.
9. **Captures.** `capture` stores a value from the response for later steps: a JSON pointer, or `{at, where, field}` for the first matching array item. A capturing action (`events-checkpoint`, `approve-login`, `login-link`, `sign-in-link`, `invite-link`, `unissued-request-id`) stores its result under its `capture` name.

**Not covered yet:** an open stream receiving `session_revoked` when its session is revoked. A case's stream read stops once caught up, so it cannot hold a stream open across an action; `events-05` covers what follows instead (the old session cannot open the stream again). Like the observation cases' `access_revoked`, it needs a runner that holds a stream open across an action. The Reader API document still requires the envelope.

A case whose action the implementation cannot express (for example `lease_signing: absent` on a Backend that always offers leases) is reported as not applicable, never as passed.

A case fails at its first unmet expectation. Order within a case matters; cases are independent of each other.

## Chat send extension cases

The extension files test what [the extension section of the contract text](../../../../docs/READER_API_CONTRACT.md#chat-send-extensions-m4-draft) states: primary and receive-only identities, the byte budget, region scopes, the two paths, compatibility, and the relay path.

- **World.** `chat-send` is `two-fleets` with a synthetic radio profile (`radio` and `scopes` in `worlds.json`) that fixes the numbers the cases rely on: a native payload of 100 bytes, 4 bytes of framing, a 2-byte separator after a sender label, and three scopes with their own overhead. An implementation maps the profile onto its own limits for the replay; the real numbers of a firmware are its own, and a case never states them. Alice has four identities on her one Companion: a primary, a second that may send, a delegated one that only receives, and one whose device is absent.
- **Actions.** `observe-echo` and `observe-ack` (by packet hash, captured from the history), `transmit-pending` and the `transmission` switch (`held`) model delivery evidence; see `worlds.json`.
- **Relay.** `relay.json` tests the relay path of the section's relay subsection: the world adds repeaters (`north_repeater` online, `north_repeater_spare` offline, `south_repeater` online, and `shared_repeater`, owned by the south fleet and only shared into the north fleet), and five actions: `set-reachability` (a Companion or repeater is `online` or `offline`; how a Backend judges that is its own), `set-duty-cycle` (a repeater is `exhausted` or `open`; the Backend learns of it from the repeater's refusal when it sends, so a case reads an attempt only after the send was tried), `set-owner` (moves a repeater to another fleet or to `shared`), `expire-held` (the lifetime of every held attempt has ended; no case pins a duration) and `set-already-heard` (the next relayed send is answered "already heard"). A relayed attempt names its repeater in `status_evidence.relay_origin`, a held one gives `expires_at`, and the history message names `relay_origin`, `null` when the own Companion sent; an attempt's `path` stays `backend`. A runner that cannot make a device offline or a repeater out of duty reports those cases (all but `relay-01`) as not applicable.
- **Action.** `observe-outbound` makes the Backend observe a message the Companion transmitted by itself (no attempt, no client attempt id). A runner that cannot express it reports the one case that uses it as not applicable.
- **Captures in selectors.** A `where` of a capture may use `${name}`, as a `match` does.
- **What each case reads.** A case that records or refuses a send reads the conversation's history afterwards, so that "nothing was recorded" and "one message, not two" are observed, not assumed.
- **Automatic reports and their residual risk.** The Reader reports a direct send automatically when signed in (owner decision, 2026-12-03), so a report discloses to the user's own Backend a message it may never have observed. The cases check what the contract can express: a report needs the session, is readable only by those who could read the conversation, links on packet evidence only, and lists only a send that went out. Where it travels between peers, and what the Reader queues while signed out, are not expressible here and are stated in the contract text as safeguards and a recorded residual risk.
- **Not yet passing.** A Backend that does not serve the extensions fails most of these cases; that is expected and is recorded as a strict expected failure, never as a pass. A Backend that serves no extension passes the six that need only refusals it already gives. `contracts/` executes every case against a reference model (`reader-chat-send-reference.mjs`), with the no-duplicate-transmission and one-message invariants checked after every step.

## Web Push cases

`push.json` tests the Web Push section of the contract (draft 14), 40 cases in the `web-push` world (`chat-send` with a push service allowlist, `push_hosts`, and the `pushes` observable).

- **Actions.** `receive-direct` and `receive-channel` bring in a new inbound message; `renew-session` gives a sign-in a new session id (the subscription follows it); `end-session` ends it (the subscription goes); `push-service-gone` makes the push service answer 410; `rotate-push-key` replaces the VAPID key; the `web_push` and `push_throttle` switches turn the capability and the test push throttle on or off.
- **What is observed.** Each push record is the decrypted `PushPayload` plus what the push service sees in the clear (`topic`, `urgency`, `ttl`) and the payload size. The cases pin when a push goes out (a new inbound message, the preferences, a mute, the user's own message never), to which subscriptions (the user's live ones only), what it carries (the sender label and the text as the conversation view shows them, cut and marked `truncated` past the size limit) and that the Topic is no id.
- **What `contracts/` adds.** The reference model (`reader-push-reference.mjs`) executes every case, and after every step checks that no push exceeds 3000 bytes, carries a subscription key or goes to a user who cannot read its conversation, that no Topic contains an id, that no answer carries an auth secret, and that no subscription outlives its session, shares an endpoint or names a host off the allowlist.

## Device assignment offer cases

`offers.json` tests the "Device assignment offers" section of the contract (draft 16), 15 cases in the `assignment-offers` world: the `north` fleet's owner has offered four Companions, three to one member (one of them already the other member's) and one to the other member, and one of the Companions carries an identity that becomes the member's on an accept. The world has a clock (`now`); an offer is expired once the clock reaches its `expires_at`.

- **Actions.** `advance-clock` moves the clock forward with no sweep, so a Backend that expires offers only by a periodic sweep fails; `expire-offers` is such a sweep, ending every pending offer; `withdraw-offer` is the offerer withdrawing one offer of the world; `lose-assign-right` takes a fleet from its owner, so they hold `device.assign` on none of its devices; the `assignment_offers` switch turns the capability off.
- **What each case reads.** A case that accepts an offer reads `GET /devices` afterwards, and so does a case that is refused an accept, so that "the device is assigned" and "nothing changed" are observed, not assumed. The offer's `device.id` is captured and matched against `GET /devices` and `GET /identities`.
- **What `contracts/` adds.** The reference model (`reader-offers-reference.mjs`) executes every case, and after every step checks that an assignment changes only by an accepted offer, that no offer is accepted after its offerer lost the right or takes a device another account held, that a device has at most one pending offer, that a final state stays final, and that no answer carries an email address or names an offerer by one or by its local part.

## Adding a case

Each case needs a new id within its group (`<group>-NN`). A request that deliberately breaks the request schema sets `invalid: true` and expects 422; the validator checks that the body really fails. A `count: 0` match proves nothing on an empty array, so it always sits beside a match at the same `at` that needs at least one item; the validator enforces this. An implementation's runner maps new actions or worlds, so add those sparingly and describe them in `worlds.json`.
