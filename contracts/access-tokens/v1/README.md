# Access tokens contract v1 (draft)

How the three kinds of token a Deployment hands out are minted, listed, revoked and checked: an **agent** token, with which a tool uses the API as the Instance Admin who minted it, and the **bridge** and **connector** tokens that open one device's hold socket ([`connector-hold/v1`](../../connector-hold/v1/README.md)). It also states how an agent token reaches the core: through the session lookup, as a second kind of credential ([`session-lookup/v1`](../../session-lookup/v1/openapi.yaml), major 1).

**Draft, implemented in part, not deployed.** The public core in `core/` implements `mintToken`, `listTokens` and `revokeToken` and the checks of bridge and connector tokens (`core/README.md`, "Access tokens"); no deployment is recorded, and no other Backend implements it. The cases here are synthetic and run against a reference model of the token tables, never a real Backend, socket or database. Version `1.0.0-draft.1`. The ids and the secrets in the cases are made up: a secret here is a counter written as 64 hexadecimal digits, never anything drawn at random.

| File | What it is |
| --- | --- |
| `README.md` | This contract. |
| `openapi.yaml` | The three operations (mint, list, revoke), their requests and answers, and the error codes. |
| `profile.json` | The contract as data: the classes and their bounds, the numbered rules the cases exercise, the decisions behind them, what stays unchanged, what it needs from other contracts, the residual risks and what is not established. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `schemas/token.schema.json` | A token's record, as a list shows it: never the secret or its hash. |
| `schemas/audit-entry.schema.json` | An audit entry of a mint, a revoke or a write made with an agent token. |
| `fixtures/examples.json` | A golden audit entry, two golden records and 20 documents the two schemas must refuse. |
| `fixtures/error-fleet-mismatch.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-forbidden.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-invalid-expiry.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-not-found.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-token-cannot-mint.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/error-unauthenticated.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/mint-agent.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/mint-bridge.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/mint-connector.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/revoked.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `fixtures/token-list.json` | An answer the cases produce, validated against the schema of the operation that returns it. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/world.json` | The synthetic world every case starts from. |
| `cases/agent.json` | Agent tokens: the mint, the bounds, the areas and the access, expiry, revocation, the live check, the rate limit, the last use, the fleet bound. |
| `cases/bridge.json` | Bridge tokens: who mints them, the hold socket of one device, expiry, revocation and its frame, the live check, enrolment and retirement, the fleet bound. |
| `cases/connector.json` | Connector tokens: who mints them, the hold socket and the DFU fetch, the live check of the minter's role, an owner removed and a fleet transferred. |
| `cases/shared.json` | The list and the revoke by id, the minter's only, and the one refusal at every way in. |
| `cases/lookup.json` | An agent token through the session lookup. |

