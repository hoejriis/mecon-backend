# Reader API contract — v1

This public contract defines the interface between the MECON Reader and an authorized MECON Backend. The machine-readable form is [`contracts/reader-api/v1/openapi.yaml`](../contracts/reader-api/v1/openapi.yaml), a draft (its current draft number is `info.version` in that file), with replayable conformance cases. It is a **specification**, not an assertion that any Backend from this repository serves it: the hosted Backend serves the session operations the restricted Reader uses, and the public facade in `reader-backend/` passes the cases against fakes and a stub only. MeshCore native device operations remain governed by the firmware contract.

## Transport and authentication

- HTTPS JSON REST under `/api/reader/v1`; server-sent events (SSE) for server-to-Reader notifications. No direct MQTT or Backend database access.
- Use the Backend's authenticated session with a host-only `Secure`, `HttpOnly`, `SameSite=Strict` cookie, same-origin by default, CSRF protection for writes and explicit CORS allowlisting for separate Reader origins. SSE uses the same authenticated session; never put credentials in query strings.
- Every request is scoped by server-side account/identity authorization. Device ownership and administrative role never grant another user's private-message read rights.
- Error format: `{code, message, request_id, retryable}`; 401 unauthenticated, 403 unauthorized, 404 unavailable/not found without existence disclosure, 409 conflict, 422 invalid request, 429 throttled, 503 temporarily unavailable. A Backend, or a proxy in front of it, may refuse an oversized request body with 413 on any operation; nothing was done, and no operation declares it. Unsupported capabilities are explicitly reported, not simulated.
- A Backend that cannot establish who a session is (whatever answers that is unreachable) answers 503 `unavailable`, `retryable: true`, and leaves the cookie alone; never 401, which signs the Reader out. Every operation that resolves a session declares this 503. A Backend may refuse on what it can judge without the session (Origin, request shape) before resolving it; the cases pin no order between CSRF and session resolution.
- When `POST /logout` answers 503 or not at all, the Reader signs out locally and retries the server-side logout later; until then it does not use the session.
- A malformed `limit` or `cursor` on a list is refused with 422 `invalid`, never clamped. History cursors never expire: one the Backend does not recognise as issued for that list is 422, never 410.
- Login (`POST /login`) is throttled silently: over a limit it answers the same 202 and sends no mail, so throttling never reveals which addresses have accounts. It never answers 429.
- The two list reads (`GET /conversations` and `GET /conversations/{id}/messages`) may be limited per session: past a Backend's limit on reads in flight it answers 429 `throttled` with `Retry-After` at once. It says nothing about the data; a client keeps what it shows and reads again after the wait.
- Public contract schema uses OpenAPI 3.1 with synthetic, non-sensitive fixtures.
- A script or agent may present an **agent token** instead of the cookie; see [Agent tokens](#agent-tokens-draft-20).

## REST resources

| Method/path | Purpose |
|---|---|
| `GET /health` | Unauthenticated liveness and the deployed commit |
| `POST /login` | Request a magic-link login for an existing account; the same 202 whether or not the account exists |
| `GET /login/{request_id}` | Poll the request; `approved` means: ask the user for the confirmation code (no cookie since draft 19) |
| `POST /login/{request_id}/confirm` | (M9 draft) Send the confirmation code; the correct code sets the session cookie, once |
| `GET /login/link` | (M9 draft) The page a link opens (token in the URL fragment); approves nothing |
| `GET /login/link/script.js` | (M9 draft) The page's script, which moves the token from the fragment into its form |
| `POST /login/link` | (M9 draft) Confirm a link from that page (a form post) |
| `POST /logout` | Revoke the current session server-side |
| `GET /session` | Current user, authorized scopes, API capabilities and contract version |
| `GET /devices` | Assigned Companion IDs, role, capability evidence, battery, reachability and freshness; since draft 30 also when the Backend last heard a live status (`last_seen`), the reported firmware version and whether the device is enrolled |
| `GET /identities` | Authorized messaging identities and assigned device relationships |
| `GET /conversations?cursor=&limit=` | Authorized conversation summaries |
| `GET /conversations/{id}` | One authorized conversation (same shape as a list item); 404 when not visible, never 403 |
| `POST /conversations/{id}/read` | Mark read up to `{up_to: message_id}`; idempotent; emits a `conversation` event with the new unread count |
| `GET /conversations/{id}/messages?cursor=&limit=` | Authorized messages, source provenance and paging |
| `GET /contacts` | Authorized contacts |
| `POST /reports` | (draft 27) Report a message or a contact the caller can read; one report per caller and target; see [Reports](#reports-draft-27) |
| `PUT /push/native`, `DELETE /push/native` | (draft 28) Register or remove the native app's push token for the signed-in session; see [Native push tokens](#native-push-tokens-draft-28) |
| `POST /diagnostics` | (draft 29) Send a batch of the app's own content-free diagnostic records; see [Request ids and diagnostics](#request-ids-and-diagnostics-draft-29) |
| `GET /channels` | Authorized public and private channels, favourites where supported |
| `POST /contacts`, `PATCH` and `DELETE /contacts/{contact_id}` | (M5 draft) Add a contact to one identity's Companion; the caller's own label and favourite; remove a contact from one identity's Companion |
| `GET /channel-catalogue`, `POST /channels`, `DELETE /channels/{channel_id}`, `POST /channels/{channel_id}/invites` | (M5 draft) The channels the caller may join; join, add by name and key, or redeem an invite; leave; share as an invite |
| `GET /device-writes/{write_id}` | (M5 draft) What a contact or channel write did on its Companion |
| `GET /push/key`, `GET` and `POST /push/subscriptions`, `DELETE /push/subscriptions/{subscription_id}`, `POST /push/subscriptions/{subscription_id}/test` | (M6 draft) The VAPID public key; the caller's browser subscriptions, registering and unregistering one, and a test push |
| `GET` and `PATCH /push/preferences` | (M6 draft) What the caller is pushed: direct messages, channel messages, muted conversations |
| `GET /assignment-offers`, `POST /assignment-offers/{offer_id}/accept`, `POST /assignment-offers/{offer_id}/decline` | (M8 draft) The device assignment offers made to the caller that are still open; accept one (the device is assigned to the caller) or decline it |
| `GET` and `POST /coverage-sources`, `GET /coverage-sources/{source_id}`, `POST /coverage-sources/{source_id}/consent` and `.../consent/withdraw`, `POST /coverage-sources/{source_id}/credentials`, `POST /coverage-sources/{source_id}/credentials/{credential_id}/revoke` | (M10 draft) The caller's own coverage sources; issue a `native` ingestion credential for this app install (the value once); record and withdraw consent; rotate and revoke the credential |
| `POST /send-attempts` | Explicit Backend-path send with idempotency key, selected identity, target and content |
| `GET /send-attempts/{id}` | Send attempt and evidenced state |
| `GET /send-options` | (M4 draft) The payload budget in bytes, region scopes and paths for one identity and target |
| `POST /local-send-reports` | (M4 draft) Record a send made directly over Bluetooth or USB; never a send |
| `GET /events?cursor=` (or `Last-Event-ID`) | SSE authorized incremental updates |
| `POST /leases`, `GET /leases/keys` | Offline lease issue or renew, and its verification keys (see below) |

All list responses carry `items`, `next_cursor` (nullable) and `as_of`. IDs are opaque strings; timestamps UTC ISO-8601. `/session` advertises capability flags and contract minor version. Contract major version changes require a new prefix.

## Offline lease (M3 draft)

Additive to M1 and M2: `POST /leases` (issue or renew) and `GET /leases/keys` (public verification keys). Nothing in M1 or M2 changes. A Backend that issues no leases answers 404; the Reader then treats offline sending as not permitted.

A **lease** is a Backend-signed token, compact `payload.signature`, both base64url without padding. `payload` is the UTF-8 canonical JSON (keys sorted by code point at every level, no insignificant whitespace) of:

| Field | Meaning |
| --- | --- |
| `lease_id`, `user_id` | Opaque ids. A Reader refuses a lease whose `user_id` is not the account it is unlocked for. |
| `issued_at`, `expires_at` | UTC. `expires_at` is **at most 7 days** after `issued_at`; a verifier refuses a longer lease even when the signature is good. |
| `key_id` | Names the entry of `GET /leases/keys` that verifies it. |
| `contract_version` | `1.x`. |
| `identities[]` | `{identity_id, operations[]}` with operations from `receive`, `send.direct`, `send.channel`. |
| `devices[]` | Ids of devices assigned to the user. A local operation is permitted only on a listed device. |
| `channels[]` | Ids of channels the user may use offline. |

`signature` is Ed25519 over the ASCII bytes `MECON-LEASE-1`, one `0x00` byte, then the decoded payload bytes exactly as received. The verifier checks the signature over those bytes and only then trusts the JSON; it never re-serializes. Ed25519 was chosen for small keys and signatures and deterministic signing, and because WebCrypto can verify it in the browser. A browser without Ed25519 in WebCrypto cannot verify a lease, so the Reader says so and does not permit offline sends there.

What a lease is and is not:

- **The Reader can never mint or extend a lease.** It holds only public keys. A lease changes only when the Backend issues a new one, and the Reader stores a new lease only if it verifies.
- **Offline revocation cannot be faster than expiry.** A disabled user, a reassigned device or a removed channel is learned by a disconnected Reader only when its lease runs out, at most 7 days after the last renewal. The Reader renews silently whenever it is online with messaging available (once half the lifetime has passed). Online, a disabled user loses access at once, as before.
- **Online rights always come from the server.** While connected, every request is authorized by the Backend; the lease is not consulted.
- **A lease carries no secret and no key material:** only ids, scopes and times.

Clock rule. A lease is expired when the effective time reaches `expires_at`, with no grace. The effective time is the latest of the local clock, the newest time the device saw while unlocked, and the lease's own `issued_at`, so setting the clock back does not revive a lease the device has already seen expire. A clock that simply runs slow, with nothing observed to show it, can extend a lease by that much (inside the 7-day maximum); that cannot be detected offline.

Lease states in the Reader: `valid`, `expired`, `missing`, `invalid-signature` (bad signature, unknown or out-of-validity `key_id`, a lifetime over 7 days, another user's lease, a malformed payload) and `unsupported` (no Ed25519). Only `valid` permits anything, and only the identities, operations and devices it lists.

Unlock for the cache that holds a lease is a passkey through the WebAuthn PRF extension only (decision). There is no PIN: a browser without PRF has no offline cache, and so no stored lease, and works online only.

Fixtures: `lease-issued.json` and `lease-keys.json` are synthetic and signed with a **test-only** keypair (`contracts/reader-api/v1/test-only/lease-test-keypair.json`, regenerate with `contracts/scripts/gen-lease-fixtures.mjs`). That key protects nothing and no Reader or Backend may trust it.


## Message and attempt semantics

- A client creates a stable `client_draft_id`, chooses exactly one path (`ble` or `backend`), and creates a distinct `client_attempt_id` for an actual send. Backend POST requires an `Idempotency-Key` matching the attempt; identical repeats return the same attempt, differing payloads with the same key return 409.
- Backend send request: `{client_draft_id,client_attempt_id,identity_id,target:{kind,id},content:{kind,text}}`. Server validates authorized identity, target and send capability. A repeat of an attempt the caller already holds is answered first (200 with it, or 409), before every check that depends on state. A BLE attempt is **never** posted to this endpoint merely to reconcile a local message.
- Attempt response: `{id,client_attempt_id,path,identity_id,status,status_evidence,created_at,updated_at}`. Possible statuses: `queued`, `duty_held`, `transmitted`, `acked`, `timed_out`, `failed`, `unknown`; distinguish Backend acceptance from radio evidence. Channel messages do not imply recipient ACK. Direct-message ACK does not imply human read receipt.
- Only a 4xx answer to `POST /send-attempts` (400, 403, 404, 409, 422, and 429 with `Retry-After`) is a definite "not accepted". Any 5xx, 503 included, is ambiguous: the Backend deduplicates on `client_attempt_id`, so re-POSTing the same attempt returns the existing one and never sends twice, and a client never answers it with a new attempt. `acked` never occurs for a channel target. The first send to a channel creates its conversation server-side, idempotently per channel, and a `conversation` event follows.
- Device outcome/inbox buffers may be bounded and lost on reboot. `unknown` or `timed_out` does not prove non-transmission; **never automatically resend** through the same or another path. The user must explicitly authorize a new attempt, with a new attempt ID.
- Messages include `message_id`, `conversation_id`, `identity_id`, `source_path`, `observed_at`, `content`, and optional `attempt_id`; do not invent a cross-source merge when identity cannot be proven.

## Automatic Backend-origin coordination — target

For a user-initiated **Backend-path** P2P/DM, public-channel or private-channel send, Reader chooses the authorized sender identity and destination, **not Repeater Gateway origins**. Backend coordinates an eligible Companion-first, otherwise random-gateway-first RF transmission and observation-driven sequential fallback across gateways. Each subsequent origin is selected only after a 10–15-second window **measured from confirmed actual RF transmission**, if that gateway has neither heard nor transmitted the same native packet. Backend retains one logical send attempt, per-origin outcomes and native packet identity where valid; normal RF repeating continues. Report truthful progress and uncertainty. No automatic fallback from an uncertain **BLE-path** send to Backend; BLE/Backend remain explicit separate paths. See the [decision register](ARCHITECTURE_DECISIONS.md). This is target behavior, not a claim of an implemented endpoint.

## Chat send extensions (M4 draft)

**Draft, additive.** Part of the OpenAPI document. The facade forwards it to the core when the session lookup reports `send_extensions` as `available`, and answers 404 otherwise. The hosted Backend has these routes; the public core in `core/` does not. Whether the production session reports the capability is not recorded here. A reference model in `contracts/` executes the 95 cases (`reader-chat-send-reference.mjs`), which proves that the written rules and the cases agree and nothing more. Which cases the facade passes against its fake core is in the [facade's README](../reader-backend/README.md).

What it adds, for the chat composer (and, when the user's own Companion is offline, a relay through a repeater of their own fleet): which identity is primary, which identities may send and which only receive, the number of bytes a message may carry before it is sent (so the Reader can count down), the region scope a message is sent in, which paths exist (Backend, or directly over Bluetooth or USB), how a message sent directly is reconciled with the Backend's history without a duplicate, and that a send the Backend transmitted is in the history whether or not anything heard it. **Location sharing in a message is out of scope** (see below).

### Compatible with every older client and server

Every addition is optional or new, and nothing is renamed, removed or made required:

- **Older client, newer Backend.** The required members of `Identity`, `SendRequest`, `SendAttempt` and `Session` are unchanged, and so are the required capabilities. The new members are extras an older client never reads. Every existing operation keeps every status it declared. The two new operations are never called by a client that does not know them. The one declared status that is new is `404` on `POST /send-attempts` (below), which an older client already treats as a definite refusal, like the `403` that some Backends answered.
- **Newer client, older Backend.** An older Backend rejects an unknown member of a send with 422 and has no new operation. A client therefore **sends a new member or calls a new operation only when `GET /session` reports `capabilities.send_extensions` as `available`**; an absent member is `unavailable`.
- **Executed.** The `compat` cases show an older client served as before, the session advertising the extension beside the five older capabilities, and an unknown member still refused. The unit tests of the reference model run a draft 11 Backend and a client that gates on the capability, compare the older members of every answer with the older Backend's, and freeze the required members and statuses of the existing schemas and operations.

### Which identity sends

`GET /identities` gains three optional members on each identity:

| Member | Meaning |
|---|---|
| `primary` | `true` for the one identity the Backend designates as the caller's primary: the **lowest-id sendable identity** of the caller, the one created first (design choice). At most one, and never one that only receives. The Reader's default sender is the primary identity; with none, it asks. |
| `send_authorization` | `authorized` (may send; `can_send` is true while the send switch is on), `receive_only` (a delegated identity: receives and never sends, on any path) or `device_absent` (assigned, its device is not; `can_send` is false). This member describes the identity whatever the send switch says. `can_send` stays and is true exactly when this is `authorized` and the send switch is on (`capabilities.send` is `available`): while sending is switched off it is false for every identity, so a client that gates its composer on `can_send` never offers a send the Backend can only refuse with `sending_disabled`. |
| `paths` | `backend`: `available` or `unavailable`; `direct`: `permitted` or `not_permitted`. Whether the Backend offers a Backend-path send (it follows `can_send`, so `unavailable` while sending is switched off), and whether it authorizes a direct send through the identity's own device (independent of the send switch). Never a statement that a device is connected. |

**One sendable identity per Companion** (design choice, following the real model): a Companion carries one linked, sendable identity and any other identity on it is a receive-only delegate, so the label that goes on air is the sending identity's. A caller with several sendable identities has several Companions.

**A direct message is sent only through a Companion that holds the contact, and a refusal at dispatch is an accepted attempt that ends `failed`.** Everything checkable before the attempt row exists is a 4xx with no row; a refusal at dispatch is a recorded attempt answered 201 that fails, never a 4xx that could hide an attempt that reached the device. If the sending identity's Companion does not hold the contact, `POST /send-attempts` answers 201 and the attempt ends `failed` with `status_evidence.detail` `contact_not_held: <the contact's name>` (the existing field; no parallel one), nothing is transmitted, no message is created and it is not listed in the history; `GET /send-attempts/{id}` returns it. `GET /send-options` says the same beforehand, per target: `paths.backend` is `unavailable` and `paths.direct` `not_permitted` with reason `contact_not_held`. A Companion whose contact inventory has not been read yet holds no contacts for this rule: a direct message through it fails the same way and its options show the backend path unavailable with that reason, so nothing is ever sent blind. The holders of a contact are one list, used both for who sees the contact and for who can send to it.

**Conversations.** They are listed most recently active first (design choice). A Backend may fold the direct messages of all of a user's identities with one contact into one conversation, or keep one conversation per identity and contact (design choice); either way every direct message carries its own `identity_id` and a send lands in exactly one conversation. A folded conversation's own `identity_id` is the user's primary identity when it is one of the folded identities, otherwise the one of them the Backend created first. It changes only when the primary identity or the set of folded identities changes, never with a message, and the conversation keeps its `id` when it does (design choice: a client selects and labels a conversation by it, so it must not move with traffic). A channel conversation's `identity_id` follows the same rule: the primary identity when it can use the channel, otherwise the one the Backend created first.

**No substitution.** A send names its identity and `identity_id` is required: the Backend never defaults one. A send as an identity that may not send is refused with **403 `identity_receive_only`** or **`identity_device_absent`**, `retryable: false`, records nothing and transmits nothing; it is never sent as the primary or as any other identity. An identity of another user, and one that does not exist, is 404 `not_found`. The attempt's `identity_id` is the one that was named.

### The payload budget

`GET /send-options?identity_id=&target_kind=&target_id=[&scope_id=]` states, for one identity, one target and one scope, what a send can carry, before it is sent. It reads and sends nothing, and it is served only when `send_extensions` is `available` (otherwise 404).

- **`budget`**: `max_bytes` is the most **UTF-8 bytes** of the text the Backend accepts, and `max_bytes = native_payload_bytes - sender_label_bytes - scope_bytes - framing_bytes` (the three overheads are stated). A character is 1 to 4 bytes, so a client counts bytes, never characters. A channel message carries the sender's label in front of the text, so the budget differs by identity and by target kind; a region scope costs bytes of its own. **The label that goes on air is the label of the sending identity, the one `identity_id` names, even though a channel conversation is listed under the caller's primary identity; the budget uses that same label.**
- **`scopes`**, **`scope_id`**, **`paths`**: below. For an identity that is not `authorized` the answer is still 200, with `budget: null`, no scopes and both paths refused with the reason, so the Reader can say why.
- **An over-budget send is refused.** `POST /send-attempts` answers **422 `over_budget`**, `retryable: false`, with the `budget` it was measured against and the `used_bytes` of the text. Nothing is recorded or transmitted. There is **no hidden multi-packet send**, no cut-short text and no retry: a repeat of the same request gets the same answer; the user shortens the draft and sends it as a new attempt (the draft is kept). The 422 of a send is now declared as `SendRefusal`, an `Error` with the two optional members; every `Error` body is a valid `SendRefusal`.
- The check is the Backend's, at the send: the options answer is advice for counting down, and the Backend measures again against the scope the send names.

### Region scope

A send may name `scope_id`, one of the ids `GET /send-options` lists for that identity and target (`breadth` orders them narrowest first; exactly one is `default`, and `wider_than_default` marks every scope broader than it). Omitted, the **default scope is used: the fleet's configured default scope for that kind of target when the fleet has one and it is offered for the target, and otherwise the narrowest scope offered** (decided; the default may therefore be wider than the narrowest scope). The attempt reports the `scope_id` it was accepted in.

- **Never widened.** The Backend sends in exactly that scope or refuses with **422 `scope_not_available`** (`retryable: false`, nothing recorded or sent): never in a wider scope, and never in the default scope in place of one that was named. A scope the target cannot use, and an id that was never offered, are the same refusal. A scope wider than the default is used only when it is named.
- **One scope per attempt.** The scope in force is part of the logical attempt and is the same for every origin the Backend sequences for it (see automatic Backend-origin coordination above): a later gateway origin never transmits in another scope.

### Paths: Backend, Bluetooth, USB

The Backend path is `POST /send-attempts`. A send over Bluetooth or USB is made by the Reader's own device and is never posted there (ADR-012). The Backend states what it permits (`paths`); only the Reader knows what is connected and that the connected device is the identity's own (its key starts with `public_key_prefix`). If the connected, authorized device can send as the selected identity, the Reader prefers it; if it cannot, the Reader does not substitute another identity: it says so and offers the Backend path or a compatible identity, explicitly. A path is never switched after an attempt starts, and an uncertain attempt is never retried on another path. The relay is not a path a client chooses: it is how the Backend carries a Backend-path send when the own Companion cannot (see below).

**Reconciling a direct send: `POST /local-send-reports`** (only when `send_extensions` is `available`). The Reader reports the send its own device made (`local_path` `ble` or `usb`, the device's own `status`, `sent_at`). **A report is a record, never a send:** the Backend transmits nothing because of it (`backend_transmissions` is always 0), whichever peer receives it.

- **One key, one path.** The key of a report is the key of a send, as [cross-peer sends](../contracts/cross-peer-sends/v1/README.md) defines it (the sending identity and the client attempt id, which `Idempotency-Key` must equal). A key that holds a Backend attempt refuses a report with **409 `path_conflict`**, and a key that holds a report refuses a Backend send with **409 `path_conflict`**: an attempt is never moved from one path to the other, so it is never transmitted twice (the no-duplicate-RF invariant of that contract). The same report repeated is 200, the same key with another body is 409 `conflict`.
- **One message in the history, linked on packet evidence only.** Only a send that went out (`status` `transmitted` or `acked`) is listed: a report of `failed`, `timed_out` or `unknown` is recorded (`message_id` is null) and adds no message, because an uncertain send is never listed. A report of a send that went out is linked to a message the Backend itself observed only when its `packet_hash` equals that message's, or, when it carries none, when it has the same text and its `sent_at` is within 60 seconds of the observation, taking the oldest message not yet linked first (design choice). It is never linked by text alone: the same text under another packet hash is another send. The link works **in either order**: whether the report, the Backend's observation or an echo arrives first, history holds one message per normalised packet hash (a Backend may merge when it writes or when it reads a page; only the outcome is the contract), and the first observation of a packet is not an echo while each later one raises `heard.count`. The window compares the device's own `sent_at` with the Backend's clock at the moment it observed the transmission; clock skew counts against the window, and a miss costs a duplicate message, never a lost one. A linked record has `matched: true` and the history gains none, and the message keeps the `message_id` it was first listed under, whichever of the report and the observation came first; otherwise the report adds one outbound message, with `attempt_id` set to the record's `id`. A USB report is shown with `source_path` `unknown`: the existing enum has no `usb`, and a value an older client does not know could break it.
- **Safe to repeat.** A report cannot transmit, so repeating it after a 5xx, a lost answer or a switch of endpoint is always safe, and the rule that an uncertain send is never retried does not apply to it. The refusals `403 identity_receive_only` and `identity_device_absent` apply to a report too: such a local send cannot have happened.
- **Across peers.** The key travels, with a digest of the body and **no text**; a peer that holds it treats the key as possibly transmitted and never transmits it, which is the rule cross-peer sends already states for a state it does not know (naming the state in that contract is listed under what is needed from other contracts). The report itself, with its text, is held by the peer that received it and is not forwarded to a federated peer that did not observe it.
- **Endpoint discovery.** The bounded repost of an ambiguous send (the same instance, at most twice) is unchanged. `over_budget`, `scope_not_available`, `identity_receive_only` and `identity_device_absent` are definite 4xx refusals: nothing waits on them and nothing is posted again. A 429 and a 401 keep the pending treatment that contract gives them.

### A transmitted send is in the history

A send attempt the Backend has **transmitted** is part of the caller's conversation history as one `outbound` message built from its attempt record, **whether or not any observer heard it**. Before this, a channel send nobody heard was only a local bubble in one Reader and was gone after a reload or on another device. The message carries `attempt_id`, `source_path: backend`, `observed_at` set to the attempt's first transmission time, and two optional members:

- **`packet_hash`**: the 16 hex digits that identify the native packet. It is the **merge key**: an observed packet with the same hash IS that message. A message is never merged by its text, so two sends of the same words are two messages.
- **`heard: {count, first_heard_at}`**: how many observers echoed the packet. `count` 0 means transmitted and heard by nothing yet. A later echo raises `count` on the **same** message (the `message_id` does not change); it never adds a second copy.

What stays out: a refused attempt (any 4xx, such as a 409 `path_conflict` or a 422 refusal) is never listed, and an attempt that is queued, held or uncertain stays an attempt only until the Backend has transmitted it. A second device of the same user lists the same message. **`heard` is not an acknowledgement:** a direct message's delivery ACK (the recipient confirmed it) is the `acked` status of the attempt and changes nothing in `heard`, and an echo changes nothing in the attempt's status; a channel send has no ACK. The Reader can therefore say "sent, not heard by any observer yet", "heard by N" or "acknowledged" truthfully. The cross-peer rule is unchanged: one key, one attempt, and the merge is by the packet hash of that attempt.

Compatible: both members are optional and a client that does not know them ignores them; a Backend without the extensions lists neither. The `history` cases execute the rules (unheard then listed with count 0; an echo later, the same message id with count 1 and no duplicate; refused then not listed; a second reader sees the unheard send; held then transmitted; a direct message heard but not acknowledged and the reverse; merging by hash, not by text).

### The relay path: a repeater of the user's own fleet sends when the user's Companion cannot

The Backend path has a second way to reach the air. When the sending identity's own Companion cannot send (the Backend judges that for itself and how it does is not specified here, so no case pins a timeout or an interval), the Backend builds the packet with that identity's key and transmits it through **a repeater of the caller's own fleet**. It is the same Backend-path send, carried by another gateway, and it is automatic: the client asks for nothing, adds nothing to the request and confirms nothing. Everything here is gated by `capabilities.send_extensions` (design choice: the relay is part of the same extension and a separate capability would only let a client advertise the extension without the path it needs to show; a Backend that serves the extensions without the relay path simply does not state `paths.relay` or `relay_origin`, and the client treats an absent member as "no relay").

**Decided:**

1. **Origins: only repeaters of the user's own fleet.** No repeater of another fleet is ever chosen, whatever its state.
2. **Who may use it: any user with an identity**, any sendable identity of the user, the primary or not (an identity that may not send is refused as always, relay or not).
3. **Fallback: automatic.** The message shows that it was sent via the named repeater ("sent via <repeater>"). There is no per-send confirmation.
4. **Cap: none beyond the radio's legal duty cycle.** The Backend adds no limit of its own.

**What the client sees.**

- **The attempt keeps `path: backend`** and gains `status_evidence.relay_origin`: `{id, label}` of the repeater (`null` when the own Companion sends, and when the attempt failed before a repeater was chosen). The same origin is on the message in the history (`relay_origin`, `null` for a message the own Companion sent). A Reader shows "sent via <label>" whenever it is not `null`. The attempt's `path` is the path the client chose, which stays `backend`, because a client that validates the member against the older constant would otherwise break on a value it does not know (design choice, so that an older client is unaffected); the relay is how the Backend carried it.
- **A client cannot ask for a relay by name** (design choice). A relay used while the own Companion is online would serve nothing and add a refusal for it, so there is no request member: the Backend decides from the state it sees when it dispatches the attempt, and the options report what it would do.
- **`GET /send-options`** adds `paths.relay` (`state` and `reason`), per identity and target, and states what the send would do: `available` when the own Companion is offline and an eligible repeater exists. **Eligible means a repeater that the caller's own fleet owns and that is online**: a repeater the fleet only sees through a share or a pairing is never eligible, even when it is the only one online (a design choice, following the first decision). Otherwise `unavailable` with `own_companion_available` (the own Companion sends), `no_eligible_relay` (it cannot and no repeater of the fleet is online), or the reason the send itself is refused (`sending_disabled`, `identity_receive_only`, `identity_device_absent`, `contact_not_held`, which come first, as they do for the Backend path). `paths.backend` stays `available` while the relay carries the send and becomes `unavailable` with reason `no_eligible_relay` when nothing can: the options and the send agree. When the repeater the send would use is known to have no time, `paths.relay` is `available` with reason `duty_cycle_hold` (the send would be held, not failed), so the options and the send agree; the options never name the repeater, because it is chosen at dispatch.
- **Refusals follow the rule above.** Everything checkable before the attempt row exists is a 4xx with no row: the refusals of an identity that may not send, `over_budget`, `scope_not_available` and the sending switch are unchanged and are the same whichever gateway would carry the send. A refusal at dispatch is a recorded attempt answered 201: with no eligible repeater it ends `failed` with `status_evidence.detail` `no_eligible_relay: <the sending identity's name>`, nothing is transmitted and nothing is listed in the history; with a repeater that has no duty-cycle time left it is `duty_held` with detail `duty_cycle_hold: <repeater label>`, `relay_origin` names the repeater, `expires_at` gives the end of its lifetime, and it is not listed in the history. **The hold may arise at dispatch** (the Backend already knows the repeater has no time) **or later** (the repeater itself refuses for duty after the send): the Backend learns the remaining airtime from the repeater's own reports when it has them and otherwise from the repeater's refusal, so no case requires it to know before it sends. A repeater right after it starts has no airtime until it has run (its used airtime is seeded at the limit and recovers as the trailing hour ages out), so a send through it waits held like any other. The device holds a job only briefly, so the held state, `expires_at` and the loss below are the Backend's own: it may send to the repeater again while the attempt is held. **A held attempt is released only when its repeater is online, has time and is still owned by the sender's fleet**, and is then transmitted through that repeater, once. A repeater that goes offline leaves the attempt held until it is back. If it is not released before `expires_at`, the attempt reads `failed` with detail `relay_lost: <repeater label>` and was never transmitted. A repeater that the sender's fleet no longer owns when it would be released ends the attempt `failed` with detail `relay_no_longer_eligible: <repeater label>`. An attempt is never moved to another repeater, never to the own Companion once it is back, and never sent again by itself after `failed` (a client's new attempt, with a new attempt id, is the only retry). When a send is dispatched and some eligible repeater is not known to be out of duty-cycle time, the Backend prefers one of those. A direct message to a contact the sending identity's Companion does not hold is `contact_not_held` and is not relayed.
- **The budget is the same.** A relayed packet carries what the Backend path carries: the sender label of the sending identity, the region scope and the framing, so `max_bytes` for an identity, target and scope is the same offline or online. The radio profile adds no relay overhead (decided by the coder; a profile that does say otherwise states it in `budget.overhead`, which is already how a client counts down). The scope is the one the request named or the default and is the same for the relay (one scope per attempt).
- **"Already heard".** If the repeater answers a relay send with "already heard" (the packet's hash is already on air), the attempt is **not** failed: it counts as transmitted and joins the existing message for that hash through the normal heard merge, so the history keeps one message per hash and `heard` counts it.
- **Heard and history.** A relayed send is an outbound message exactly like another Backend send: it is listed once it is transmitted, with `attempt_id`, `packet_hash` and `heard`, merged by packet hash with what observers echo, and `heard` is still not an acknowledgement. Its `relay_origin` is the one the attempt names. A report of a local send for a relayed key is `path_conflict`: it is a Backend attempt.

**Privacy (a design choice, following the first decision).** The repeaters of a user's own fleet only ever carry the packets of identities of that fleet, so a relayed message is carried by the gateways that already carry that fleet's traffic and by none of another fleet. A repeater of another fleet is never chosen, not even when every repeater of the own fleet is offline and another fleet's is the only one online: the send then fails with `no_eligible_relay`. The origin an answer names is a repeater of the caller's own fleet, so naming it discloses nothing about another fleet; `relay_origin` carries no fleet, no route and no position, only an opaque id and the label the fleet gave the repeater.

**Compatible with every older client and server.** The relay members are additions only: `relay_origin` on an attempt's `status_evidence` and on a message, `paths.relay` in the options, the reason `no_eligible_relay` for `paths.backend`, and the status `duty_held` that an attempt already could have. No required member, no status code and no `path` value changed. An older client that does not read them sees a normal Backend-path attempt (`path: backend`, `transmitted`), and a Backend that does not serve the relay path sends through the own Companion as it always did, offline or not (the unit tests compare the two answers member by member). The one visible change for any client on a Backend that serves the relay path is the outcome of a send whose Companion is offline: it is carried by a repeater (or fails with the reason, or is held) instead of waiting for the Companion.

**Executed.** The `relay` cases (26) cover the automatic fallback, only repeaters of the own fleet, another fleet's repeater never chosen, no eligible relay in the options and the send, the options and the send agreeing as a repeater goes away and returns, the duty-cycle hold and its release, the history's origin and its merging by packet hash, any user with an identity and any sendable identity, the budget, the refusals that come first, the key's single path, a hold that arises after dispatch from the repeater's own refusal, a held attempt that is released only when its repeater is online and has time, `relay_lost` (offline until the lifetime ends, and no time until it ends, with the lifetime `expires_at` shown), `relay_no_longer_eligible`, a repeater that is only shared in never chosen, a repeater with time preferred once another has refused, the options naming the hold, "already heard", a held attempt that is never moved, and an older client.

### Location sharing

**Out of scope for this contract**, by a decision of 2 December 2026: it is deferred behind the consent rules. `content.kind` stays `text`; a message of any other kind, a location included, is 422 `invalid`. The budget, scope and path rules above are written so that a later minor version can add a content kind without changing them.

### Refusals added

`contact_not_held` is not a refusal: it is the failure reason of an accepted attempt (see above).

| Code | Status | Where | Meaning |
|---|---|---|---|
| `identity_receive_only` | 403 | send, report | The identity receives only. |
| `identity_device_absent` | 403 | send, report | The identity's device is not assigned. |
| `over_budget` | 422 | send | The text does not fit the budget; the answer carries `budget` and `used_bytes`. |
| `scope_not_available` | 422 | send, options | The scope is not one this identity and target can use. |
| `path_conflict` | 409 | send, report | The key already holds an attempt on the other path. |

All are `retryable: false`, and a refused request records nothing.

### Design choices of this draft

- **Bytes, UTF-8.** The budget is counted in UTF-8 bytes because the native packet counts bytes; a character count would let a multibyte message through that does not fit.
- **One refusal, no split.** An over-budget text is refused, not split into packets, because a split is a second transmission with its own uncertainty, which the send-safety decision forbids hiding.
- **One options operation.** Budget, scopes and paths are one read for one identity and target, because they depend on each other (the label depends on the target kind, the overhead on the scope).
- **The extension is negotiated by one capability** rather than by the contract minor version, so a Backend and a client can each adopt it independently and a client never has to guess from a version string.
- **A report is its own operation**, not a second kind of send attempt, so that nothing that can transmit shares a route with something that cannot.
- **404 for a send to something the caller cannot see**, as every other read already answers, so that a send is no existence oracle.
- **A report is not refused for its length**: the device has already sent it.
- **USB history shows `unknown`** as the source path (above).
- **Scope is part of the attempt**, the same for every origin of one coordinated send.
- **An identity is resolved before the sending switch is read**, so an identity of another user is a 404 whatever the switch says.
- **An uncertain local send is not listed**: only `transmitted` and `acked` reports join the history.

### Decided: chat send

The three choices that were open are decided, and so are the safeguards that go with the third:

1. **Default scope when the user names none: the fleet default scope.** The send uses the fleet's configured default scope, which may be wider than the narrowest scope. Where the fleet configures none for that kind of target, **the narrowest scope offered is the default** (design choice: it is the only choice that cannot widen a send nobody configured, and a scope the Backend picked for a fleet that never asked for one should not be the widest).
2. **Confirmation before a scope wider than the default: once per conversation.** The Reader asks the first time in a conversation that the user names a scope with `wider_than_default: true`, and remembers the answer for that conversation only; it is never remembered across conversations, and a new conversation asks again. This is a Reader rule: the contract carries what it needs (`wider_than_default` on each scope, so the Reader never compares breadths itself) and the Backend does not enforce a confirmation, because naming the scope in the send is the user's choice.
3. **Reporting a direct Bluetooth or USB send: automatic when signed in.** The Reader reports a direct send automatically whenever it is signed in and online, and after any later reconnection for a send made while it was not. With the safeguards, **also decided by the owner:**
   - a report goes only to the user's own Backend, over their authenticated session (401 without one), and is never forwarded, with its text, to a federated peer that did not observe it (only the key and a digest of the body, no text, travel);
   - it is stored under the same retention and access rules as a message the Backend observed, readable only by those who could read that conversation;
   - nothing is reported while signed out, and nothing queued while signed out is sent later without the user seeing it first;
   - the residual risk is accepted and recorded (below).

### Residual risks

- **A report discloses a message the Backend may never have observed.** Automatic reporting hands the user's own Backend the text of a direct Bluetooth or USB message, including one sent offline on purpose. The safeguards limit who can read it and where it goes; they do not make the Backend unable to read it. A user who wants a message to stay on the device cannot, while reporting is automatic and signed in.
- A peer that did not receive the report cannot show that message in its history until it observes it or the Reader reports it there.
- A queue made while signed out is shown to the user before it is sent; what the Reader shows, and how a user declines, is the Reader's own design and is not specified here.

### Not established

- Real numbers: the native payload, the framing, the sender label and the scope overhead come from the firmware's packet format. The cases use a synthetic radio profile (100 bytes of payload, 4 of framing, a 2-byte label separator, scope overheads of 2, 4 and 0); nothing here has been compared with a packet on air.
- How a Backend learns a transmission of its own device (the observation a report is linked to) and how long that takes.
- The matching of a report to an observation is by identity, conversation, direction and exact text. Two identical messages sent in quick succession could be linked the other way round; no rule distinguishes them.
- `reader-core` carries the shared schemas (draft 4) but has no operation for options or reports yet, so a core cannot supply them through the facade until a later draft adds them.
- The packet hash is the Backend's own identifier of the packet it transmitted; how an observer's packet is matched to it (the hash a real observer can compute) is the reference implementation's and is not specified here.
- The per-operation rate limit of a report, and what a Backend does with a flood of reports.
- The relay path: what makes a Companion "offline" for the Backend (its own judgement, not specified, and a Companion wrongly believed offline is relayed instead of sending); how a Backend picks among several eligible repeaters when it knows no difference (its own choice; the cases pin it only where one is eligible or one has refused); how long an attempt's lifetime is and how often a Backend sends again while an attempt is held; and that a repeater can carry a packet built with an identity key it does not hold, which is a property of the radio protocol and is not tested here.
- No implementation, and no run against hardware or a real Backend.

## Contact and channel writes (M5 draft)

**Draft, additive.** An extension of the OpenAPI document (reader-core mirrors the optional members it adds to `Contact` and `Channel`). The hosted Backend has these routes; the public core in `core/` does not. Whether the production session reports the capability is not recorded here. A reference model in `contracts/` executes the 66 new cases (`reader-writes-reference.mjs`), which proves that the written rules and the cases agree and nothing more. The public facade serves the eight routes by forwarding each to the core (reader-core), and only for a caller whose session lookup reports `contact_channel_writes` as `available`: for any other state, or none, the routes answer 404 after the session and the core is not called. The facade adds no behaviour of its own; it validates the body against this document, checks the Idempotency-Key where it is required, forwards and relays the core's status and code. Its fake core passes all 66 cases.

What it adds, for a Contacts pane and for joining, adding, sharing and leaving channels: adding a contact (from a node the caller can see, by public key, or from a contact link or QR text), the caller's own label and favourite, removing a contact; the catalogue of channels the caller may join, joining one, adding a private channel by name and key, redeeming an invite, sharing a channel as an invite, leaving a channel; and the record of what each of those did on the Companion. The Reader's Contacts page uses the contact writes, and its Channels page the channel writes, over the Backend path.

### Compatible with every older client and server

Every addition is optional or new, and nothing is renamed, removed or made required:

- **Older client, newer Backend.** `Contact` gains the optional `label` and `revision`, `Channel` the optional `can_share`, and `Session.capabilities` the optional `contact_channel_writes`; no required member, status or operation changed (`favourite` and `hash` already existed). The eight new operations are never called by a client that does not know them.
- **Newer client, older Backend.** A client **calls a new operation or reads a new member only when `GET /session` reports `capabilities.contact_channel_writes` as `available`**; an absent member is `unavailable`. An older Backend, or one that switched the writes off, answers 404 `not_found` to every new operation and lists contacts and channels without the new members.
- **Executed.** The unit tests of the reference model run a Backend that serves no writes and one with them switched off, compare the older members of every list with the older Backend's, and freeze the required members and statuses of the schemas and operations that already existed. reader-core mirrors the two shared schemas exactly.

### Contacts: per user for what the user decides, per identity for what a Companion holds

A contact is a shared record in the caller's fleet (see `GET /contacts`: public sources, contacts a Companion of the fleet holds, contacts the fleet's observers heard, the peers of the caller's conversations). The writes follow that model and say which part is whose:

| What | Belongs to | Written by |
|---|---|---|
| The contact on a Companion | One identity's Companion | `POST /contacts`, `DELETE /contacts/{contact_id}?identity_id=` (a **device write**) |
| `label`, `favourite`, `revision` | The user (another user of the same fleet has their own) | `PATCH /contacts/{contact_id}`; nothing goes to a device |
| `display_name` | The node, as it advertises itself | Never written: a label never changes it |

**Authorization is that of the reads, widened by nothing.** A contact the caller cannot see is **404** for every write (never 403, and an id that never existed is the same 404); an identity of another user, and one that does not exist, is 404; an identity whose Companion the caller may not use is **403** `identity_receive_only` or `identity_device_absent`, as for a send. Adding a contact does not make a contact visible that was not (a `contact` source the caller cannot see is 404), and a key or link never resolves to a contact the caller cannot see: it makes the caller's own record, with the name the caller gave and none of the advertised name of a contact of another fleet. A key that is a contact the caller can see is that contact.

**Add** (`POST /contacts`, `Idempotency-Key`): `identity_id` and a `source`:

| `source.kind` | Members | Meaning |
|---|---|---|
| `contact` | `contact_id` | A contact the caller can see (a heard node, or one another Companion holds), put on this identity's Companion |
| `public_key` | `public_key` (64 lowercase hex digits), `name` (1 to 32 UTF-8 bytes) | A contact by full key, shown under that name until the node advertises its own |
| `link` | `link` | A contact link, or the text of a QR code that encodes one |

The contact link is `mecon-contact:v1?key=<64 lowercase hex digits>&name=<percent-encoded UTF-8, 1 to 32 bytes>` with an optional `&kind=companion|repeater|room_server` (design choice: the format is this contract's own and is to be aligned with the firmware's native share format if it has one). Anything else is **422 `invalid_link`**, with nothing recorded: another prefix or version, a missing, repeated or unknown parameter, a key of another form, a name that is empty or over 32 characters, a bad percent escape. A QR code encodes the same string; decoding it is the Reader's.

**Label and favourite** (`PATCH /contacts/{contact_id}`): `label` (a string of 1 to 64 UTF-8 bytes, trimmed by the Backend, or `null` to clear it) and `favourite`, at least one of them, and an optional `expected_revision`. Every change raises the caller's `revision` of the contact by one; a request that changes nothing leaves it. With `expected_revision` the write is applied only when it equals the current `revision`, otherwise **409 `revision_conflict`** and nothing changes; without it the write is last-writer-wins. A label that is empty after trimming is 422 `invalid`.

**A session made by an endpoint exchange** (draft 24): a write on a session that an endpoint-discovery exchange created (`contracts/endpoint-discovery/v1`) is refused **403 `authorization_stale`** (`retryable: false`, the cookie kept) while the Backend is stale: it has peers and has not converged with any of them for more than 3600 seconds. Reads, the stream and the Backend's own sign-ins are unaffected, and a Backend with no peers is never stale. The code is a code of the existing 403 of every write; no operation or member is added, and the endpoint-discovery routes are not part of this contract.

**The title of a contact conversation** (draft 23) is the caller's own `label` for that contact when it has one, otherwise the contact's `display_name` as the caller's `GET /contacts` shows it; the Backend's own fallback title (for example a key prefix) is used only when the contact is gone, that is, no longer listed for the caller. It is per caller: another user's conversation with the same peer keeps that user's title. A label change, including `label: null`, changes the title on the next read of the conversation (list and by id), and the Backend then emits a `conversation` event carrying the new `title`. A channel conversation's title is not changed by this draft.

**The initial read mark** (draft 25): a caller with no read mark on a conversation reads it as marked up to the newest row that existed when the conversation first became visible to that caller; for a new account that is its first sign-in. Rows from before then are not unread. A read mark the caller has set always takes precedence over the initial mark. **The cap** (draft 25): a Backend may cap `unread_count`; when the true count is above the value returned, it sets the optional `unread_count_capped: true`, and a client shows such a count as "N+".

**Remove** (`DELETE /contacts/{contact_id}?identity_id=`, `Idempotency-Key`): removes the contact from that identity's Companion by a device write. The contact stays listed while another Companion of the fleet holds it or the fleet's observers heard it, with the caller's own label. One that identity's Companion does not hold is **409 `not_held`**; a repeat of a removal that already happened, under a new key, is 404 once the contact is no longer listed.

### Channels

**The catalogue** (`GET /channel-catalogue`, not paged) lists the channels the caller is authorised to join, each with `joined` (a Companion of the caller already carries it), its `visibility` and the one-byte `hash`. A channel outside it is not listed and **404** to join, never 403. It never carries a key.

**Add** (`POST /channels`, `Idempotency-Key`): `identity_id` and a `source`:

| `source.kind` | Members | Meaning |
|---|---|---|
| `catalogue` | `channel_id` | Join an authorised channel of the catalogue |
| `key` | `name` (1 to 32 UTF-8 bytes), `key` (32 lowercase hex digits: the 16-byte channel key) | Add a private channel by name and key. The caller may share it |
| `invite` | `invite` | Redeem an invite link, or the text of a QR code that encodes one |

**The key is write-only.** It is accepted here, once, and never returned, logged or shown again: not in an answer, an error, a device write or an invite. What other reads show of it is `Channel.hash`, the first byte of the SHA-256 of the 16 key bytes as two lowercase hex digits (the value a device's channel list reports). The replay of every case watches every answer and the Backend's log for any key it was given or holds. A key that is a channel the caller already carries (or made) is that channel, under its own name, and the same key twice on one Companion is **409 `already_member`**; a key of a channel the caller cannot see is never resolved to it.

**Share** (`POST /channels/{channel_id}/invites`) mints an invite for a channel the caller may share, the link `mecon-channel:v1?invite=<token>` (an opaque token of 22 to 128 URL-safe characters, so at least 128 bits when random; a QR code encodes the same string) with `expires_at` and `max_uses`. **The invite carries no key**: it is a bearer reference the Backend resolves when someone redeems it, and the Backend puts the channel on the redeemer's Companion itself, so the key never leaves the Backend after it was entered (design choice: the alternative, an invite that holds the key, would put the key into every chat and screenshot the invite is shared in). **Who may share is the Backend's grant, not a consequence of reading the channel**: `Channel.can_share` is `true` for the one who added the channel by key and for whoever the Backend grants it; another caller who can see the channel is **403 `channel_not_shareable`** (and so is the public channel, which needs no invite); a channel the caller cannot see is 404. A link that is not an invite link is 422 `invalid_link`. Redeeming grants that channel and nothing else, to whoever holds the invite whatever their fleet, and does not make them a sharer.

**An invite is limited** (decided). The answer carries `expires_at` and `max_uses`, which the Backend chooses: an invite lives **at most 7 days** (the Backend may choose less) and the Backend's default `max_uses` is **1**, a single use. A request body (optional) may ask for a shorter life (`expires_in_s`, 1 to 604800) or fewer uses (`max_uses`), and never gets more than the Backend allows; the answer states what it got, and a request for more than 7 days is 422 `invalid`. Each **successful** redemption, by a user whose Companion did not carry the channel, uses one. The same user redeeming again while still a member is **409 `already_member`** and uses nothing, as does any other refused redemption (403, 422) and a repeat of an accepted one under its `Idempotency-Key`. After `expires_at`, or once `max_uses` redemptions have been made, **any further redemption is 404, the same as for an unknown invite** (so a user who is already a member, redeeming an exhausted invite, is told 404, not 409). Revoking an invite before then is **not specified yet**: until it is, these limits are all that bounds a bearer link. A Backend may answer **429 `throttled`** with `Retry-After` when a session mints invites too fast; nothing is minted then.

**Leave** (`DELETE /channels/{channel_id}?identity_id=`, `Idempotency-Key`) takes the channel off that identity's Companion by a device write. The public channel is **403 `public_channel_fixed`**; a channel that Companion does not carry is **409 `not_member`**; a channel the caller cannot see is 404. Leaving does not revoke invites already given and does not delete the channel's history.

### Device writes: accepted, then maybe failed

A contact or channel write changes what a Companion holds, and the Backend cannot know the Companion's state beforehand, so it follows the rule of a send: **everything the Backend can judge before a write exists is a 4xx with nothing recorded; otherwise the answer is 201 with a `device_write`, whatever happens on the Companion afterwards.** A repeat under the same `Idempotency-Key` with the same request is 200 with the same write; with another request, 409 `conflict`. A refused request leaves its key free.

A `DeviceWrite` has `kind` (`contact_add`, `contact_remove`, `channel_add`, `channel_leave`), the `identity_id` and `target`, a `status`, a `detail` and, once a channel write is applied, its `slot` (1 or more):

| `status` | Meaning |
|---|---|
| `queued` | The Companion is offline, or the Backend has not read its contacts and channel slots yet: the write waits and is applied, in the order made, once the Companion is reached and read. The contact or channel is listed as if it were applied, so the Reader shows what the user asked for |
| `applied` | The Companion has it |
| `failed` | The Companion could not. The contact or channel is as it was. `detail` starts with the reason and a colon: `device_full: <contact name>` (no room for another contact), `no_free_slot: <channel name>` (no free channel slot), `queue_expired: <name>` (the write waited past its lifetime; how long that is, is the Backend's own) |

`GET /device-writes/{write_id}` reads one (the caller's own; another user's, and an id that never existed, are 404). **Channel slots:** a write to a Companion goes through its slots; slot 0 is the public channel of every Companion and is never added, replaced or left, so joining the public channel is 409 `already_member`; the first free slot of 1 or more is used, and one freed by a leave is used again. A Companion with no free slot refuses at dispatch, which is the accepted-then-failed `no_free_slot`, never a 4xx (design choice: the Backend cannot know a Companion's slots before it asks). A write to a contact or channel reaches only the Companion of the identity it names, never another Companion of the user.

**A Companion is never written before it is read** (draft 21). Until the Backend has read a Companion's contacts and channel slots (a fresh Companion, for example), every contact or channel write to it is accepted and stays `queued`; once the inventory has been read, and the Companion is reachable, the waiting writes are applied in the order made and a channel write's slot is chosen then. So the Backend never overwrites a contact or a channel slot it has not seen, such as a channel the owner keeps on a real device. A waiting write still ends `queue_expired` when its lifetime ends. The cases read Dora's fresh Companion (the `read-inventory` action) before they join it to a channel, and `channels-34` pins the wait.

Direct writes over Bluetooth or USB are the Reader's own, made on its connected device; this contract adds no report of them: a contact or channel changed directly reaches the Backend only the way the Companion's inventory does today. Not established below.

### Refusals added

| Code | Status | Where | Meaning |
|---|---|---|---|
| `invalid_link` | 422 | add contact, add channel | A contact link or an invite link that is not one |
| `already_held` | 409 | add contact | The identity's Companion already holds the contact |
| `not_held` | 409 | remove contact | It does not |
| `already_member` | 409 | add channel | The Companion already carries the channel (the public channel included) |
| `not_member` | 409 | leave channel | It does not |
| `revision_conflict` | 409 | update contact | `expected_revision` is not the current revision |
| `channel_not_shareable` | 403 | share | The caller may not share the channel |
| `public_channel_fixed` | 403 | leave channel | Slot 0 is never left |

`identity_receive_only` and `identity_device_absent` (403), `not_found` (404), `conflict` (409, the key with another request), `invalid` (422), `throttled` (429, with `Retry-After`, `retryable: true`, on the share only), `csrf_failed` and `origin_rejected` (403) are as before. All but `throttled` are `retryable: false`, and a refused request records nothing. Every write operation needs the CSRF token and the Reader's own origin.

### Design choices of this draft

- **One capability for both.** `contact_channel_writes` gates all eight operations: contacts and channels are written by the same Reader screens, and a second flag would only let a Backend advertise half a feature.
- **Label and favourite are per user; the contact on a Companion is per identity.** The existing contact model is a shared, fleet-scoped record, so a user's own annotations cannot be written onto it, and a Companion's contacts cannot be written per user.
- **The invite carries no key** and the Backend redeems it (above).
- **A write is accepted, then may fail,** and a queued write is listed as if applied.
- **A key never resolves to a contact or channel the caller cannot see.**
- **A label is trimmed by the Backend.** A label is 1 to 64 bytes and a name 1 to 32 bytes **in UTF-8** (the firmware's fields count bytes), so a multibyte name has fewer characters than its limit; the schema's `maxLength` bounds characters only as a necessary condition, and the Backend counts bytes.
- **The link formats are this contract's own** until the firmware's are known.
- **`queue_expired`, how long an invite lives within the 7-day maximum and how the Backend learns a Companion is offline are the Backend's own,** and no case pins a duration.
- **No event kind is added.** A Reader reads the device write it was given.

### Decided: contact and channel writes

1. **Who may share a channel: the adder and granted sharers.** Sharing is allowed for the user who added the channel by key, plus anyone the Backend grants (`can_share`); reading a channel is not enough.
2. **Removing a contact removes it only from the Companion of the named identity.** The Backend never hides a contact the Companion would still hold, and removes it from no other Companion.
3. **Anyone holding an invite may redeem it, for that one channel, and the invite is limited.** The limits are the contract's (above): at most 7 days, `max_uses` defaulting to 1, 404 once spent or expired.

### Open choices

All three are design choices of this draft.

1. **Should a write over a directly connected Companion (Bluetooth or USB) be reported to the Backend?** Decided: not in this draft. Options: (a) not in this draft, (b) a report like a local send report. Recommendation: (b) in a later draft, once the Reader's own flows exist.
2. **Should a device write raise an event** (a new kind on the event stream) rather than be polled? Decided: no. Recommendation: add `device_write` to the stream with the Reader.
3. **One flag or two** (contacts, channels)? Decided: one. Recommendation: one.

### Not established

- Real numbers: the room a Companion has for contacts and channels, and the lifetime of a queued write, come from the firmware and the Backend; the cases use a synthetic world (two contacts on one Companion, two channel slots on another) and nothing here has been compared with a device.
- Whether a real Companion applies a contact or channel write the way the reference does: that its slot numbers are as stated, that a repeated write is harmless, and what it answers when it is full. The `detail` reasons are the Backend's reading of it.
- How a Backend learns that a Companion is offline, and that a contact or channel changed directly on a device (the inventory refresh) reaches the Backend's view, are not specified.
- The link and invite formats are not compared with any firmware or other client's share format; the QR encoding and its error correction are the Reader's.
- The rate limits of the writes (the share names 429 but no threshold), and revocation of an invite, are not specified; an invite is bounded only by its lifetime and uses until revocation exists.
- The lifetime of an invite within its 7-day maximum is the Backend's, so no case pins it; the cases pin the uses (`max_uses`), and the clamping of a request is shown by the unit tests of the reference.
- `reader-core` carries the two optional members of the shared schemas but has no operation for the writes, so a core cannot supply them through the facade until a later draft adds them.
- No Backend implementation (the Reader's Contacts and Channels pages use the writes against mocked Backends only), and no run against hardware or a real Backend.

## Web Push (M6 draft)

**Draft, additive.** Part of the OpenAPI document. The facade forwards it to the core when the session lookup reports `web_push` as `available`, and answers 404 otherwise. The hosted Backend has these routes; the public core in `core/` does not. Whether the production session reports the capability is not recorded here. A reference model in `contracts/` executes the 40 cases (`reader-push-reference.mjs`), which proves that the written rules and the cases agree and nothing more.

What it adds, so the Reader can notify a user of a new message while it is closed: the Backend's VAPID public key, registering and unregistering a browser's push subscription, listing the user's subscriptions, a test push, the user's preferences (direct messages, channel messages, muted conversations), and what one push carries (`PushPayload`).

### Compatible with every older client and server

Every addition is new or optional, and nothing is renamed, removed or made required:

- **New operations:** `GET /push/key`, `GET` and `POST /push/subscriptions`, `DELETE /push/subscriptions/{subscription_id}`, `POST /push/subscriptions/{subscription_id}/test`, `GET` and `PATCH /push/preferences`.
- **New capability:** `capabilities.web_push`. A Backend that does not serve Web Push omits it, a client reads an absent member as `unavailable`, and the operations then answer 404.
- **New refusal:** 422 `push_endpoint_rejected`.
- A draft 13 client never calls these operations and is never pushed to.

### Subscriptions: one per browser, bound to the session

- **Registering.** The Reader asks `GET /push/key` for the application server key, subscribes in the browser, and sends the subscription's `endpoint` and `keys` to `POST /push/subscriptions`. `keys.p256dh` must be a key a push service can encrypt to (RFC 8291): an uncompressed P-256 point, 87 base64url characters that decode to 65 bytes with the prefix 0x04, both coordinates below the field prime, on the curve (draft 21). The schema's pattern checks only the length; any other key is 422 `invalid` and nothing is recorded, as is an `auth` secret that is not 16 bytes. A browser's own `PushSubscription` always gives such a key. The answer is 201, or 200 for an endpoint the same user already registered (the keys are replaced and it is bound to the asking session). A subscription made with a VAPID key that is no longer current (`key_id`) is 422, and the Reader subscribes again.
- **Bound to the session.** A subscription lives while the session that registered it lives. It follows the session when the Backend renews or rotates it (the same sign-in under a new session id). It is deleted when the session ends: by logout, by revocation, or by expiry without renewal. So signing out stops pushes to that browser even when the Reader's own unsubscribe never arrives. The Reader also calls `DELETE /push/subscriptions/{subscription_id}` before it logs out.
- **One endpoint, one owner.** An endpoint another user holds moves to the caller, and the other user's subscription is deleted, so a browser that changed hands never receives the previous user's pushes.
- **Listing.** `GET /push/subscriptions` lists the caller's own subscriptions, each with the origin of its endpoint, `current` for the one bound to the asking session, and when a push was last accepted for it. It never shows the keys or the full endpoint.
- **Gone.** A push service answer of 404 or 410 deletes the subscription.

### The endpoint allowlist

The Backend sends an HTTPS request to every endpoint it pushes to, and the endpoint comes from the client. So the Backend **must** check each endpoint against a configured allowlist of push service hosts (for example the hosts of the major browser vendors' push services; the list is the Backend's configuration). An endpoint that is not `https`, names a host outside the allowlist, carries user information, a port other than 443 or a fragment, or is longer than 2048 characters is 422 `push_endpoint_rejected`, and nothing is recorded. This is what keeps the push path from reaching internal addresses.

### What a push carries

**The message text is shown** (decided). A push for a message carries the conversation id (to open it on a click), the conversation kind, the sender label and the text: the same values the Reader's conversation view shows for that message, and nothing the conversation view would not. It never carries a key, a token, an identity or device id, an email address or anything of another conversation. The text is cut at a character boundary so the payload is at most 3000 UTF-8 bytes, and `truncated` says whether it was.

**Native push is a different case.** This section is about Web Push to a browser, whose push carries the message text. A push to the native app goes through the platform's push service and is content-free: its payload carries the conversation ID only, with no message text, sender or unread count, and the app fetches the content over this API. The registration of a native push token is [draft 28](#native-push-tokens-draft-28), and what the push carries is written [there](#native-push-tokens-draft-28) too.

**The trade-off.** The browser vendor's push service carries every push. With Web Push encryption (`aes128gcm`, RFC 8291, sent with VAPID, RFC 8292) it cannot read the content, but it sees that a push happened, its size and its timing.

**The Topic.** The `Topic` header travels unencrypted to the push service. It lets the push service replace an undelivered push of the same conversation, so it is per user and conversation. It is opaque: for example a keyed hash under a Backend secret, cut to 32 base64url characters. It reveals no conversation, user or message id, so the push service cannot link pushes to conversations across users.

**Other headers.** `Urgency: high` for a message and `normal` for a test, and a `TTL` of at most 86400 seconds.

### When a push goes out

One push to each of the user's live subscriptions, for a new inbound message (never the user's own) in a conversation the user can read, when:

- it is a direct message and `direct` is on (on by default), or it is a channel message and `channels` is on (off by default);
- and the conversation is not muted.

Nothing is pushed for history the Backend learns late (a backfill or an import) unless it is newer than the subscription. Preferences are per user: every subscription of the user follows them. `PATCH /push/preferences` replaces the muted list (at most 500 conversations, each one the caller can read), raises `revision` by one on a change, and with `expected_revision` refuses a stale change with 409 `revision_conflict`.

A test push (`POST .../test`) goes to one subscription whatever the preferences. A Backend may throttle it (429 with `Retry-After`; nothing is sent).

### The Reader

The Reader's service worker shows a notification for a `message` push, unless a focused tab already shows that conversation, and opens the conversation on a click. On an iPhone or iPad, Web Push works only for the Reader installed to the home screen (iOS 16.4 and later), not in a browser tab.

### Refusals added

| Code | Status | Where | Meaning |
|---|---|---|---|
| `push_endpoint_rejected` | 422 | register a subscription | The endpoint is not one the Backend may send to (scheme, host, port, user information, fragment or length) |
| `unsupported_platform` | 422 | register or remove a native push token | (draft 28) The `platform` is not `apns` |
| `invalid_token_shape` | 422 | register or remove a native push token | (draft 28) The `token` is not an APNs device token (lowercase hexadecimal, 64 to 200 characters) |

The operations also use `invalid` (422: bad keys, including a `p256dh` that is not an uncompressed P-256 point, a stale `key_id`, a mute list that names a conversation the caller cannot read), `revision_conflict` (409), `throttled` (429), `not_found` (404: another user's subscription, or the capability is off), and the usual CSRF and origin refusals (403) on every operation that changes something.

### Decided: Web Push

- **Pushes show the message text** ("Show the text"), with the trade-off above stated in the contract. The payload is otherwise minimal.

### Design choices of this draft

- **Subscriptions are bound to the session** and follow a renewed session. Otherwise pushes would outlive a sign-out, or stop on every renewal.
- **Preferences are per user, not per browser.** A user who mutes a conversation mutes it everywhere.
- **The cases observe the push service.** A case reads what a synthetic push service accepted with an `observe` step (see the cases README), so a Backend's replay can pin when a push goes out and what it carries.

### Not established

- Delivery to the browser: the Backend learns only that the push service accepted a push.
- The allowlist's real hosts, and how a Backend learns a session was renewed, are the Backend's own.
- How a Backend tells "new" from "learned late" is its own; no case pins it.
- The Reader re-registers on every start, but a subscription the browser itself replaces between starts (`pushsubscriptionchange`) is registered only at the next start.
- **Residual risk of "one endpoint, one owner".** A caller who learns another user's endpoint URL can register it and so take that subscription over. They read nothing, since the keys they send are their own and pushes go to the endpoint encrypted for those keys, which the browser cannot decrypt. But the victim stops receiving pushes until the Reader registers again, so the Reader registers its subscription again on every start.

## Session roles (M7 draft)

**Draft, additive.** The Reader API adds two optional members to `Session.capabilities`, mirrored as optional members of the session lookup's `Caller.capabilities`:

- `fleet`: `available` when the account owns at least one fleet, an empty one included; `unavailable` otherwise.
- `admin`: `available` for an Instance Admin; `unavailable` otherwise.

The two are independent: an Instance Admin who owns no fleet has `admin` and not `fleet`. They tell the Reader whether to show the Fleet workspace and the administration sections of Settings, and they **grant nothing**. Every operation stays authorized on the server as before; an account that owns one fleet is still refused on another, and neither role reads a member's conversations, in its own fleet or another (`fleet` is for the Fleet workspace's own operations, which are authorized in their own contracts), and a refusal wins over a capability read earlier. Both are as of the session read, so a role that changes shows at the next read.

- **Compatible.** No required member, status or operation changed. A client that knows neither member ignores them; a Backend that does not report them omits them, and a client reads an absent member as `unavailable` (it then shows neither section, which is the truthful default).
- **Executed.** Two cases in the `fleet-roles` world: `session-17` (an account with no role reports both `unavailable`; a fleet owner reports `fleet` and is answered 404 on a member's conversation in the same fleet and on one in another fleet) and `session-18` (an Instance Admin who owns no fleet reports `admin`, lists none of a fleet member's devices, and is answered 404 on the same two conversations).
- **The facade** relays both members from the session lookup as they come, refuses a lookup answer that names an unknown capability or a role state outside the enum (503, fail closed), and authorizes nothing on them.
- **Not established:** no operation of this contract is scoped to a fleet owner or an Instance Admin yet; the Fleet and administration operations are separate contracts (device management among them).

## Sign-in links (M9 draft)

**Draft.** The Reader API has a link page and its confirmation, which binds the approval to the client that asked, with a typed confirmation code, and **changes M1's login**: no poll sets the cookie any more. Reader-core carries the same steps (`approveLogin`, `confirmLogin`).

- **Why a code.** Without it, whoever holds a `request_id` receives the session once the mail's recipient approves: an attacker could start a login for someone else's address, keep polling, and wait for the victim to press the button in a genuine mail. Now the approval only shows a code; the session goes to the client the code is typed into.
- **The flow.** `POST /login` starts a request (its `request_id` holds 128 or more random bits) and mails a link; the mail never carries the code. The link opens `GET /login/link#token=...`: the token is in the URL fragment, which no server or log sees; the page's script (`GET /login/link/script.js`, same origin, no inline script) moves it into the page's form. Opening the page approves nothing, so a mail scanner or link preview changes nothing; the page says "if you did not ask for this, close the page". `POST /login/link` confirms it; the page that answers shows the **confirmation code** and when the login was started. The Reader that asked sees `approved` on its poll, asks its user for the code, and sends it to `POST /login/{request_id}/confirm`; the correct code answers 204 with the session cookie, once, and later polls read `delivered`.
- **The code** is 8 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (no 0, O, 1, I or L), about 40 bits. A request takes at most **5** codes: each wrong one is 422 `code_rejected` with `attempts_left`, and the fifth ends the request (the right code is then 404 and the poll reads `expired`). A code sent before the link is confirmed is 409 `not_approved` and counts no attempt. Deliberately, so that no answer tells whether an address has an account, a well-formed request id that was never issued answers the same 409 `not_approved` while a request started at its time would still live (as a request for an address with no account does); a malformed id, or one past that lifetime, is 404. The confirm step is pre-session (no CSRF token) and follows the Origin rule of `POST /login` and per-source limits.
- **Link kinds.** A **login link** shows the code and signs no browser in. A mailed **invitation** activates its account after the POST and signs no browser in; the person then signs in by `POST /login`. A **bearer link**, printed by an operator for a first administrator, a recovery or an invitation where the Backend sends no mail, signs the confirming browser in (303 with `Set-Cookie`): it is a separate, named flow, never mailed, single use, and short-lived, and an instance without mail is operator-mediated for sign-in.
- **Refusals** on the link POST are pages: 404 for a token that approves nothing (unknown, used, expired, or its account cannot use it), one answer for all of them; 403 for the Origin rule; 429 over the limit; 503 when the Backend cannot answer.
- **Pages.** No inline script or style; `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. A page's words are not part of the contract.
- **Session lifetime.** A session lives 30 days from sign-in, absolute: there is no idle expiry and no renewal. Renewal waits for its own contract.
- **Executed.** The cases `session-06`, `-07` and `session-19` to `session-29`, with the actions `approve-login` (which captures the code the page shows), `login-link`, `sign-in-link`, `invite-link` and `unissued-request-id` (a well-formed request id never issued: `session-28` pins that, while young, its poll reads `pending` and its code is 409 `not_approved`, as for an address with no account, so no answer is an account oracle; `session-29` that a malformed or too old one reads `expired` and its code is 404).

## Agent tokens (draft 20)

**Draft, additive.** A script or agent may present an agent token, minted through the access-tokens API ([`contracts/access-tokens/v1`](../contracts/access-tokens/v1/openapi.yaml)), as `Authorization: Bearer <token>` on any operation that takes the session, instead of the cookie. A browser never holds one, and a Reader that signs in with the cookie sees no change.

- **One credential.** A request with both a cookie and an agent token is 401 `unauthenticated`. A token that is unknown, expired or revoked is 401 `unauthenticated`; the Backend sets and clears no cookie for a token request and never logs the token.
- **No CSRF or Origin check.** A request with a token carries no `X-CSRF-Token` and is not judged by its `Origin`: a token is not sent by a browser on its own, so the cross-site attacks those checks stop do not apply.
- **Scope.** A token names the areas it may use and whether it may write. A write with a token whose scope does not cover it is 403 `forbidden`. `POST /logout` with a token is 403 `forbidden` and changes nothing: a token ends when its minter revokes it, or when it expires.
- **`GET /session`.** With a token it answers `credential: agent_token` and **no** `csrf_token`; with the cookie it answers `csrf_token` and no `credential`. The `Session` schema states this: `csrf_token` is required exactly when `credential` is absent.
- **Rate.** A token has a per-minute rate. Every operation that reads or writes data through the session may answer **429 `rate_limited`** (`retryable: true`) with `Retry-After` when the token is over it; the request changed nothing. A cookie session never gets it. Operations that already answered 429 `throttled` keep that code for their own limit.
- **Executed.** Case `session-30` (the action `agent-token`): the token's session has no CSRF token and reads like the cookie session of the same user, and its logout is refused.

## Device assignment offers (M8 draft)

**Draft, additive, built in part.** Part of the OpenAPI document. The public core has the list and the decline, behind `[assignment_offers]`, and not the accept; the hosted Backend has the routes, and whether the production session reports the capability is not recorded here. A reference model in `contracts/` executes the 19 cases (`reader-offers-reference.mjs`), which proves that the written rules and the cases agree and nothing more. The facade forwards the three routes to its core when the session lookup reports `capabilities.assignment_offers` as `available`, and answers 404 after the session otherwise. The calls between the facade and a core are published in reader-core and the session lookup.

A Fleet Owner gives a device to a person by offering it to their account, and the person accepts the offer. This section is the person's half: listing the offers made to their own account and accepting or declining one, so that a client signed in only to the Reader API can be given a Companion without any other interface. The Fleet Owner's half (making and withdrawing an offer) belongs to device management (see "Not established").

### Compatible with every older client and server

- **New operations:** `GET /assignment-offers`, `POST /assignment-offers/{offer_id}/accept`, `POST /assignment-offers/{offer_id}/decline`.
- **New capability:** `capabilities.assignment_offers`. A Backend that does not serve the offers omits it, a client reads an absent member as `unavailable`, and the operations then answer 404 (`offer-capability`).
- **New schemas:** `AssignmentOffer`, `AssignmentOfferList`, `AssignmentOfferState`.
- **New refusals:** 409 `offer_expired`, `offer_answered`, `offer_withdrawn`, `offer_authority_lost`, `device_assigned`, and since draft 31 `user_not_in_fleet`, `assignment_limit`, `device_busy`. A client that does not know one of them reads a 409 that is not retryable and shows that the offer was not answered.
- A draft 15 client never calls these operations; nothing it reads changes.

### An offer

An offer names one device (its id, the same id `GET /devices` lists it by once it is assigned, its role and its label), the offerer by display name only (`offered_by.display_name`: the offerer account's own display name, or `a fleet owner` when it has none; never an email address, an account id or anything derived from an email address, its local part included), when it was made (`created_at`), until when it may be answered (`expires_at`; the lifetime is the Backend's own) and its state. The ids and states are the ones the offer side of device management uses:

| State | Meaning |
|---|---|
| `pending` | Made and not yet answered or ended; the only state that is listed and may be answered |
| `accepted` | Accepted by the account it was made to; the device is assigned to that account |
| `declined` | Declined by the account it was made to; nothing was assigned |
| `withdrawn` | Withdrawn by the offerer, or replaced by a newer offer of the same device |
| `expired` | Reached `expires_at` while still `pending`: an offer is expired once the Backend's clock says `now >= expires_at`, whether or not anything has swept it |

Every state but `pending` is final. A device has at most one `pending` offer: the offering half withdraws the older offer when it makes a newer one.

### Rules

- **`offer-own`: only the caller's own offers.** `GET /assignment-offers` lists the `pending` offers made to the caller's own account, newest first, not paged. An offer made to another account is never listed, and an accept or a decline of it is 404 `not_found`, the answer for an offer that does not exist, never 403. That holds for every caller, the offerer, a Fleet Owner and an Instance Admin included: an offer is answered only by the account it was made to.
- **`offer-authority`: the offerer's authority, again at the accept.** An offer is only as good as the offerer's authority now. At the accept the Backend checks that the offerer still holds `device.assign` on the device (in device management: still a Fleet Owner of the device's fleet). If not, the accept is 409 `offer_authority_lost` and nothing changes: the device is not assigned, and the offer stays `pending` (the offerer may regain the right, or the person may decline). A decline needs no authority of the offerer. A client that got `offer_authority_lost` keeps showing the offer, says the person who offered it can no longer give the device, and offers only the decline; it does not retry the accept by itself.
- **`offer-held`: a device another account holds.** An accept of a device that is assigned to another account is 409 `device_assigned` and nothing changes: neither account's assignment, and the offer stays `pending` and may be declined. This is the conservative answer of this draft; the offering half of device management decides how a reassignment works and may relax it (for example by ending the other assignment first).
- **`offer-recheck`: the rules of an assignment, again at the accept** (draft 31). What was true when the offer was made may have changed. An accept is 409 `user_not_in_fleet` when the offer was made to an account of the device's fleet and the caller is no longer in it; `assignment_limit` when the caller already holds five devices (a device the caller holds already is not counted again); and `device_busy` while an update is open on the device. Nothing changes, the offer stays `pending`, and it may be declined. These are the refusals of device management's `dm-offer-answer`, in its order. An offer made to an address is not refused `user_not_in_fleet`: the accept makes the account a member. A client offers only the decline after `user_not_in_fleet`; after the other two the person can change what stands in the way (give a device back, wait for the update) and accept again. A client never repeats the accept by itself.
- **`offer-idempotent`: an answer is replayed by its key.** An accept and a decline carry an `Idempotency-Key`, scoped to the caller. The same key with the same request (the same operation and the same offer) replays the first answer, 200 with the same body, whatever has happened to the offer since. The same key with another request (a decline after an accept, or another offer) is 409 `conflict` and changes nothing. A refusal records nothing, its key included, so the key may be used again. A missing or malformed key is 422 `invalid`.
- **`offer-effect`: what an accept does.** An accept assigns the device to the caller with the effect of the offerer's own `device.assign` in device management: the assignment is in force at once, `GET /devices` lists the device by the id the offer named, and its identity, if one is linked, is listed by `GET /identities`. The answer is the offer, now `accepted`.
- **`offer-closed`: an offer that cannot be answered.** An expired offer (`now >= expires_at`; an answer at exactly `expires_at` is too late) is 409 `offer_expired`; one already accepted or declined (by another request) is 409 `offer_answered`; one the offerer withdrew or replaced is 409 `offer_withdrawn`. Nothing changes, and none of them is listed.
- **`offer-order`: the order of the refusals.** An accept is refused at the first of: the capability (404); CSRF and origin (403); a missing or malformed key (422 `invalid`); an offer to another account or one that does not exist (404 `not_found`); the key (its replay, 200, or 409 `conflict`); `offer_expired`; `offer_answered`; `offer_withdrawn`; `offer_authority_lost`; `device_assigned`; `user_not_in_fleet`; `assignment_limit`; `device_busy`. A decline follows the same order up to `offer_withdrawn`. So a key reused on another account's offer is 404, and an expired offer whose offerer has also lost the right is `offer_expired`.
- **`offer-capability`.** The three operations are served only when `capabilities.assignment_offers` is `available`; otherwise each answers 404. The two answers are writes: they need a valid CSRF token and the Reader's own origin (403 `csrf_failed`, `origin_rejected`), like every other write.

### Refusals added

| Code | Status | Where | Meaning |
|---|---|---|---|
| `offer_expired` | 409 | accept, decline | The offer is past `expires_at` |
| `offer_answered` | 409 | accept, decline | The offer was already accepted or declined |
| `offer_withdrawn` | 409 | accept, decline | The offerer withdrew or replaced the offer |
| `offer_authority_lost` | 409 | accept | The offerer no longer holds `device.assign` on the device; nothing changed, the offer stays `pending` and may be declined |
| `device_assigned` | 409 | accept | The device is assigned to another account; nothing changed, the offer stays `pending` and may be declined |
| `user_not_in_fleet` | 409 | accept | (draft 31) The caller is no longer in the device's fleet; nothing changed, the offer stays `pending` and may be declined |
| `assignment_limit` | 409 | accept | (draft 31) The caller already holds five devices; nothing changed, the offer stays `pending` and may be declined |
| `device_busy` | 409 | accept | (draft 31) An update is open on the device; nothing changed, the offer stays `pending` and may be declined |

All eight are `retryable: false`. The operations also use `conflict` (409, the key with another request), `invalid` (422, the key), `not_found` (404: another account's offer, an unknown one, or the capability is off) and the usual CSRF and origin refusals (403).

### The cases

`offers.json`, 19 cases in the `assignment-offers` world (Olga owns the `north` fleet and has offered five Companions: three to Pia, one of them already Quinn's, one to Quinn, and one to Rosa, who holds five devices). The world has a clock and adds six actions: `advance-clock` (the clock moves, no sweep), `expire-offers` (a sweep), `withdraw-offer`, `lose-assign-right`, `leave-fleet` and `set-update`, and the switch `assignment_offers`. They cover an accept and what it changes in `GET /devices` and `GET /identities` (with and without a linked identity), a decline, another account's offer, the offerer who lost the right, a device another account holds, an account that left the fleet or holds five devices, a device with an open update, the replay and the key conflict, an offer expired by the clock alone at exactly `expires_at` (and open the second before), an expired, an answered and a withdrawn offer, the order of the refusals, the capability switched off, and the session, CSRF and origin refusals. The reference model checks after every step that an assignment changes only by an accepted offer, that no offer is accepted after its offerer lost the right or takes a device another account held, that none is accepted outside the fleet, over five devices or during an update, that a device has at most one pending offer, that a final state stays final, that no answer carries an email address and that no offerer is named by an email address or its local part.

### Design choices of this draft

- **The states are those of the reference Backend's offers** (`pending`, `accepted`, `declined`, `withdrawn`, `expired`), so that a Backend that already keeps offers serves this section without a migration.
- **One code per reason an offer cannot be answered**, rather than one code for all, so the Reader can say which it is.
- **A lost authority leaves the offer `pending`**, rather than ending it: the refusal changes nothing, as for the other refusals, and the person can still decline it. A Backend may withdraw such an offer by itself; the person then sees `offer_withdrawn`.
- **An offer of a device another account holds is refused** (`device_assigned`) until the offering half defines a reassignment.
- **Expiry is by the clock**, at `now >= expires_at`; a sweep is allowed but never needed.
- **A refused accept or decline records nothing, its key included.** Only an answer that changed the offer is replayed.
- **The list is not paged.** A person has few open offers, as with `GET /identities`.

### Not established

- **The offer side.** The device management contract in this repository has no offer step yet: `device.assign` there assigns at the apply. Making an offer, its lifetime, who it may be made to (an address without an account), withdrawing it and the limits on offers are for that contract, which must use the ids and states of this section. Until it has them, a Backend makes offers by its own means.
- An offer of a device that is not a Companion: the schema allows every device role, and no case makes one.
- Events: no event kind announces a new offer; the Reader reads the list again when it is opened.

## Native coverage credentials (M10 draft)

**Draft, additive, target, not built.** Part of the OpenAPI document. A reference model in `contracts/` executes the 29 new cases (`reader-native-reference.mjs`), which proves that the written rules and the cases agree. The public core (`core/`, module `coverage_sources`) and the public facade (`reader-backend/`) serve it and replay the 29 cases: in process, over HTTP against a stub core and over HTTP against the core, where the coverage service reads the core's own records for the uploads; no deployment serves it.

The coverage ingestion contract defines a credential of kind `native` for a source, the route it uploads to and the consent that route checks, and says nobody has defined how a person's app gets either. This section does: a signed-in person's own app install is given a source and its `native` credential, records and withdraws the consent the upload route checks, lists, rotates and revokes it. The credential's value is the bearer secret of `POST /api/coverage/v1/observations`; every other word about that route stays in its own contract.

**Scope of this section.** A source of scope `user`, owned by the session's account, in the session's Deployment (`native-scope`). A source of a fleet and a global source are not created, listed or managed here: how a fleet owner or an Instance Admin creates a credential for those (`cred-scope` in coverage ingestion) is not defined by this API, and a body that asks for one is 422 `invalid`.

### Compatible with every older client and server

- **New operations:** `GET` and `POST /coverage-sources`, `GET /coverage-sources/{source_id}`, `POST /coverage-sources/{source_id}/consent`, `POST /coverage-sources/{source_id}/consent/withdraw`, `POST /coverage-sources/{source_id}/credentials`, `POST /coverage-sources/{source_id}/credentials/{credential_id}/revoke`.
- **New capability:** `capabilities.coverage_sources`. A Backend that does not serve them omits it, a client reads an absent member as `unavailable`, and the operations then answer 404 (`native-capability`).
- **New schemas:** `CoverageSource`, `CoverageSourceList`, `CoverageSourceCreate`, `CoverageCredential`, `IssuedCoverageCredential`, `CoverageCredentialRef`, `CoverageConsent`, `CoverageConsentRequest`, `CoverageWithdrawRequest`, `CoverageSourceId`.
- **New refusals:** 409 `source_retired`, `consent_not_recorded`.
- A draft 21 client never calls these operations; nothing it reads changes.

### The operations

| Operation | Answers |
|---|---|
| `GET /coverage-sources` | 200 the caller's own sources, newest first, not paged |
| `POST /coverage-sources` (`Idempotency-Key`, body `{label?}`) | 201 `{source_id, credential: {id, kind, created_at, expires_at, value}}`; 200 the replay, without the value; 409 `conflict`; 422 `invalid` |
| `GET /coverage-sources/{source_id}` | 200 `CoverageSource` (the source, its consent record or null, every credential without its value); 404 |
| `POST .../consent` (body `{notice_version, scope: "deployment_storage"}`) | 201 the `ConsentRecord`; 200 consent was already granted, the record that stands; 409 `source_retired`; 422; 404 |
| `POST .../consent/withdraw` (body `{with_deletion}`) | 200 the record, now withdrawn; 409 `consent_not_recorded`; 422; 404 |
| `POST .../credentials` (`Idempotency-Key`) | 201 the new credential with its value; 200 the replay, without the value; 409 `conflict`, `source_retired`; 404 |
| `POST .../credentials/{credential_id}/revoke` | 200 the credential, now `revoked` (also when it already was); 404 |

Every write is a write of the cookie session: a valid CSRF token and the Reader's own origin (403 `csrf_failed`, `origin_rejected`), and an agent token is refused (`native-session`). The three reads take either.

### Rules

- **`native-own`: only the caller's own sources.** The account lists, reads and changes the sources it owns. Another account's source is 404 `not_found`, the answer for one that does not exist, never 403, for every operation and every caller, an Instance Admin included; a malformed source id is 404 too. A credential belongs to one source and is revoked only through it: another source's credential id is 404.
- **`native-issue`: one source, one credential.** `POST /coverage-sources` creates one source of scope `user` owned by the session's account, in the session's Deployment, and one `native` credential for it. The Backend sets the `source_id` (`src_` and 16 hex digits, stable for the life of the source and across rotation); no member of the body names a source, a scope, a fleet or an owner (`CoverageSourceCreate` allows only an optional `label` of 1 to 64 characters that tells the person's installs apart). `expires_at` is `null` when the credential has none. A source accepts nothing yet: until consent is recorded an upload is 403 `consent_required`.
- **`native-once`: the value is shown once.** The value of a credential is in the 201 that issues it (a creation or a rotation) and in no other answer of any operation: not a replay, a list, a get, a revoke or a refusal. A Backend never logs it. A client that did not keep it rotates the credential. A credential has a state, `active`, `revoked` or `expired` (at or past `expires_at`: refused as an unknown credential, 401 `unauthenticated`; no case pins a lifetime).
- **`native-idempotent`: a creation and a rotation are replayed by their key.** Both carry an `Idempotency-Key`, scoped to the caller. The same key with the same request replays the first answer as 200 **without the value**, naming the source and the credential as it now stands (a credential revoked since is `revoked`). The same key with another request (another body, or the other operation) is 409 `conflict` and changes nothing. A refusal records nothing, its key included. A missing or malformed key is 422 `invalid`.
- **`native-consent`: consent is recorded before the first record is accepted.** `POST .../consent` records the `ConsentRecord` of coverage ingestion (`consent-record`), with its members and types verbatim: `source_id`; `granted_by`, the account that holds the source (its `user.id` of `GET /session`, set by the Backend); `granted_at` (Unix seconds, the Backend's clock); `notice_version`, the identifier of the notice the holder was shown, given by the client; and `scope`, `deployment_storage` (storage in this Deployment only), which the client must send, so that a request that says anything else is 422 `invalid`. While consent is granted a repeat is 200 with the record that stands: the first notice stays the one agreed to. Until it is recorded an upload is 403 `consent_required` and nothing is stored; after a withdrawal 403 `consent_withdrawn`. These are coverage ingestion's codes, not redefined here.
- **`native-withdraw`: withdrawal, with or without deletion.** `POST .../consent/withdraw` with `with_deletion: false` stops future uploads (403 `consent_withdrawn`) and keeps the source, its credential and what was delivered; consent may be recorded again (201, a new record). With `with_deletion: true` the source is **retired for good** (coverage ingestion section 7.4): its records are deleted on every peer, no later record is accepted, **every credential of the source is revoked** (an upload is 401 `credential_revoked`), the source is listed with `state: retired`, and a new consent is a new source (409 `source_retired` on a consent or a rotation of it). A withdrawal of consent that was never recorded is 409 `consent_not_recorded`; a repeat is 200 with the record that stands; a withdrawal with deletion after one without retires the source and keeps the first `withdrawn_at`.
- **`native-revoke`: revocation is effective at once.** From the moment `POST .../revoke` answers, the upload route refuses the credential with 401 `credential_revoked`; what it delivered stays (`cred-revocation`). A repeat is 200 and changes nothing. The source and its consent stay. A client that gets `credential_revoked` stops using the credential and tells its person.
- **`native-rotate`: a new credential for the same source.** `POST .../credentials` issues a new credential for the same source (the `source_id` is unchanged) and, in the same operation, revokes the source's previous credential: a source never holds two active credentials, and a rotation that fails changes nothing. The consent is unchanged, so a source that never had consent still needs it. A rotation after a revocation issues a new credential. A retired source is 409 `source_retired`.
- **`native-session`: a credential is bound to its source, not to a session.** Signing out, a revoked or expired session and a renewed one leave the credential as it is, because the app uploads without a session. The app revokes its own credential when its person signs out of it, by calling the revoke operation before the logout. **Cookie session only:** an agent token reads (`GET`) but every write is 403 `forbidden`: a credential that writes data is never minted, rotated or revoked by a script on the account's behalf.
- **`native-account`: deleting an account.** Deleting an account revokes all its credentials and withdraws consent with deletion for each of its sources, so each is retired. How an account is deleted is not defined here; no other account's source changes.
- **`native-capability`.** The operations are served only when `capabilities.coverage_sources` is `available`; otherwise each answers 404.
- **`native-order`: the order of the refusals.** A write is refused at the first of: the session (401); the capability (404); CSRF and origin (403); an agent token (403 `forbidden`); a missing or malformed key (422 `invalid`, creation and rotation); a source of another account or one that does not exist (404 `not_found`); the body (422 `invalid`); the key (its replay, 200, or 409 `conflict`); the source's state (409 `source_retired`, `consent_not_recorded`). So a malformed body for another account's source is 404, and a key replayed for a source retired since is its replay.

### Refusals added

| Code | Status | Where | Meaning |
|---|---|---|---|
| `source_retired` | 409 | consent, rotation | Consent was withdrawn with deletion: the source accepts no new consent and no new credential; create a new source |
| `consent_not_recorded` | 409 | withdrawal | The source has no consent record to withdraw |

Both are `retryable: false`. The operations also use `conflict` (409, the key with another request), `invalid` (422), `not_found` (404: another account's source, an unknown one, an unknown credential, or the capability is off), `forbidden` (403, an agent token on a write) and the usual CSRF and origin refusals (403).

### The cases

`native.json`, 29 cases in the `native-coverage` world (Ada and Ben are ordinary accounts and Dora an Instance Admin; the world holds no source, and each case creates what it needs). The world adds two actions, `native-upload` (the runner uploads one valid observation to coverage ingestion's route with the credential it is given and records the answer in the observable `native-uploads`) and `delete-account`, the observable `retired-sources`, and the switch `coverage_sources`. The cases cover the capability, the session, CSRF and origin on each write; the issue and what a list shows; the value that never comes again (a replay, a list, a get); the key's replay and conflict, per caller; a body that asks for a fleet or global source; consent before and after, repeated, malformed, withdrawn with and without deletion and recorded again; another account's source on every operation; a revocation at once, repeated, and its reach; rotation, its replay and its order; a sign-out, a revoked session and the app that revokes first; an account's deletion; an agent token; and the order of the list. The reference model checks after every step that a source has at most one active credential and a retired source none, that a revoked credential stays revoked, that nothing is stored unless the credential was active and consent granted at that moment, that a credential's value is in exactly one answer, and that a list or get shows the caller's own sources only.

### Decided by the coder, not asked of the owner

Each follows the Issue's request and settles what it left open, and each can be reversed by a later draft.

- **Who may contribute is the account itself.** Coverage ingestion already decides it (`cred-scope`: a user creates a credential for their own source), so no fleet owner or Instance Admin approves a source, and any signed-in account with the capability may create one. The Issue's question of a product choice does not arise.
- **A person's own source is created and its credential issued in one call**, and consent is a separate call. Consent is the person's act and has its own lifetime (it can be withdrawn and given again), while a credential is replaced by rotation; folding consent into issue would tie two lifetimes together and would record consent before the notice was shown.
- **The credential is bound to the source, not the session,** so a sign-out or a revoked session does not break the app's uploads, which run without a session; the app revokes its credential itself, which is also the only way the app can say "this install no longer collects". A server that revoked on sign-out would stop collection whenever a cookie expired.
- **Cookie session only for writes.** A script with an agent token could otherwise mint a bearer secret that writes data into the account's coverage; the account's own browser or app does it. Reads are open to a token so an agent can show what exists.
- **A withdrawal with deletion retires the source and revokes its credentials,** so a retired source can never accept a record again whatever a stale peer still honours; this follows coverage ingestion's `fed-source-retire` and makes `credential_revoked` the one answer.
- **Consent may be given again after a withdrawal without deletion,** by a new record on the same source; after one with deletion a new source is needed, as coverage ingestion says.
- **The first notice stands on a repeat.** A repeat while consent is granted is 200 with the record that stands rather than a new notice, so what was agreed to is never silently replaced; a newer notice needs a withdrawal first.
- **A rotation revokes the previous credential at once.** A grace period would leave two active credentials; a client that loses the answer replays the rotation by its key, and one that lost the value rotates again.
- **The list shows revoked credentials,** without their values, so the person sees what was revoked and when; the Backend may stop listing one after a time it chooses.

### Not established

- **The format of the value and of the credential id, and how long a revoked credential stays listed,** are the Backend's.
- **Propagation.** How fast a peer that has not heard of a revocation, a rotation or a withdrawal stops honouring the old credential is the application-state federation's (coverage ingestion section 12); this API says only what the answering Backend does.
- **Expiry.** `expires_at` and the `expired` state exist, and no case pins a lifetime or an expired credential.
- **Fleet and global sources,** and a fleet owner's or an Instance Admin's own way to create their credentials.
- **How an account is deleted,** and whether a person may delete a retired source from the list.
- **A limit on the sources one account may create.** A Backend may refuse a creation with 429 `throttled`; no case pins one.
- **Not run against an app.** The cases pass a reference model; nothing here was run against a Backend or the MECON iOS app.

## Packet hash of an inbound message (draft 26)

**Draft, additive.** `Message.packet_hash`, which a [chat send extension](#a-transmitted-send-is-in-the-history) Backend already gave an outbound message it transmitted or observed, is now also given on an **inbound** message, and its computation is defined here with golden vectors, so that every Backend, and any other source of packets, names one packet by one hash.

### Compatible with every older client and server

The member is the one that already exists, optional and `null` or absent where there is none: a client that does not know it ignores it, and a Backend that does not compute it omits it. No operation, status, refusal or request changes. A Reader that reads `packet_hash` on an outbound message reads it the same way on an inbound one.

### Rules

- **What is hashed.** SHA-256 over: the payload type as one byte (the packet header's payload-type field, 0 to 15); then, **only when the payload type is TRACE (9)**, the path length as one byte; then the packet's payload bytes. The payload only: not the header, the transport codes or the path. The first 8 bytes of the digest are written as 16 **uppercase** hex digits, the pattern `^[0-9A-F]{16}$` that the member already had. This is the MeshCore firmware's own packet identity.
- **One packet, one hash, one message.** The route, the transport, the path taken and the signal do not enter, so the same packet heard by several observers or over several routes has the same hash. A Backend that receives the same packet again does not add a message: it is the message that hash already names. Two packets with different hashes are different messages, also when their words are the same.
- **Computed once.** A Backend computes the hash once per received packet, from those bytes, and stores it uppercase. A hash a route reports in lowercase is normalised to uppercase first (the merge-key rule of the chat send extensions).
- **No hash, no merge.** A message the Backend holds no packet for has no `packet_hash` (`null` or absent), and is never merged by its text.

### The golden vectors

[`contracts/reader-api/v1/packet-hash-vectors.json`](../contracts/reader-api/v1/packet-hash-vectors.json) holds five made-up packets (no real key, node or message), each as the payload type, for a TRACE packet the path length, the payload as hex, and the expected hash. They show that a TRACE packet's path length enters the hash (`ph-03`, `ph-04`: the same payload, 3 and 5) and that the payload type does (`ph-02`, `ph-05`: the same payload, types 2 and 5). The reference in `contracts/` (`packetHash` in `reader-chat-send-reference.mjs`) computes each from its bytes, and its check fails if one differs; a Backend's own test is expected to reproduce the same five.

### The cases

`packethash-01` to `packethash-03` (`cases/packethash.json`, the action `receive-channel-hash`): an inbound message carries the hash it was given for its packet; the same packet heard twice is one message with one hash; two packets that differ only in their payload type carry different hashes. They are checked statically against the schema and replayed against the public facade's fake world; the reference does not execute them, because the computation is what the vectors pin.

### Not established

- **Not computed by the public core.** The core has no message store, so no public Backend computes the hash at ingestion yet; this section defines what it must compute when one does.
- **Other sources.** A hash from another source (an observer's report, an export, a firmware log) merges with a Backend's hash only if its source used this same computation; a hash computed otherwise is a different name and must not be written into `packet_hash`.
- **Collisions.** 8 bytes of SHA-256 are not collision-free; the firmware's own identity has the same width, and a Backend that merges by hash alone accepts that risk. Nothing here makes a merge safe against a deliberate collision.
- **Not run against hardware.** The vectors are computed from the written rule; they have not been compared with hashes logged by a device.

## Native push tokens (draft 28)

`PUT /push/native` registers the native app's push token for the signed-in session and `DELETE /push/native` removes it. The operations are the registration only; what a push carries is under **The push** below. It is an optional capability: the session says `capabilities.push_native` is `available`, `unavailable` or `forbidden`, or leaves it out, and a Backend that does not serve it answers 404 `not_found`. An agent token has no session to bind a token to: its capability is `forbidden` and both operations answer 404.

**Request (both operations).** `{platform, token, app_id, environment}`. `platform` is `apns`; `token` is the device token as lowercase hexadecimal, 64 to 200 characters; `app_id` is the app's bundle identifier (letters, digits, `.` and `-`, 1 to 155 characters); `environment` is `production` or `sandbox`. Both operations need the session cookie and the CSRF token.

**Answer.** A registration answers the `NativePushRegistration`: `platform`, `app_id`, `environment` and `registered_at`. It never carries the token. A removal answers 204 with no body.

**Rules.**
- The order of refusals is the session (401, 403 for CSRF or Origin), then the capability (404), then the shape of the body (422 `invalid`), then a `platform` other than `apns` (422 `unsupported_platform`), then a `token` that is not an APNs device token (422 `invalid_token_shape`).
- An installation is the `platform`, `app_id` and `environment`. A session holds one token per installation: the first registration is **201**; the same token again is **200**, unchanged; another token for the same installation replaces the first (**200**).
- A token belongs to one account. A token another account holds is **409 `conflict`** and nothing moves. The same account registering a token it holds on another of its sessions moves it to the asking session (200).
- A removal of a token the session's account does not hold, or holds not at all, is 204 and removes nothing: another account's token is never removed and the answer does not tell the cases apart.
- A session's tokens end with it: logout, revocation and expiry remove them. A removed account's tokens are removed with it.
- The token appears in no answer and no log line of the facade or the core.

**The push.** For a new inbound message in a conversation the account can read, a Backend that sends native pushes sends each of the account's registrations a background push (`apns-push-type: background`, `apns-priority: 5`). Its whole payload is:

```json
{"aps":{"content-available":1},"conversation_id":"<id>"}
```

- `conversation_id` is a top-level string of 1 to 128 characters: the `id` of the conversation in this API.
- There is no alert, message text, sender, channel name or unread count, and no other member. The app fetches the conversation itself.
- One push may stand for several messages of the conversation, and a push may arrive twice, late or not at all. It is a hint to fetch, not a record of a message.

**Cases.** `nativepush-01` to `nativepush-19` (`cases/nativepush.json`, world `native-push`, which has the switch `push_native` and the observable `native-push-tokens`): the capability and its switch, a registration (201), a repeat, a replacement, another installation, a removal and the removal of an unknown token (204), another account's token (409, and its removal that changes nothing), the same token on two installations, logout, the end of one session and a move between sessions, both refusal codes, a schema-invalid body, CSRF and Origin, and an agent token.

### Not established

- **No sender.** Nothing here sends a push, and the token is held for a sender that does not exist yet.
- **Not run against a device.** No app has registered a token with a real core; the cases run against the facade's fake core, the stub core and the public core only.

## Reports (draft 27)

`POST /reports` lets a signed-in user report a message or a contact. It is an optional capability: the session says `capabilities.reports` is `available`, `unavailable` or `forbidden`, or leaves it out, and a Backend that does not serve it answers 404 `not_found` on the route.

**Request.** `{target, conversation_id, message_id?, contact_id?, reason, note?}`. `target` is `message` (then `message_id` is required and `contact_id` is not allowed) or `contact` (then `contact_id` is required and `message_id` is not allowed); `conversation_id` is required with both. `reason` is one of `spam`, `abuse`, `harassment`, `illegal`, `other`. `note` is optional plain text of at most 1000 characters. The request is a write: session cookie, `X-CSRF-Token` and `Origin` as for every other write, and no `Idempotency-Key`.

**Answer.** The `Report`: `report_id`, `target`, `conversation_id`, `message_id` or `contact_id`, `reason` and `created_at`. It never carries the note.

**Rules.**
- The order of refusals is the session (401, 403 for CSRF or Origin), then the capability (404), then the shape of the body (422 `invalid`), then whether the caller can read the target (404).
- A target the caller cannot read is **404 `not_found`, never 403**, and nothing tells it apart from a target that does not exist: a conversation the caller cannot see, a message that is not in the named conversation, and a contact the caller's `GET /contacts` does not list all answer the same.
- A report is idempotent per caller and target. The first is **201**; the same caller reporting the same target again is **200** with the same `report_id` and the first report's reason and `created_at`: the repeat's reason and note are ignored.
- An agent token never has the capability, so it gets the 404.

**Cases.** `reports-01` to `reports-11` (`cases/reports.json`, world `reports`, which is `two-fleets` with the switch `reports`): the capability and its switch, a message report (201), a contact report (201), a repeat of each (200, same id), unreadable targets (404), a reason outside the five, a note of 1000 and 1001 characters, wrong shapes and the session and CSRF refusals. They are checked statically against the schema and replayed against the public facade's fake world.

### Not established

- **No storage.** The public core serves no reports operation and stores nothing, so no public Backend keeps a report yet; the facade, its fake core and the stub core exercise the route only. What a stored report would hold beyond this answer is not set here.
- **No review side.** Who reads a report, what follows from it and any admin route for it are not part of this contract.
- **The note.** The contract bounds its length only. Whether it is kept, shown or searched is for the Backend that stores it; it never appears in an answer or a log of the facade.
- **No rate limit is pinned.** A Backend may answer 429 as for any write.

## Request ids and diagnostics (draft 29)

**Request ids.** Every operation takes an optional `X-Request-Id` request header, a UUID, and every response carries `X-Request-Id`: the request's value when it is a UUID, else (absent or malformed, never refused) a UUID the server makes. The echo keeps the client's value byte for byte, with no change of case. The value is the client's choice, so it is not unique (a retry may reuse it): a server logs and indexes it, but never keys a record on it. The `request_id` of an error body is the same value, so a failure can be named on both sides. The `request_id` of the login operations is a different thing and is unchanged.

**Diagnostics.** `POST /diagnostics` takes `{records: [...]}` from a signed-in session: 1 to 200 records in at most 64 KiB, with closed schemas. A record holds `at`, `kind` (`phase`, `request`, `stall` or `error`), `path` (a route template such as `/conversations/{id}`), `status`, `duration_ms`, `error_class`, `request_id`, `app_version` and `app_build`. The answer is 202 `{accepted: n}`.

- **Content-free.** No message text, no names, no keys and no filled paths. The `path` pattern refuses digits (other than a version segment) and anything that looks like a UUID, but cannot tell a literal segment from a name: the sender is bound by the rule.
- **Retention and visibility.** Records are kept for 14 days and are visible only to the account that sent them and to operators.
- **Refusals, in this order.** 401 without a session; 403 for a failed CSRF or Origin check, and for an agent token, which has no session; 413 `payload_too_large` over 64 KiB; 422 `invalid` for an unknown member or a bad value; 429 `throttled` with `retry_after_s` past 30 accepted batches an hour a session. Nothing of a refused batch is recorded.

**Cases.** `diagnostics-01` to `diagnostics-16` (`cases/diagnostics.json`). They cannot pin the bound to the byte, since a runner chooses the JSON encoding.

**Not established.** The facade and the public core serve `POST /diagnostics` and the request ids in tests only, on no deployment; no operation reads the records back yet. No app implements either rule yet, and no reference model executes the cases.

## Events and synchronization

SSE event envelope: `{event_id,kind,occurred_at,resource_id,version}`. Kinds include message, conversation, device status, attempt status, authorization changed, resync required and session revoked. Cursor is opaque, scoped to the authenticated user and expires according to server policy. Reconnect with the `Last-Event-ID` header or the `cursor` query parameter (both accepted; the header wins when both are present). `resource_id` is the conversation id for `message` and `conversation`, the server attempt id for `attempt_status` and the device id for `device_status`. On expiration or permission changes, discard cached unauthorized data and reload authorized snapshots. Do not replay private content after revocation. When the stream's own session is revoked or ended on the server, the Backend sends one `session_revoked` envelope (`resource_id` null) and ends the stream; the Reader returns to sign-in as on a 401 and does not reconnect with that session. The Backend sends an SSE comment heartbeat every 25 s while idle; a client treats 50 s without bytes (two intervals) as a dead stream. Heartbeats are transport-only.

## Multi-endpoint operation (proposed)

**Proposed, not part of the published contract.** The published contract describes one Backend. In the [deployment profiles](DEPLOYMENTS.md) a Reader may know several endpoints of one Deployment: direct trusted Local, a Cloud peer and Local via Proxy. A separate, versioned [endpoint discovery and failover contract](../contracts/endpoint-discovery/v1/README.md) is a published draft (implemented in part and not deployed: see [migration status](MIGRATION_STATUS.md)); this section records the intent so that the Reader API does not drift from it, and the draft changes no operation of this contract.

- **Preference and failover (accepted):** direct trusted Local, then Cloud, then Local via Proxy. Configured endpoints are monitored; the client fails over and recovers automatically with bounded hysteresis, values to be decided from measured availability. Both Internet endpoints are known and watched when configured, but a command is sent to one endpoint at a time, never fanned out.
- **Per-endpoint state:** the session, cookie and CSRF token belong to one instance and origin ([security](SECURITY_AND_PRIVACY.md#endpoint-trust-and-the-proxy-target)). Event cursors are scoped to the authenticated user and the instance; after a switch the client reconciles by `resync required` or by cursor, never by assuming a cursor is valid on another peer.
- **Safe commands:** every send attempt keeps its client-chosen identity and idempotency across endpoints, and the peers recognise it, choose the one that transmits and treat a partition by the shared draft [cross-peer sends](../contracts/cross-peer-sends/v1/README.md). An attempt whose result is uncertain is never retransmitted automatically (ADR-012 extends across endpoints); drafts stay until the user decides.
- **Boundaries:** the internal session-lookup and reader-core routes are never part of any endpoint a Reader sees. The draft states the catalogue, its authenticity, enrollment, the session exchange, behaviour under partition and with stale authorization, and carries conformance cases (two synthetic peers and a Proxy, outage, restart, roaming and negative cross-Deployment cases); it records the decisions of 2 December 2026 (same-Backend repost only, navigation with a handoff for the web Reader, the Local Backend endpoint for the native client only) and what the web Reader cannot do that a native client can. One additive item for this contract is listed in the draft: the code `authorization_stale` on the existing 403.

## Acceptance

Publish OpenAPI and synthetic fixtures for authorized and forbidden account/fleet/identity cases, direct/channel messages, BLE-only and Backend-only operation, uncertain sends, reconnect, expired cursor and revocation. Replayable conformance cases live in `contracts/reader-api/v1/cases/` (see its README): each names a synthetic world, a sequence of requests and the status, schema, headers and values expected, and `contracts/validate.mjs` checks every case against the OpenAPI document. A Backend serves this API when it passes every case. Contract tests enforce isolation, stable idempotency, correct status evidence, and preservation of existing Reader behavior. Hardware/browser acceptance is tracked separately in the Reader's availability evidence.
