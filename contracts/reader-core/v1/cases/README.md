# Reader core v1 conformance cases

Replayable cases for `../openapi.yaml`. A core that claims to serve it replays every case in its own CI and passes each one; the facade replays them against a stub core over HTTP and against its fake core (`reader-backend/tests/test_core_cases.py`). Every name, origin, token and id here is made up.

The format and the replay rules are the Reader API's, in [`../../../reader-api/v1/cases/README.md`](../../../reader-api/v1/cases/README.md), as session lookup uses them ([`../../../session-lookup/v1/cases/README.md`](../../../session-lookup/v1/cases/README.md)): worlds, requests, expectations, captures and lease checks work the same way. `contracts/validate.mjs` checks these cases against this document: each request body matches its operation's request schema (or is marked `invalid` and must fail it and expect 422), every expected status is declared with that schema, every capture is defined before use, every world action exists with its arguments, and every operation has at least one case.

## Differences from the Reader API's format

- There are no clients, cookies, Origin modes or CSRF tokens: the facade has already resolved the session. A request is the operation's JSON body, written out in the case.
- The caller reference is built in the body from two captures: `issue-session` captures the session's `session_ref`, `user-id` captures the user's `user_id`. A case assumes no id: every id it uses (identities, contacts, channels, conversations, messages, attempts, cursors) is captured from an earlier answer.
- `service_token` on a request is `valid` (default: the deployment's token), `absent` (no `Authorization` header) or `wrong` (a different string).
- `core-degraded` makes the core unable to answer anything until `core-recovered`.
- `exhaust-login-limit` uses up the core's login limit for one `client_address`. Every address in the cases is from the documentation ranges (`192.0.2.0/24`, `2001:db8::/32`).

## Replay rules

1. Each case starts from a fresh copy of its world, with both switches on.
2. Steps run in order; the first unmet expectation fails the case.
3. An expectation checks the status, that the status is declared for the operation, the body against the named schema (`null`: no body), each `body` pointer's exact value, each `match` count, and a `lease` check (the token verifies under the listed keys, its payload is a `LeasePayload` for `user_id`, lives at most `max_lifetime_s`, and its identities carry the listed operations).
4. A case or step a core cannot express is reported not applicable with its reason, never passed.
5. A world's `public_key_prefix` is the start of the identity's key, not its required length: a core returns any prefix the schema allows (2 to 16 hex characters), so cases find an identity by its `display_name`.

**Optional case.** `leases-03` (`lease_signing: absent`: a core that does not issue leases answers 404 on both lease operations) applies only to a core that can run without leases. A core that always offers leases reports it not applicable; every other case is required.

## Files

- `cases.schema.json`: the shape of a case file.
- `worlds.json`: the `two-fleets` world, with a synthetic radio profile for the budget cases (alice and carol in two fleets, a device and an identity each, a direct-message thread each, one shared channel and one private channel per fleet; dora in alice's fleet with no device and no identity; bram in alice's fleet with a Companion and three identities: one that sends, a receive-only delegate and a spare that no Companion carries) and the runner actions.
- `transport.json`, `session.json`, `reads.json`, `send.json`, `extensions.json`, `events.json`, `leases.json`: the cases.
- `worlds.json` also holds the `chat-send` world of `extensions.json`: two Companions, region scopes with a per-scope budget, a contact one Companion holds and another does not.

## What the cases cover

- **Transport:** 401 `service_unauthorized` with the header absent and wrong (nothing recorded behind it); 422 `malformed_request`, fixed body, for a `limit` of 0 or 201, a 513-character cursor, an unknown member, a missing or partial caller, a short login request id, a `client_address` that is not an IP literal or is missing, and a `wait_s` above 25 or below 0; 503 `core_unavailable` on every kind of operation, and recovery; the order 401, then 422, then 503, then `session_ended`.
- **Session:** health; a login approved once then `delivered`; login start and poll over the limit for their `client_address` answer 429 `rate_limited` while another address is served; the Origin rule (trailing slash, same-origin with no or a foreign Origin, refusals); a login for no account reads like one for an account; logout ends the session and repeats as 204; `session_ended` for a session ended elsewhere, expired, or named with another user's id or an id never issued, before any scope check; logout ends nothing when the user and session do not match.
- **Reads and scope:** devices, identities, channels and contacts per user and fleet; another user's conversation, messages, mark-read and attempt answer exactly as a missing one (404 `not_found`); paging conversations and messages by cursor to a null `next_cursor`; a cursor the core cannot decode for that list is 422 `invalid`; mark read moves the owner's mark and refuses an `up_to` from another conversation.
- **Sends:** 201 for a new attempt, 200 and the same attempt for a repeat, 409 for the same id with another request, ids scoped per user, `sending_disabled` with nothing recorded; another user's identity, a missing identity and an out-of-scope contact or channel all answer the identical 404 `not_found` with nothing recorded; a send to the shared channel is accepted (whether it is listed as a conversation is not asserted: the core lists one once it holds a message); empty or non-text content and an unknown target kind are 422 `invalid`, a broken envelope 422 `malformed_request`; a text one byte over the world's budget (94 bytes of direct-message text under its synthetic radio profile) is 422 `over_budget` with the `budget` and `used_bytes` and nothing recorded (the same attempt id then accepts a text that fits), the budget counts UTF-8 bytes (47 two-byte characters fit, 48 do not), and a refusal is final (the same request gets the same answer, a shortened text under a new attempt id is accepted once); the caller's own receive-only identity (to a contact and to a channel) is 403 `identity_receive_only`, his identity with no device 403 `identity_device_absent`, and a `scope_id` the send cannot use 422 `scope_not_available`, each refused with nothing recorded (the same attempt id is then accepted from the caller's sending identity) and the same on a repeat; the order of the checks: another user's identity and an unaddressable target are 404 even with sending switched off, the caller's own identities answer 403 `sending_disabled` before any identity refusal, then the identity refusals, then `scope_not_available`, then `over_budget`.
- **Events:** read from now, then the caller's own events after the cursor and never another user's; 410 `cursor_expired` for an aged-out and a never-issued cursor; an empty batch after waiting; a caller with no device and no identity is served empty batches, not refused; `session_ended` for an ended session.
- **Leases:** a lease for the caller that verifies under the served keys, without send operations while sending is off; 404 when leases are not offered; 503 `lease_signing_unavailable` (not retryable) with keys still listed; `session_ended`.