How many cases each file holds is in the [case counts](../../README.md#case-counts). `npm test` in `contracts/` replays every one against `access-tokens-reference.mjs`. `node scripts/gen-access-tokens.mjs --check` fails when the generated files differ from what the sources produce, and `node scripts/mutation-access-tokens.mjs` breaks the reference and the checks one rule at a time and requires a test to fail for each.

## The three classes

| Class | Minted by | Bound to | Opens | Default life | Cap |
| --- | --- | --- | --- | --- | --- |
| `agent` | instance admin | the minting account, a set of areas and read or write | the facade's API routes in its areas, as the minting account | 30 days | 365 days |
| `bridge` | assigned user, fleet owner, instance admin | one device | the device's hold socket | 1 days | 7 days |
| `connector` | fleet owner, instance admin | one device | the device's hold socket; the device's DFU package fetch | 90 days | 365 days |

Every class: a mint without an expiry gets the default; one above the cap or below the floor of 60 seconds is refused with 422 `invalid_expiry`, never clamped; no class has a token that lasts until revoked (`at-expiry-default`, `at-expiry-bounds`).

An agent token's areas are `devices`, `messaging`, `send`, `events`, `observations`, `fleet`, `admin`, the capabilities of a session lookup's Caller, and its access is `read`, `write`.

## The secret

256 random bits, written `mtk_` and 64 lowercase hexadecimal digits (`^mtk_[0-9a-f]{64}$`). It is returned once, in the answer of the mint, and never again; only its SHA-256 is stored (`at-secret-once`). A list shows `id`, `class`, `label`, `binding`, `fleet_id`, `minted_by`, `created_at`, `expires_at`, `last_used_at`, `revoked_at`, `revoked_reason` and, for an agent token, `rate_limit_per_min`; never the secret or its hash (`at-list`). A bridge or connector token revoked because its minter lost access (`minter_lost_role`, `fleet_transferred`) is still listed, with `device_id` null: the device now answers to someone else. The validator fails a case when a secret it saw minted, or its hash, is in any other answer, an audit entry, the revocation feed or a frame.

## Minting is a person's act

`mintToken`, `listTokens` and `revokeToken` take a browser session (the Reader API's cookie and CSRF token) and nothing else. A token presented to any of them, of any class, known or not, with a session beside it or not, is refused with 403 `token_cannot_mint` before anything else is looked at (`at-no-token-mint`). No token can mint its own successor, or any other token.

## Every use is checked live

Each use asks the tables, with no cache (`at-live-check`): not expired, not revoked, and the binding still valid. For an agent token the minting account must still be enabled and an Instance Admin (`at-agent-live`); for a bridge token the minter must still hold the device as its assigned user, an owner of its fleet or an Instance Admin (`at-bridge-live`); for a connector token the minter must still be an owner of the device's fleet or an enabled Instance Admin (`at-connector-live`). An unknown, expired, revoked or unbound token gets one answer at each way in: 401 `unauthenticated` at the facade, 403 before accept at the hold socket, 404 at the DFU package fetch (`at-indistinguishable`).

An agent token has a per-minute limit, 120 by default and at most 600 (`at-rate-limit`). `last_used_at` moves at most once in 60 seconds (`at-last-used`).

A mint may name one fleet: the token then opens nothing outside it (`at-fleet-bound`). This is how a credential handed to a tool for a test fleet is kept from every other fleet.

## Revocation

A revoke takes effect at once (`at-revoke`). An agent token ends on the session lookup's revocation feed with the reason `revoked`; a hold socket open on a bridge or connector token gets `{"type":"refused","reason":"connector token revoked"}` and close 1008 (`at-revoke-signal`). Tokens also end, in the same step as the change and each with its own audit entry, when `enrolment_revoked`, `device_retired`, `account_disabled`, `minter_lost_role`, `fleet_transferred` (`at-cascade`, `at-minter-lost-role`, `at-fleet-transferred`):

- an enrolment revoked or a device retired ends every token bound to the device;
- an account disabled ends every token it minted;
- a person's role in a fleet removed ends every bridge and connector token they minted for that fleet's devices;
- a person's assignment of a device ended, or the device assigned to someone else, ends every bridge and connector token they minted for that device;
- a fleet transferred ends every bridge and connector token for its devices, whoever minted it, an Instance Admin included.

## Each person sees and revokes their own tokens

A list shows the caller only the tokens they minted, and a revoke by id works only on them, whoever the caller is, an Instance Admin and a fleet owner included (`at-list`, `at-revoke`). Anyone else's token id is 404 `not_found`, the answer for a token that does not exist, so the device ids of an assignee's tokens are shown to no one else (`dc-minter-only`). An owner or an Instance Admin still cuts off another person's bridge or connector token, through the device or the person: revoking the device's enrolment, retiring the device, removing the person's role in the fleet or ending their assignment of the device revokes it in the same step (`at-cascade`, `at-minter-lost-role`).

## Agent tokens through the session lookup

A facade that receives `Authorization: Bearer <token>` passes it to `/lookup` with `credential_kind: agent_token` (the default stays `cookie`). The core answers a `Caller` with `credential: agent_token` and the token's id as `session_ref`; every capability outside the token's areas is `forbidden`, and a `write` lookup with a `read` token is `Denied` `out_of_scope` (`at-lookup-agent`, `at-lookup-scope`). There is no Origin or CSRF check for a bearer: it is not an ambient credential, and the facade never sets a cookie for one (`at-lookup-no-csrf`). Every later core call carries the ref, so the core keeps scoping each operation itself. The lookup steps of the cases are checked against the session lookup contract's own `LookupRequest`, `Caller`, `Denied` and `RevocationItem` schemas.

## The area of each route

Each route of the facade belongs to exactly one area, and no other area stands in for it: a token with `admin` alone is 403 `forbidden` on a `fleet` route (`at-agent-live`). `listJobs`, `getJob`, `listEnrolments` and `getEnrolment` of the device management contract belong to `fleet`; `getBrokerStatus` and `readEvents` of the Admin API belong to `admin`. The area opens the route only: the answer is what the token's account may see, less what is outside the token's fleet when it names one, and a fleet-bound token never opens those two, which are the whole Deployment's and the whole instance's.

## Audit

Every mint and every revoke writes one audit entry: the actor, the class, the token id, the binding, the fleet and the expiry, and for a revoke the reason; never the secret (`at-audit`). A write made with an agent token is audited with the token id beside the account (`at-audit-write`).

## Errors

`unauthenticated` 401, `token_cannot_mint` 403, `forbidden` 403, `not_found` 404, `invalid_value` 422, `invalid_expiry` 422, `fleet_mismatch` 422, `rate_limited` 429. The body is the Reader API's: `{code, message, request_id, retryable}`; only `rate_limited` is retryable, and it carries `Retry-After`.

## What stays unchanged

- **connector hold:** The hold socket and the DFU package fetch are that contract's: how a token is presented, the 403 before accept, the refused frame and close 1008, the 404 of the fetch. This contract says which tokens they accept and does not change them.
- **session lookup:** Draft 9 adds `credential_kind`, the `credential` of a Caller and the reason `out_of_scope`; a cookie lookup is as before.
- **admin api:** An Instance Admin is that contract's principal; minting an agent token adds nothing to what an Instance Admin may do.
- **settings scopes:** The relations of an account to a device and a fleet (assigned user, owner, Instance Admin), and the owner removal, the end of an assignment and the transfer that end device tokens, are that contract's.

## Needs from other contracts

- **session-lookup/v1:** Draft 9: `credential_kind` on the lookup request, `credential` on the Caller, the reason `out_of_scope`, and no Origin or CSRF check for a bearer. Published with this contract.
- **connector-hold/v1:** Nothing new. It already says a per-device token opens one device's hold, is refused before accept when unknown or expired, and closes the socket with the refused frame and 1008 when revoked; this contract names the two classes it accepts and leaves how they are minted out of it.
- **settings-scopes/v1 and admin-api/v1:** An owner removal, the end or change of a device's assignment, a fleet transfer, a device retired, an enrolment revoked and an account disabled each end tokens here in the same transaction. Those contracts state the change; this one states what it ends.

## Rules

- `at-session`: Minting, listing and revoking take a browser session of an enabled account. Without one, or with the session of a disabled account, the answer is 401 `unauthenticated` and nothing is read or written.
- `at-no-token-mint`: A mint, list or revoke request that presents a token (`Authorization: Bearer`), of any class, known or not, with or without a session beside it, is refused with 403 `token_cannot_mint` before anything else is looked at. No token can mint its own successor, or any other token, or see or end one.
- `at-agent-mint`: Only an enabled Instance Admin mints an agent token. A Fleet Owner, a Device User and anyone else is refused with 403 `forbidden`. The token is bound to the minting account.
- `at-bridge-mint`: A bridge token is minted for one device by its assigned user, an owner of its fleet or an Instance Admin. A caller with none of these relations to the device, or a device that does not exist or is retired, is answered 404 `not_found`, the same answer.
- `at-connector-mint`: A connector token is minted for one device by an owner of its fleet or an Instance Admin. The device's assigned user, who may know the device, is refused with 403 `forbidden`; anyone with no relation to it gets 404 `not_found`.
- `at-binding-shape`: The class is `agent`, `bridge` or `connector`. An agent binding is a non-empty set of areas, each named once, from the areas of the session lookup's Caller, and `read` or `write`; a device binding names one device and nothing else. A label is 1 to 64 characters. Anything else is 422 `invalid_value`.
- `at-expiry-default`: A mint without an expiry gets the class default: 30 days for an agent token, 24 hours for a bridge token, 90 days for a connector token.
- `at-expiry-bounds`: An expiry is a whole number of seconds from the mint, at least 60 and at most the class's cap: 365 days for an agent token, 7 days for a bridge token, 365 days for a connector token. Anything else, null included, is 422 `invalid_expiry`; it is never clamped, and no class has a token that lasts until revoked.
- `at-secret-once`: The secret is 256 random bits, written `mtk_` and 64 lowercase hexadecimal digits. It is in the answer of the mint and in nothing else, ever. Only its SHA-256 is stored.
- `at-list`: The list shows each caller only the tokens they minted, whoever they are: an Instance Admin and a fleet owner included. No one sees a token another person minted, so a device token never shows another person's device id. A bridge or connector token revoked because its minter lost access (`minter_lost_role` or `fleet_transferred`) stays in its minter's list, with its class, label, reason and times, and with `device_id` null: the device now answers to someone else. A token revoked for any other reason keeps its binding. Each record carries the id, the class, the label, the binding, the fleet, the minter, the creation time, the expiry, the last use and the revocation, and never the secret or its hash. A token the caller did not mint is `not_found` to a revoke, the answer for a token that does not exist.
- `at-revoke`: A revoke by id is the minter's alone and takes effect at once: the next use is refused. Anyone else, an Instance Admin and a fleet owner included, gets 404 `not_found` for the id, the answer for a token that does not exist, and the token is untouched. Revoking a revoked token answers its record and writes nothing. An owner or an Instance Admin cuts off another person's bridge or connector token through the device or the person: by revoking the device's enrolment, retiring the device, removing the person's role in the fleet or ending their assignment of the device (`at-cascade`, `at-minter-lost-role`).
- `at-revoke-signal`: A revoked agent token ends on the session lookup's revocation feed with its id as `session_ref` and the reason `revoked`. A hold socket open on a revoked bridge or connector token gets `{"type":"refused","reason":"connector token revoked"}` and close 1008, as connector-hold/v1 says.
- `at-cascade`: Revoking a device's enrolment and retiring a device revoke every token bound to the device, whoever minted it; disabling an account revokes every token it minted; removing a person's role in a fleet or ending their assignment of a device revokes the device tokens they minted, as `at-minter-lost-role` says. Each is revoked in the same step as the change, with its own audit entry and its signal, the reason `enrolment_revoked`, `device_retired`, `account_disabled` or `minter_lost_role`. These are how an owner or an Instance Admin cuts off a device token another person minted.
- `at-live-check`: Every use re-checks the token against the tables as they are then: not expired (a token is good before its expiry and not at it), not revoked, and its binding still valid. Nothing is cached, so a change is seen by the next use.
- `at-agent-live`: An agent token's binding holds while the minting account is enabled and an Instance Admin. It opens the facade's routes in its areas, as that account; a route in another area, or a write with a `read` token, is 403 `forbidden`. Each route belongs to exactly one area and no other area stands in for it, `admin` included.
- `at-bridge-live`: A bridge token's binding holds while its minter is enabled and still holds the device as its assigned user, an owner of its fleet or an Instance Admin, and the device is enrolled. A relation lost without a revocation (an Instance Admin role withdrawn, the device moved to another fleet) stops the token with the refusal an unknown token gets.
- `at-connector-live`: A connector token's binding holds while its minter is enabled and still an owner of the device's fleet or an Instance Admin, and the device is enrolled. A minter who loses that role stops the token with the refusal an unknown token gets.
- `at-opens`: Each class opens its own surface and nothing else: an agent token the facade's API routes (never a hold socket or a DFU fetch); a bridge token its device's hold socket (never another device's, the DFU fetch or the API); a connector token its device's hold socket and the DFU package fetch of an open job of that device (never the API).
- `at-indistinguishable`: An unknown, expired or revoked token, and one whose binding no longer holds, get one answer: 401 `unauthenticated` at the facade and `unknown` from the session lookup, 403 before accept at the hold socket, 404 at the DFU package fetch.
- `at-audit`: Every mint and every revoke, those that follow a change of the world included, writes one audit entry: the actor, the class, the token id, the binding, the fleet and the expiry, and for a revoke the reason. Never the secret or its hash.
- `at-audit-write`: A write made with an agent token is audited with the token id beside the account and the area; a read is not an audit entry of this contract.
- `at-last-used`: `last_used_at` is set by an accepted use and moves at most once a minute: a use less than 60 seconds after the recorded one leaves it.
- `at-rate-limit`: An agent token has a per-minute limit, 120 by default and at most 600, set at the mint (a value outside 1 to 600 is 422 `invalid_value`; a device token has none). The requests of a token in one clock minute above the limit are 429 `rate_limited`, retryable, with `Retry-After` the seconds to the next minute.
- `at-fleet-bound`: A mint may name one fleet, which must exist (404 `not_found`). That token opens nothing outside the fleet: an agent token sees only the fleet's devices (404 `not_found` for any other), and a bridge or connector token's device must be in it, at the mint (422 `fleet_mismatch`) and at every use.
- `at-minter-lost-role`: When a person's role in a fleet is removed, every bridge and connector token they minted for that fleet's devices is revoked in the same transaction; when a person's assignment of a device ends (ended, or the device assigned to someone else), every bridge and connector token they minted for that device is. Any minter: an owner, an Instance Admin or the assigned user. One audit entry per token, the reason `minter_lost_role`, the refused frame on an open hold socket. The tokens they minted for another fleet's or another device's devices, and those other people minted, are kept.
- `at-fleet-transferred`: When a fleet is transferred (its owners change by transfer), every bridge and connector token for the fleet's devices is revoked in the same transaction, whoever minted it, an Instance Admin included, with the reason `fleet_transferred` and one audit entry per token. Agent tokens and other fleets are not touched.
- `at-lookup-agent`: A facade that receives `Authorization: Bearer <token>` passes it to the session lookup with `credential_kind: agent_token` (session-lookup/v1, major 1). The core answers a `Caller` with `credential: agent_token`, the token id as `session_ref` and every capability outside the token's areas `forbidden`; a device token, an unknown, expired or revoked agent token, or an agent token sent as a cookie, is `unknown`.
- `at-lookup-scope`: A `write` lookup with a `read` agent token is `Denied` with the reason `out_of_scope`.
- `at-lookup-no-csrf`: An agent token is not an ambient credential: its lookup checks no Origin and no CSRF token, and returns no CSRF token. The facade never sets a cookie for it.

## Decisions

- `dc-browser-only-mint` (contract author). Every credential is minted by a person at a browser session, never by a credential. A leaked token then gives what it was bound to until it expires or is revoked, and never more: it cannot renew or multiply itself. Rules: `at-no-token-mint`, `at-session`.
- `dc-refuse-not-clamp` (contract author). An expiry outside the bounds is refused, not clamped, so a client never holds a token that lasts less than it asked without being told. The caps are short for the credential that a person hands to a tool for a session (bridge) and long for the two that serve a standing agent. Rules: `at-expiry-bounds`, `at-expiry-default`.
- `dc-hash-only` (contract author). Only the SHA-256 of 256 random bits is stored. A copy of the tables gives no usable token, and a token is never shown twice, so a lost one is revoked and minted again. Rules: `at-secret-once`, `at-list`.
- `dc-live-no-cache` (contract author). Every use asks the tables, with no cache, so a revoke, an expiry, a disabled account or a lost role is seen by the very next use. The cost is one lookup per use. Rules: `at-live-check`, `at-agent-live`, `at-bridge-live`, `at-connector-live`.
- `dc-one-refusal` (contract author, following connector-hold/v1). An unknown, expired, revoked or unbound token is one refusal, so a probe learns nothing about which tokens exist or once existed. Rules: `at-indistinguishable`.
- `dc-agent-through-lookup` (contract author). An agent token reaches the core by the session lookup the facade already makes, as a second kind of credential, so the core scopes every call exactly as it does for a session and the facade still judges nothing itself. Rules: `at-lookup-agent`, `at-lookup-scope`, `at-lookup-no-csrf`.
- `dc-fleet-bound` (contract author). A token may be bound to one fleet so that a credential handed to a tool for a test fleet cannot reach any other fleet, whatever its minter could reach: the public form of the reference Backend's test-fleet rule. Rules: `at-fleet-bound`.
- `dc-new-owner-chooses` (reviewer of the design, accepted by the contract author). Device credentials follow the people who answer for the fleet. An owner who is removed loses the tokens they minted for its devices, and after a transfer the new owner did not choose any of the credentials that open the fleet's devices, so all of them end with the transfer, an Instance Admin's included, and the new owner mints their own. The live check alone would leave a connector token minted by an Instance Admin, or a bridge token minted by the assigned user, working for an owner who never chose it. Rules: `at-minter-lost-role`, `at-fleet-transferred`, `at-connector-live`.
- `dc-minter-only` (reviewer of the design). The list and the revoke by id are the minter's only, an Instance Admin and a fleet owner included, so the device ids of an assignee's tokens are never shown to anyone else, and a token id is no handle on another person's credential: isolation between the people of a fleet. For the same reason a former holder or a former owner does not keep seeing a device id that now belongs to someone else: a device token revoked with `minter_lost_role` or `fleet_transferred` lists with `device_id` null, while the audit keeps the id for those who read the Deployment's audit. An owner or an Instance Admin keeps the power to cut a device token off, through the device (its enrolment revoked, the device retired) or the person (their role in the fleet removed, their assignment ended), which revokes it in the same step. Rules: `at-list`, `at-revoke`, `at-cascade`, `at-minter-lost-role`, `at-fleet-transferred`.

## Residual risks

- A token is a bearer credential: whoever holds the secret uses it, within its binding, until it expires or is revoked. The caps bound how long a leaked token is good for; the fleet bound and the areas bound what it opens.
- A binding that stops holding without a revocation (an Instance Admin role withdrawn, a device moved to another fleet) refuses the next use. A hold socket already open on the token need not close at once; the Backend may close it sooner than this requires, with the same refused frame and close 1008 as a revoke, once it sees that the binding no longer holds.
- An owner or an Instance Admin cannot see or revoke by id a device token another person minted; to cut one off they act on the device or the person, which also ends that person's other tokens for the device or the fleet.
- The rate limit counts by clock minute, so a token may make twice its limit across the edge of two minutes.
- An agent token acts as its account in its areas. An Instance Admin who mints one with the `admin` area hands a tool the Admin API, within the token's access, until it expires or is revoked.

## Not established

- Anything about a real Backend, database, socket or clock: the reference has none of them. A use of a token is a step of a case.
- The reference makes its secrets from a counter, so that no fixture holds anything that looks random; an implementation draws 256 random bits.
- How the core tells the facade that an agent token is over its rate limit: session lookup draft 9 carries no such answer, so the limit is stated here and how it is enforced is the core's and the facade's to settle.
- The hold socket itself: bridge and connector tokens are what it accepts, and checking the hold path with a test-fleet device waits until the core serves the socket.
- The cases replay one reference; no second implementation has run them.

## Open choices for the owner

None.

## How an implementation replays the cases

`access-tokens-reference.mjs` is the reference model: the token tables, the mint, list and revoke, the live check, the three ways in (`use` steps `via` `api`, `hold` and `dfu`), the session lookup of an agent token and the changes of the world that end tokens, over a synthetic world of accounts, fleets, devices and DFU jobs with a counter of seconds. `validate-access-tokens.mjs` replays every case against it. A case step names an actor and an operation and expects a status, an error code and a subset of the body; a `use` step presents a token at one way in; a `world` step makes a change another contract owns (an account disabled, an owner removed, a fleet transferred). An implementation replays the same case files through an adapter. After every step the validator checks what must always hold: no secret or hash where it must not be, every lifetime within its class's bounds, and one audit entry per mint and per revoke.