- **Chat send extensions** (`extensions.json`, draft 9): `getSendOptions` answers the scopes, the chosen scope and the budget for an identity and a target; an identity or target outside the caller's scope is 404; `reportLocalSend` records a send the caller's own device made, 201 first and 200 on an identical repeat, 409 `conflict` for the same key with another report, 409 `path_conflict` between a Backend attempt and a report on one key (both ways), a report is keyed per caller, 403 for an identity that may not send and 422 for a broken report; a send that went out becomes one history message, a failed one is recorded only; a send through a Companion that does not hold the contact fails with nothing transmitted.

## Not replayable yet

- **The 401 before a malformed body:** a case cannot send a body that breaks the schema and expect anything but 422, so the order "401 first" is proved with well-formed bodies (and while degraded), not with a malformed one.
- **A long poll that ends early:** a read answering as soon as an event arrives during `wait_s` needs a second actor mid-call; the cases prove only the empty answer after the wait and the immediate answer when events are held.
- **Send and lease rate limits:** 429 `throttled` with `retry_after_s` is declared on `createSendAttempt` and `createLease`, but no world action makes a core throttle them (login limits are replayed).
- **Too-long content:** 422 `invalid` for content over the core's own length limit; the cases assert `invalid` for empty and non-text content and for an unknown target kind.
- **The facade's mapping** of these answers to the Reader API (`session_ended` to 401 with the cookie cleared and a `session_revoked` frame on an open stream, `core_unavailable` to 503 `unavailable`) is the facade's own tests'.
