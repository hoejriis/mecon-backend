# The prose of reader-core

Hand-written, with `overlay.yaml` the only input of `openapi.yaml` that is. Each section is named by the comment above it:
`info`; an operation (its summary, then its description); an operation and a status; a shared response; a schema or
`Schema.property` that is derived. Run `python3 scripts/gen_reader_core.py` in `contracts/` after a change.

<!-- info -->
Target specification, not a claim that any core serves it today. This
document is a draft and may change by pull request until a core implements
it and a core implementer has reviewed it.

The public Reader facade (`reader-backend/`) serves the browser-facing
Reader API (`contracts/reader-api/v1`). It owns HTTP towards the browser:
cookies, Origin and CSRF plumbing, request validation, status mapping and
stream framing. Everything about who may see what is the **core**'s. The
facade resolves the session cookie with `contracts/session-lookup/v1` and
then makes one call here per Reader API operation, one operation per
method of its `ReaderCore` port. The core's answers carry the Reader API's
own resource shapes (the schemas below marked "Same as the Reader API"
are copies of that document's components, and `contracts/validate.mjs`
fails if one drifts), so the facade relays them unchanged.

**Transport.** As session lookup: plain HTTP on the deployment's private
network between the facade and core containers, never routed through the
public reverse proxy, never reachable from a browser. The facade sends the
per-deployment service token, `Authorization: Bearer <service token>`, read
from a mode-600 file mounted read-only into both containers. The base URL,
including any path prefix in front of `/reader/`, is the deployer's choice.

**One shape for every call.** Every operation except `getHealth` is a
`POST` with a JSON body. A body is the one place the caller reference and
every argument travel, so one schema per operation decides what is
well-formed, and nothing about the caller appears in a URL, where access
logs and proxies would keep it.

## Order of checks

Every operation answers the first of these that applies:

1. **401 `service_unauthorized`**: the `Authorization` header is missing or
   is not the deployment's token. Nothing else is read.
2. **422 `malformed_request`**: the body is not JSON or breaks the
   operation's request schema (a missing or extra member, a `limit` outside
   1 to 200, a `cursor` over 512 characters, a `wait_s` over 25, a
   `client_address` that is not an IP literal). The body is fixed,
   `{"code":"malformed_request","retryable":false}`, and echoes nothing
   from the request. It is a facade bug, never an answer about the caller.
   One exception: on `createSendAttempt`, a well-formed body whose
   `request` member breaks `SendRequest` (empty, too long or non-text
   content, an unknown target kind) answers 422 `invalid`, the code the
   Reader API answers for the same refusal, one whose text does not fit
   the budget answers 422 `over_budget`, one that names a scope the send
   cannot use answers 422 `scope_not_available`, and a send as an identity
   of the caller's own that cannot send answers 403 `identity_receive_only`
   or `identity_device_absent` (see "Sends").
3. **503 `core_unavailable`** (`retryable: true`): the core cannot answer
   now.
4. **403 `session_ended`**: the call carries a `caller` whose session is not
   live (see "The caller reference").
5. The operation's own answer.

## The caller reference

Every caller-scoped operation carries `caller`, `{user_id, session_ref}`,
the two members of the `Caller` the session lookup returned, in its body.
The facade sends nothing else about the caller, and the core needs nothing
else: it derives role, grants and scope from its own records. The core
re-checks the reference on every call: the session named by `session_ref`
must exist, be neither revoked nor expired, and belong to `user_id`. If
not, the answer is **403 `session_ended`** (`retryable: false`), the same
body whichever of those failed. The facade may hold a `Caller` for a few
seconds (the session-lookup cache), so a session can end between the
lookup and this call; the facade then answers the browser as for a
session that no longer resolves (401 `unauthenticated`, cookie cleared)
and an open event stream sends `session_revoked` and closes.

`logout` is the one exception: it ends the session if it is live and
answers 204 either way, so a repeated or late logout is not an error.

## Agent tokens (draft 15)

A caller may be an agent token: the session lookup (draft 9) answers a
`Caller` with `credential: agent_token` for the bearer the facade
resolved, and its `session_ref` is the token's id. The facade sends that
`caller` here exactly as a session's, and the core re-checks it the same
way (403 `session_ended` once the token is revoked or expired). An agent
token has a per-minute rate: every caller-scoped operation but `logout`
(an agent token never logs out; the facade refuses that itself) may
answer **429 `rate_limited`** (`retryable: true`, `retry_after_s`, and a
`Retry-After` header of the same seconds) when the caller is an agent
token over its rate. It is checked after the caller reference and before
the operation runs, so a refused call changes nothing. A session caller
never gets it. The facade passes it on as the Reader API's 429
`rate_limited` with the same `Retry-After`.

## Scope is the core's

The core scopes every answer to the caller; the facade never filters,
widens or merges. A resource that does not exist and one the caller may
not see get the **same answer**: 404 with exactly
`{"code":"not_found","retryable":false}`, never 403, so no call is an
existence oracle. Instance Admin and Fleet Owner grant no access to other
users' private messages or keys.

## Pagination

A paged list takes an optional opaque `cursor` (1 to 512 characters, absent
for the first page) and an optional `limit` (1 to 200, default 50) and
answers the Reader API's list shape: `items`, `next_cursor` (null on the
last page) and `as_of`. History cursors never expire. A `limit` or
`cursor` outside the schema is 422 `malformed_request`; a well-formed
cursor the core cannot decode for that list is 422 `invalid`. Neither is
clamped or read from the start.

## Sends

`createSendAttempt` is idempotent by `client_attempt_id`, per caller: the
same id with the same request answers **200** with the existing attempt
(nothing is sent again); the same id with a different request is **409
`conflict`**; a new id answers **201** with the new attempt. Two users may
use the same id without meeting. When the operator has switched Reader
sending off a new attempt is answered 403 `sending_disabled`, before
anything is recorded (the order of the checks is under "Order of the
checks" below).

**An attempt the caller already holds is answered first (draft 20).** The
core looks up `client_attempt_id` among the caller's own attempts right
after the session, before every other check on the send. Held with the same
request it answers 200 with that attempt; held with a different request 409
`conflict`; holding a local send report 409 `path_conflict`. So a repeat of
an accepted send is never refused because something changed since: sending
was switched off, the device was given to another user or is no longer
active, the identity became receive-only, the target or the scope went away
or the budget shrank. A client reads a 4xx as "not accepted" and lets the
user send again under a new id, so such a refusal after a lost 201 would
send the message twice. Nothing is sent again by the repeat. The lookup sees
only the caller's own attempts: another account's id is not held, and the
checks below answer it as any new one.
The facade checks `Idempotency-Key` against `client_attempt_id`
before it calls (the Reader API answers a mismatch 422 `invalid`; the core
never sees one).

**No existence oracle.** An identity that is not the caller's, an identity
that does not exist and a target the caller cannot address all answer the
identical 404 `{"code":"not_found","retryable":false}`. Content the core
refuses (empty, too long or not text, an unknown target kind) answers 422
`invalid`. The rule is unchanged for anything that is not the caller's own:
the answers below about an identity name only an identity that is the
caller's.

**Identities that cannot send.** A caller's own identity may be one the
core only stores for its Companion, a delegate that receives and never
sends, or one that no Companion carries. A send as the first is refused
**403 `identity_receive_only`**, a send as the second **403
`identity_device_absent`** (`retryable: false` on both), before anything
is recorded or sent. The core never sends as another identity in its
place. The body is a `Refusal` with `code` and `retryable` only. A repeat
of the same request gets the same refusal.

**Scope.** A `scope_id` that names a scope this send cannot use (one that
was never offered, or one not offered for the target) is refused **422
`scope_not_available`** (`retryable: false`), with no `budget` and no
`used_bytes`, before anything is recorded or sent. The core never sends in
a wider scope in its place. A repeat of the same request gets the same
refusal.

**Order of the checks.** After the session and the lookup of a held
attempt above, a send is checked in this order, and the first that applies
answers: (a) 404 `not_found` for an
identity that is not the caller's or does not exist and for a target the
caller cannot address; this comes before the switch, so with sending off an
identity that is not the caller's is still 404, never 403
`sending_disabled`; (b) 403 `sending_disabled`; (c) 403
`identity_receive_only` or `identity_device_absent`; (d) 422
`scope_not_available`; (e) 422 `over_budget`. A refused send leaves
nothing behind, and a repeat of the same request gets the same refusal.

**Budget.** A text that does not fit the budget the core measures it
against is refused **422 `over_budget`** (`retryable: false`), before
anything is recorded or sent. The body is a `Refusal` that also carries the
two members the Reader API's send refusal carries for this code: `budget`
(a `SendBudget`, the budget the text was measured against) and
`used_bytes` (the UTF-8 bytes of the text). The facade relays both
unchanged. The budget is the core's own number: the text counts in UTF-8
bytes, never characters, and is never split or cut short. A repeat of the
same request answers the same refusal; a shortened text under a new
`client_attempt_id` is a new attempt. The check is the last of the
checks above: it comes after the `not_found`, `sending_disabled`, identity
and `scope_not_available` answers and before the `client_attempt_id` is
recorded, so a refused attempt leaves nothing behind.

## Chat send extensions

`getSendOptions` and `reportLocalSend` carry the Reader API's chat send extensions (`GET /send-options` and
`POST /local-send-reports`). A core that serves them says so in the session lookup
(`capabilities.send_extensions`, session lookup draft 5); the facade serves the two routes only for a session
whose lookup says `available`, and a core that does not serve them need implement neither operation. The
optional members of `Identity` (`primary`, `send_authorization`, `paths`), `SendAttempt` (`scope_id`, the relay
members) and `Message` (`packet_hash`, `heard`, `relay_origin`) are the Reader API's own, copied below, and the
facade relays them unchanged. A core that does not serve the extensions sends none of them. The inbound `packet_hash` (Reader API draft 26) is not an extension: a core that
received the packet's bytes sends it on an inbound `Message`, and the facade relays it unchanged.

**Send options.** `getSendOptions` reads state and sends nothing. It takes the sending `identity_id`, the
`target` and optionally a `scope_id`, and answers the Reader API's `SendOptions` for them. An identity that is
not the caller's, an identity that does not exist and a target the caller cannot address are the same 404
`not_found`. An identity that is the caller's but is not `authorized` still answers 200: its `send_authorization`
says why, `budget` is null, `scopes` is empty and both paths are refused. For an authorized identity, a
`scope_id` that is not one of the scopes listed for this identity and target is refused **422
`scope_not_available`** (`retryable: false`), never answered with another scope's budget. Checks: the session,
then `not_found`, then `scope_not_available`.

**Local send reports.** `reportLocalSend` records a send the caller's own device made directly over Bluetooth or
USB. A report is a record, never a send: the core transmits nothing because of it
(`backend_transmissions` is 0). The key of a report is the caller and `client_attempt_id`, as for a send. One key is
one attempt on one path: a report for a key that already holds a Backend attempt, and a `createSendAttempt`
for a key that already holds a report, answer **409 `path_conflict`** (`retryable: false`) and change nothing.
The same key with the same report answers **200** with the existing record, the same key with another report is
**409 `conflict`**, and a new key answers **201** with the new record. The facade checks `Idempotency-Key`
against `client_attempt_id` before it calls, as for `createSendAttempt`. Checks, after the session: (a) 404
`not_found` for an identity that is not the caller's or does not exist and for a target the caller cannot
address; (b) the key already held: 200, or 409 `conflict` or `path_conflict`; (c) 403
`identity_receive_only` or `identity_device_absent` for the caller's own identity that cannot have sent (nothing
is recorded); then the record is made. Sending being switched off does not refuse a report, which transmits
nothing. A `report` that breaks `LocalSendReport` (a packet hash that is not 16 hex digits, a status or path
outside the enums, an empty text) answers 422 `invalid`, the code the Reader API answers for the same refusal;
a broken envelope is 422 `malformed_request`. A report is not refused for its length.
Only a send that went out (`transmitted` or `acked`) enters the history, as an outbound message with
`attempt_id` the record's `id` and `source_path` `ble` for a Bluetooth report and `unknown` for a USB one; a
report of `failed`, `timed_out` or `unknown` is recorded and adds no message (`message_id` is null). How a
report is linked to a transmission the core observed itself is the Reader API's rule and the core's.

**Conversations.** The core lists a channel or contact conversation once
it holds a message in it. A send attempt alone does not guarantee that:
the attempt is recorded at once, the message when the core holds it.

## Events

`readEvents` is a long poll, not a stream: it answers at once with the
events held after `cursor` that the caller may see, or waits up to
`wait_s` (at most **25** seconds, the Reader API's heartbeat interval) for
one, then answers with an empty list. A null `cursor` starts from now.
The answer's `cursor` is where the next read continues. Cursors are
global positions in the core's event log, not per caller: delivery is
filtered per caller, and a cursor reveals only a position, so any caller
may present any cursor. A cursor that is unknown or outside retention
answers **410 `cursor_expired`**. A caller with no device and no identity
is not refused: as on the Reader API's `GET /events`, it is served
batches holding only what it may see, usually none. Envelopes are the Reader API's `EventEnvelope`. The
core does not send `session_revoked` in a batch: a read for an ended
session is 403 `session_ended`, and the facade frames `session_revoked`
itself.

A batch is a state sync, not a log: an envelope says "this resource
changed, refetch it" and carries no payload, so a batch holds **at most
one envelope per (`kind`, `resource_id`)**, the newest. A core whose log
records several changes to one resource between two reads sends one
envelope for them; a client never counts envelopes. The kept envelope is
the newest change's own (its `event_id`, `version` and `occurred_at`),
and it sits at that change's place in the batch's oldest-first order.
The answer's `cursor` is past every change the batch covers, coalesced
ones included. Control events (null `resource_id`) coalesce per `kind`
the same way: one `authorization_changed` and one `resync_required` at
most, each at its newest place.

**Who an event reaches (draft 14).** Delivery is decided when a read is
answered, from the caller's scope at that moment. A `device_status`
envelope reaches only a user who held the device both when the status
was recorded and when the read is answered: not the device's Fleet
Owner, not another member of its fleet, not an Instance Admin, not a
former assignee, even one who presents a cursor from before the
reassignment, and not a new assignee for a status recorded before the
device was assigned to them, even from a cursor below it. When a device is reassigned (unassigned from one user,
then assigned to another), the former and the new assignee each get an
`authorization_changed`, and nobody else does. A Fleet Owner's
`listDevices` holds only the devices assigned to them; a fleet's
inventory is the device-management API's.

**Stream cap.** The facade holds the browser streams and enforces the
per-user cap on concurrent streams; the core sees only reads and keeps no
stream count. When a user opens one stream over the cap, the facade ends
that user's oldest stream and serves the new one: the newest wins and
nothing is refused. The ended stream closes cleanly with no frame (the
Reader API has no frame for it; `session_revoked` would sign the user
out), and a Reader reconnects it as after any close.

## Login rate limits

`startLogin` and `pollLogin` carry `client_address`, the browser's IP
address as the facade derives it from its own trusted-proxy
configuration. Every browser reaches the core through the facade's one
address, so the core keys its per-client login limits on
`client_address`, and trusts it because the call carries the service
token. Over a limit the core answers **429 `rate_limited`** with
`retry_after_s`. The facade never shows that to the browser: the Reader
API answers the same 202 on login start and `pending` on a poll, so a
limit reveals nothing about which addresses have accounts.

## Sign-in links and the confirmation code (draft 13)

`approveLogin` (draft 12) carries the Reader API's link confirmation
(`POST /login/link`): the step a mailed or handed-over link takes once
its recipient confirms it. The token travels from the link to the core
in the request body only. Opening the link is the facade's page, which
calls nothing here, so a mail scanner that fetches links approves
nothing.

The core stores each approve token only as a hash and accepts it once.
An unknown, used or expired token, and one whose account cannot use it,
all answer the same **404 `not_found`**. A token is one of three kinds:

- A **login link** (from `startLogin`): the answer is `approved` with a
  short **confirmation code** and the time the login was started, and
  no session. The page shows the code; its reader types it into the
  Reader that asked, which sends it with `confirmLogin`. The mail never
  carries the code, so whoever holds only a `request_id` (an attacker
  who started a login for someone else's address) cannot finish it,
  and the recipient's approval goes only to the client the code is
  typed into.
- A mailed **invitation**: the answer is `activated` and carries no
  session. The account can now sign in by a login link.
- A **bearer link**, printed by an operator for a first administrator,
  a recovery, or an invitation on an instance with no mail: the answer
  is `signed_in` with the new session's `credential` and `expires_at`,
  and the facade sets the cookie on the browser that confirmed. Whoever
  holds such a link holds the account until it is used or expires, so
  it is never mailed and lives 15 minutes.

Draft 13 changes the login flow this way: `pollLogin` answers
`approved` once the link is confirmed but **never carries a session**;
the session is released by `confirmLogin` on the correct code, once.
The code is 8 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (about
40 bits). Each request takes at most **5** codes; the fifth wrong one
ends the request (it then reads `expired`). A `request_id` holds 128 or
more random bits, independent of the approve token.

The core keys a limit on `client_address` (429 `rate_limited`), checked
first, then the Origin rule of `startLogin` (403 `origin_rejected`).

## Errors

Every refusal other than the 401 is a `Refusal`: `code`, `retryable` and,
on a 429, `retry_after_s`; a 422 `over_budget` also carries `budget` and
`used_bytes`, which the facade relays. The facade keeps the `code` and maps the
status to the Reader API's (`session_ended` to 401 `unauthenticated`,
`core_unavailable` to 503 `unavailable`, the others unchanged).

## Contact and channel writes

The eight operations below carry the Reader API's contact and channel writes (`POST /contacts`, `PATCH` and
`DELETE /contacts/{contact_id}`, `GET /channel-catalogue`, `POST /channels`, `DELETE /channels/{channel_id}`,
`POST /channels/{channel_id}/invites` and `GET /device-writes/{write_id}`). A core that serves them says so in the
session lookup (`capabilities.contact_channel_writes`, session lookup draft 6); the facade serves the eight routes
only for a session whose lookup says `available`, and a core that does not serve them need implement none of the
operations. The optional members `label` and `revision` of `Contact` and `can_share` of `Channel` are the Reader
API's own, copied below, and the facade relays them unchanged. The answers are the Reader API's schemas
(`ContactWrite`, `ChannelWrite`, `DeviceWrite`, `ChannelCatalogue`, `ChannelInvite`, and `Contact` for an update),
which this document copies and `validate.mjs` keeps identical.

**The facade adds nothing.** It validates the request against the Reader API's schema, checks the
`Idempotency-Key` header where the Reader API requires one, forwards the arguments with the caller, and maps the
status. Scope, authorization, the device rules (contact and slot capacity, the public channel in slot 0), the
queue for an offline Companion, invite limits and the invite throttle are the core's. The facade parses no link,
never reads a channel key and composes no answer that holds one.

**Per caller, no existence oracle.** An identity that is not the caller's or does not exist, a contact the caller
cannot see, a channel outside the caller's catalogue and carried by none of the caller's Companions, a device write
of another user and an id that never existed all answer the identical 404 `not_found`. An identity that is the
caller's but may not use its Companion answers 403 `identity_receive_only` or `identity_device_absent`, before
anything is recorded.

**Accepted, then maybe failed.** `addContact`, `removeContact`, `addChannel` and `leaveChannel` each create one
device write. Everything the core can judge before a write exists is a refusal with nothing recorded. Otherwise the
answer is 201 with a `DeviceWrite` that is `queued`, `applied` or `failed`, whatever happens on the Companion
afterwards; `getDeviceWrite` reads the outcome. A failed write leaves the contact or channel where it was. A core
never writes a Companion it has not read (draft 16): until it has read the Companion's contacts and channel slots,
every write to it stays `queued`, and it is applied or fails only once the inventory is read and the Companion is
reachable.

**Idempotency.** The four creating operations carry `idempotency_key`, the value of the Reader API's
`Idempotency-Key` header, scoped to the caller. The same key with the same request answers **200** with the
existing answer and changes nothing; the same key with another request is **409 `conflict`**; a new key answers
**201**. A refusal records nothing, so its key stays free.

**Checks of the writes.** After the session, in this order, and the first that applies answers: (a) the
idempotency key already held: 200, or 409 `conflict` (so a repeat answers 200 even when the identity has since
gone); (b) 404 `not_found` for an identity that is not the caller's or does not exist, and for a contact, channel or
invite source the caller cannot use; (c) 403 `identity_receive_only` or `identity_device_absent`; (d) 422
`invalid_link` for a link that is not exactly a contact link or channel invite link, and 422 `invalid` for content
the core refuses (a name or label over its byte limit, a label that is empty after trimming); (e) 409
`already_held`, `not_held`, `already_member` or `not_member` for what the Companion does or does not carry, and 403
`public_channel_fixed` for the public channel (slot 0). `updateContact` has no identity: 404 for a contact the
caller cannot see, 422 `invalid`, 409 `revision_conflict` when `expected_revision` is not the caller's current
`revision`.

**The key is write-only.** A channel `key` in `addChannel` is accepted once and never returned, logged or shown in
any answer, error or `DeviceWrite.detail` of this contract.

**Invites.** `createChannelInvite` answers 403 `channel_not_shareable` for a channel the caller can see but whom
the core does not grant sharing (`Channel.can_share` is false), 404 for a channel the caller cannot see, and may
answer 429 `throttled` with `retry_after_s` when a session mints too many invites; nothing is minted then. The
invite lives at most 7 days and its `max_uses` is the core's own limit; a request may ask for less and never gets
more, and the answer states what it got. Redeeming one is `addChannel` with an `invite` source: an unknown, expired
or used-up invite is 404, a malformed link is 422 `invalid_link`, and only a successful redemption uses one.

## Web Push

The seven operations below carry the Reader API's Web Push routes (`GET /push/key`, `GET` and `POST
/push/subscriptions`, `DELETE /push/subscriptions/{subscription_id}`, `POST /push/subscriptions/{subscription_id}/test`,
and `GET` and `PATCH /push/preferences`). A core that serves them says so in the session lookup
(`capabilities.web_push`, session lookup draft 7); the facade serves the seven routes only for a session whose
lookup says `available`, and a core that does not serve them need implement none of the operations. The answers
are the Reader API's schemas (`PushKey`, `PushSubscription`, `PushSubscriptionList`, `PushTestResult`,
`PushPreferences`), which this document copies and `validate.mjs` keeps identical. `PushPayload`, what a push
carries, is not an operation of this contract: the core encrypts and sends every push itself.

**The facade adds nothing and delivers nothing.** It validates the request against the Reader API's schema,
forwards the arguments with the caller, and maps the status. It never sends a push, never holds the VAPID key pair
and never calls a push service. The push service allowlist, the check of an endpoint, the binding of a
subscription to its session, the preferences, the test push and its throttle are the core's.

**Per caller, no existence oracle.** A subscription that is another user's and one that does not exist (or no
longer exists) answer the identical 404 `not_found`. A subscription lives with the session that registered it
(`caller.session_ref`): the core deletes it when that session ends by logout, revocation or expiry without renewal,
and keeps it when the session is renewed. `PushSubscription.current` is true on the one bound to `caller.session_ref`.

**The subscription is write-only.** The `endpoint` and `keys` of `createPushSubscription` travel to the core in the
request body and are never returned: an answer names the origin of the endpoint only, never its path, and never a
key. No refusal, `message` or log line of either side carries them; a 422 `push_endpoint_rejected` or
`invalid` names no part of the endpoint.

**Checks.** After the session, in this order, and the first that applies answers. `createPushSubscription`: (a) 422
`invalid` for a `keys.p256dh` that matches the schema's pattern and is not an uncompressed P-256 point (65 bytes,
the prefix 0x04, both coordinates below the field prime, on the curve; draft 16), a key no push service can encrypt
to, (b) 422 `invalid` for a `key_id` that is not the core's current VAPID key id (the browser subscribes again), (c) 422
`push_endpoint_rejected` for an endpoint that is not `https`, names a host outside the core's allowlist, carries user
information, a port other than 443 or a fragment; then 201 for a new subscription or 200 for the caller's existing
one for this endpoint (keys replaced, bound to `caller.session_ref`). An endpoint another user holds moves to the
caller and the other user's subscription is deleted. `updatePushPreferences`: (a) 422 `invalid` for a
`muted_conversation_ids` entry that is not a conversation the caller can read, (b) 409 `revision_conflict` when
`expected_revision` is not the current `revision`; a change raises `revision` by one and a request that changes
nothing leaves it.

**The test push.** `testPushSubscription` sends one push of kind `test` to one subscription of the caller, whatever
the preferences, and answers 202 once the core has handed it to the push service. 429 `throttled` carries
`retry_after_s`, and nothing is sent.

## Reports (draft 19)

`createReport` carries the Reader API's `POST /reports` (draft 27). A core that serves it says so in the session
lookup (`capabilities.reports`, session lookup draft 12); the facade serves the route only for a session whose
lookup says `available`, and a core that does not serve reports need implement nothing. The request and the answer
are the Reader API's `ReportRequest` and `Report`, copied below and kept identical.

**The facade adds nothing.** It validates the request against the Reader API's schema (a `reason` outside the
list, a `note` over 1000 characters, a member of the wrong target, an unknown member), forwards it with the
caller, and maps the status. Whether the caller can read the target, the idempotency and what is stored are the
core's.

**Checks.** After the session, in this order, and the first that applies answers: (a) 404 `not_found` when the
caller cannot read the conversation, when the message is not one of it, or when the contact is not one the caller
can list; one answer for a target that is another user's and one that does not exist, never 403; (b) 200 with the
caller's existing report of this target, as first made (`report_id`, `reason` and `created_at` unchanged; the
repeat's `reason` and `note` are ignored); (c) 201 with a new report. The target of a report is the message, or the
contact; the key is the caller and the target, so two users who report the same target have two reports. A refusal
records nothing. The answer never carries the `note`.

## Device assignment offers (draft 22)

`listAssignmentOffers`, `acceptAssignmentOffer` and `declineAssignmentOffer` carry the Reader API's `GET
/assignment-offers` and `POST /assignment-offers/{offer_id}/accept` and `/decline`. A core that serves them says so in
the session lookup (`capabilities.assignment_offers`, session lookup draft 14); the facade serves the routes only for a
session whose lookup says `available`, and a core that does not serve them need implement none of the three. The
answers are the Reader API's `AssignmentOfferList` and `AssignmentOffer`, copied below and kept identical.

**What is the facade's.** The session, the CSRF token and the Origin rule (the write lookup), the capability, and a
missing or malformed `Idempotency-Key`. It sends the key as `idempotency_key`. Everything about the offer is the
core's.

**The list** holds the `pending` offers made to the caller's own account, newest first, not paged (`next_cursor` is
null). An offer to another account is never listed, the offerer, a Fleet Owner and an Instance Admin included, and
neither is one whose `expires_at` the core's clock has reached (`now >= expires_at`), whether or not anything swept it.

**An answer.** After the session, in this order, and the first that applies answers:

1. 404 `not_found` when the core does not serve offers.
2. 404 `not_found` for an offer to another account and for one that does not exist, never 403.
3. The key, scoped to the caller: the same key with the same operation and offer answers 200 with the first answer,
   whatever the offer's state is now; with another operation or offer it is 409 `conflict`.
4. 409 `offer_expired`, then `offer_answered` (already accepted or declined), then `offer_withdrawn`.
5. An accept only: 409 `offer_authority_lost` when the offerer no longer holds `device.assign` on the device.
6. An accept only: 409 `device_assigned` when another account holds the device.
7. An accept only (draft 23): the rules of an assignment again, 409 `user_not_in_fleet` when the offer was made to an
   account of the device's fleet and the caller is no longer in it, then `assignment_limit` when the caller already
   holds five devices, then `device_busy` while an update is open on the device.
8. 200. An accept assigns the device to the caller, with the effect of the offerer's own assignment, and makes the
   offer `accepted`, in one step. A decline makes it `declined` and assigns nothing.

A refusal changes and records nothing, its key included: the offer stays as it was and the key may be used again. All
the 409s are `retryable: false`. An answer the core cannot audit is 503 `core_unavailable`, and the offer stays
`pending`.

<!-- EndpointCatalogueDocument -->
Same as contracts/endpoint-discovery/v1/schemas/catalogue.schema.json (draft 17); contracts/validate-reader-core.mjs fails if it drifts.

<!-- EndpointDiscoverySignature -->
Same as the $defs entry signature of the catalogue schema.

<!-- EndpointDiscoveryPin -->
Same as the $defs entry pin of the catalogue schema.

<!-- EndpointDiscoveryKey -->
Same as the $defs entry publicKey of the catalogue schema.

<!-- EndpointDiscoveryEndpoint -->
Same as the $defs entry endpoint of the catalogue schema.

<!-- EndpointIdentityDocument -->
Same as contracts/endpoint-discovery/v1/schemas/identity.schema.json (draft 17).

<!-- EndpointGrantDocument -->
Same as the $defs entry grant of contracts/endpoint-discovery/v1/schemas/grant.schema.json (draft 18); contracts/validate-reader-core.mjs fails if it drifts.

<!-- EndpointCatalogueDocument.genesis_key -->
The first root public key. deployment_id is the first 32 hex digits of the SHA-256 of its 32 raw bytes.

<!-- ServiceUnauthorized -->
The service token is missing or wrong

<!-- Malformed -->
The body breaks the request schema (code `malformed_request`; fixed, echoes nothing)

<!-- BadPage -->
`malformed_request` for a body outside the schema (a `limit` outside 1
to 200, a `cursor` over 512 characters), or `invalid` for a well-formed
cursor the core cannot decode for this list.

<!-- SessionEnded -->
The caller's session is not live or not the caller's (code `session_ended`)

<!-- NotFound -->
Missing or not the caller's to see; one answer for both (code `not_found`)

<!-- AgentRateLimited -->
An agent-token caller over its per-minute rate (code `rate_limited`,
`retryable: true`, with `retry_after_s`; draft 15). Nothing ran. A
session caller never gets it.

<!-- Throttled -->
Rate limited (code `throttled`, with `retry_after_s`). The facade passes
it on as 429 `throttled` with a `Retry-After` header of the same
seconds; it is a limit on reads in flight, never a verdict on the data.
For an agent-token caller over its rate it is `rate_limited` instead
(draft 15; see "Agent tokens").

<!-- CoreUnavailable -->
The core cannot answer now (code `core_unavailable`, `retryable` true)

<!-- getHealth -->
Liveness and deployed commit of the core

Takes no caller. `degraded` when the core answers but a part it needs
is impaired; 503 when it cannot answer at all.

<!-- getHealth 200 -->
The core is up

<!-- startLogin -->
Start a magic-link login

Pre-session, so no caller. The core checks the Origin rule itself
against its own allow-list: `origin` with one trailing `/` removed is
listed, **or** `sec_fetch_site` is `same-origin`; otherwise 403
`origin_rejected`. A facade pre-check is never the only check. The
answer is the same 202 whether or not the address has an account (no
account oracle). Over the limit for `client_address` it is 429
`rate_limited`, which the facade turns into the Reader API's
indistinguishable 202.

<!-- startLogin 202 -->
Accepted (sent or silently not sent)

<!-- startLogin 403 -->
The Origin rule refused the request (code `origin_rejected`)

<!-- startLogin 429 -->
Over the login limit for `client_address` (code `rate_limited`, with `retry_after_s`)

<!-- pollLogin -->
Poll a login request by its id

`approved` means the link was confirmed and the Reader should ask its
user for the confirmation code (draft 13); it carries no session.
After `confirmLogin` has released the session the request reads
`delivered`. An unknown id reads as the Reader API's `GET /login/{request_id}`
describes; an expired one reads `expired`. Over the limit for
`client_address` it is 429 `rate_limited`, which the facade answers as
`pending`. Pre-session, so no caller.

<!-- pollLogin 200 -->
The state of the request

<!-- pollLogin 429 -->
Over the login limit for `client_address` (code `rate_limited`, with `retry_after_s`)

<!-- approveLogin -->
Confirm a sign-in link (draft)

Draft 12. Pre-session, so no caller. Checks, after the transport
answers: 429 `rate_limited` over the limit for `client_address`, 403
`origin_rejected` by the Origin rule of `startLogin`, 404 `not_found`
for a token that approves nothing (unknown, used, expired, or its
account cannot use it; one answer for all). A login link answers
`approved` with the confirmation code and no session; a mailed
invitation answers `activated`; a printed bearer link answers
`signed_in` with the session for the confirming browser. Either way
the token is used.

<!-- approveLogin 200 -->
The link was confirmed

<!-- approveLogin 403 -->
The Origin rule refused the request (code `origin_rejected`)

<!-- approveLogin 429 -->
Over the link limit for `client_address` (code `rate_limited`, with `retry_after_s`)

<!-- confirmLogin -->
Release a login's session on its confirmation code (draft 13)

Draft 13. Pre-session, so no caller. Checks, after the transport
answers: 429 `rate_limited` over the limit for `client_address`; 404
`not_found` for a request that is unknown (below), expired, ended by
too many codes, or already delivered; 409 `not_approved` while its
link is not yet confirmed (the code is not checked and no attempt is
counted); 422 `code_rejected` for a wrong code, with `attempts_left`
(0 means the request has ended). On the correct code the answer
carries the new session, once; the request then reads `delivered`.

Deliberately, a well-formed request id the core never issued answers
409 `not_approved` for as long as a request started at its time
would live, exactly as a request for an address with no account
does: no answer tells whether an address has an account (no account
oracle). A malformed id, or a well-formed one past that lifetime, is
404 `not_found`.

<!-- confirmLogin 200 -->
The session, for the client that typed the code

<!-- confirmLogin 409 -->
The link is not confirmed yet (code `not_approved`)

<!-- confirmLogin 422 -->
A wrong code (`code_rejected`, with `attempts_left`), or a malformed body (`malformed_request`)

<!-- confirmLogin 429 -->
Over the confirmation limit for `client_address` (code `rate_limited`, with `retry_after_s`)

<!-- logout -->
End the caller's session

Ends the session `caller.session_ref` names when it is live and belongs
to `caller.user_id`, and announces it on the revocation feed. Answers
204 either way (never `session_ended`), so a repeated logout is not an
error and reveals nothing.

<!-- logout 204 -->
The session is ended

<!-- listDevices -->
Devices assigned to the caller (paged)

<!-- listDevices 200 -->
One page of devices

<!-- listIdentities -->
The caller's messaging identities (whole list)

<!-- listIdentities 200 -->
Every identity, `next_cursor` null

<!-- listConversations -->
The caller's conversations (paged, newest activity first)

<!-- listConversations 200 -->
One page of conversations

<!-- getConversation -->
One conversation the caller may see

<!-- getConversation 200 -->
The conversation

<!-- markConversationRead -->
Mark a conversation read up to a message

Idempotent; an `up_to` older than the read mark is a no-op. An `up_to`
that is not a message of this conversation is 422 `validation_failed`;
404 is only for a conversation the caller cannot see.

<!-- markConversationRead 204 -->
Marked read

<!-- markConversationRead 422 -->
Malformed (`malformed_request`) or `up_to` is not a message of this conversation (`validation_failed`)

<!-- listMessages -->
Messages of one conversation the caller may see (paged, newest first)

<!-- listMessages 200 -->
One page of messages

<!-- listContacts -->
Contacts the caller may see (paged)

<!-- listContacts 200 -->
One page of contacts

<!-- listChannels -->
Channels the caller may read (whole list)

<!-- listChannels 200 -->
Every channel, `next_cursor` null

<!-- createSendAttempt -->
Create a send attempt, idempotent by client_attempt_id

See "Sends" above. 403 is `session_ended`, `sending_disabled`,
`identity_receive_only` (the caller's own identity is a delegate that
only receives) or `identity_device_absent` (the caller's own identity
that no Companion carries), in the order given there. 404
`not_found` is one answer for an identity that is not the caller's or
does not exist and for a target the caller cannot address. 422 is
`malformed_request` for a broken envelope, or `invalid` for a
`request` that breaks `SendRequest`, or `scope_not_available` for a
`scope_id` this send cannot use, or `over_budget` for a text that
does not fit the budget, with that `budget` and the `used_bytes` of the
text, before anything is recorded. A 5xx is ambiguous: the facade
re-sends the same request, never a new one.

<!-- createSendAttempt 201 -->
A new attempt

<!-- createSendAttempt 200 -->
The existing attempt for this client_attempt_id and the same request

<!-- createSendAttempt 403 -->
`session_ended`, `sending_disabled`, `identity_receive_only` or `identity_device_absent`

<!-- createSendAttempt 409 -->
This client_attempt_id was used with a different request (code `conflict`), or the key already holds a local send report (code `path_conflict`, chat send extensions)

<!-- createSendAttempt 422 -->
`malformed_request` for a broken envelope; `invalid` for content or a target kind the core refuses; `scope_not_available` for a `scope_id` this send cannot use; `over_budget` for a text that does not fit the budget (with `budget` and `used_bytes`)

<!-- createSendAttempt 429 -->
Rate limited (code `throttled`, with `retry_after_s`), or `rate_limited` for an agent-token caller over its rate (draft 15)

<!-- getSendAttempt -->
One of the caller's send attempts

<!-- getSendAttempt 200 -->
The attempt

<!-- getSendOptions -->
What a send as one identity to one target can carry, before it is sent (chat send extensions)

See "Chat send extensions" above. Reads state and sends nothing. 403 is `session_ended`. 404 `not_found` is
one answer for an identity that is not the caller's or does not exist and for a target the caller cannot
address. 422 is `malformed_request` for a broken envelope, or `scope_not_available` for a `scope_id` that
is not listed for this identity and target.

<!-- getSendOptions 200 -->
The options for this identity and target

<!-- getSendOptions 422 -->
`malformed_request` for a broken envelope; `scope_not_available` for a `scope_id` this identity and target do not list

<!-- reportLocalSend -->
Record a send the caller's own device made directly over Bluetooth or USB, idempotent by client_attempt_id

See "Chat send extensions" above. A record, never a send. 403 is `session_ended`, `identity_receive_only` or
`identity_device_absent` (the caller's own identity cannot have sent). 404 `not_found` is one answer for an
identity that is not the caller's or does not exist and for a target the caller cannot address. 409 is
`conflict` (this key was reported with another report) or `path_conflict` (this key holds a Backend
attempt). 422 is `malformed_request` for a broken envelope, or `invalid` for a `report` that breaks
`LocalSendReport`.

<!-- reportLocalSend 201 -->
A new record

<!-- reportLocalSend 200 -->
The existing record for this key and the same report

<!-- reportLocalSend 403 -->
`session_ended`, `identity_receive_only` or `identity_device_absent`

<!-- reportLocalSend 409 -->
This key was reported with another report (`conflict`), or holds a Backend attempt (`path_conflict`)

<!-- reportLocalSend 422 -->
`malformed_request` for a broken envelope; `invalid` for a `report` that breaks `LocalSendReport`

<!-- reportLocalSend 429 -->
Rate limited (code `throttled`, with `retry_after_s`), or `rate_limited` for an agent-token caller over its rate (draft 15)

<!-- addContact -->
Add a contact to one identity's Companion, idempotent by key (contact and channel writes)

See "Contact and channel writes" above. Creates a `contact_add` device write. 403 is `session_ended`,
`identity_receive_only` or `identity_device_absent`. 404 `not_found` is one answer for an identity that is not
the caller's or does not exist and for a `contact` source the caller cannot see. 409 is `conflict` (this key
was used with another request) or `already_held` (the identity's Companion already holds the contact). 422
is `malformed_request` for a broken envelope, `invalid_link` for a link that is not exactly a contact link, or
`invalid` for a name over 32 UTF-8 bytes. A key or link of a contact the caller cannot see makes the caller's
own record under the name the caller gave, never that contact's advertised name.

<!-- AddContactRequest.idempotency_key -->
The Reader API's `Idempotency-Key`, scoped to the caller.

<!-- addContact 201 -->
Accepted; the device write says what happened on the Companion

<!-- addContact 200 -->
The existing answer for this key and the same request

<!-- addContact 403 -->
`session_ended`, `identity_receive_only` or `identity_device_absent`

<!-- addContact 409 -->
This key was used with another request (`conflict`), or the Companion already holds the contact (`already_held`)

<!-- addContact 422 -->
`malformed_request` for a broken envelope; `invalid_link` for a link that is not a contact link; `invalid` for content the core refuses

<!-- updateContact -->
The caller's own label and favourite of a contact (contact and channel writes)

See "Contact and channel writes" above. Per caller: nothing is sent to any Companion and no other user sees the
change. 403 is `session_ended`. 404 `not_found` is one answer for a contact the caller cannot see and one
that does not exist. 409 `revision_conflict` is a stale `expected_revision`, and changes nothing. 422 is
`malformed_request` for a broken envelope, or `invalid` for a label that is empty after trimming or over 64
UTF-8 bytes. A change raises the caller's `revision` of the contact by one; a request that changes nothing
leaves it.

<!-- updateContact 200 -->
The contact as the caller now sees it

<!-- updateContact 409 -->
`revision_conflict`: `expected_revision` is not the caller's current revision

<!-- removeContact -->
Remove a contact from one identity's Companion, idempotent by key (contact and channel writes)

See "Contact and channel writes" above. Creates a `contact_remove` device write. 403 is `session_ended`,
`identity_receive_only` or `identity_device_absent`. 404 `not_found` is one answer for an identity that is not
the caller's or does not exist and for a contact the caller cannot see. 409 is `conflict` (this key was used
with another request) or `not_held` (the identity's Companion does not hold the contact). The answer's
`contact` is `null` once no Companion of the caller's fleet holds it any longer.

<!-- removeContact 201 -->
Accepted; the device write says what happened on the Companion

<!-- removeContact 200 -->
The existing answer for this key and the same request

<!-- removeContact 403 -->
`session_ended`, `identity_receive_only` or `identity_device_absent`

<!-- removeContact 409 -->
This key was used with another request (`conflict`), or the Companion does not hold the contact (`not_held`)

<!-- listChannelCatalogue -->
The channels the caller may join (contact and channel writes)

See "Contact and channel writes" above. Not paged. A channel the caller is not authorised for is not listed.
Never carries a key. 403 is `session_ended`.

<!-- listChannelCatalogue 200 -->
The catalogue

<!-- addChannel -->
Put a channel on one identity's Companion, idempotent by key (contact and channel writes)

See "Contact and channel writes" above. Creates a `channel_add` device write: joins a channel of the caller's
catalogue, adds a private channel by name and key, or redeems an invite. 403 is `session_ended`,
`identity_receive_only` or `identity_device_absent`. 404 `not_found` is one answer for an identity that is not
the caller's or does not exist, a channel outside the caller's catalogue, and an invite that is unknown,
expired, used up or not the caller's to redeem. 409 is `conflict` (this key was used with another request) or
`already_member` (the identity's Companion already carries the channel, the public channel included). 422 is
`malformed_request` for a broken envelope, `invalid_link` for an invite link that is not one, or `invalid` for a
name over 32 UTF-8 bytes. A Companion with no free slot is not a refusal: the write is accepted and ends
`failed` with detail `no_free_slot: <channel name>`. The key is never returned, logged or echoed.

<!-- addChannel 201 -->
Accepted; the device write says what happened on the Companion

<!-- addChannel 200 -->
The existing answer for this key and the same request

<!-- addChannel 403 -->
`session_ended`, `identity_receive_only` or `identity_device_absent`

<!-- addChannel 409 -->
This key was used with another request (`conflict`), or the Companion already carries the channel (`already_member`)

<!-- addChannel 422 -->
`malformed_request` for a broken envelope; `invalid_link` for an invite link that is not one; `invalid` for content the core refuses

<!-- leaveChannel -->
Take a channel off one identity's Companion, idempotent by key (contact and channel writes)

See "Contact and channel writes" above. Creates a `channel_leave` device write. 403 is `session_ended`,
`identity_receive_only`, `identity_device_absent` or `public_channel_fixed` (the public channel, slot 0, is never
left). 404 `not_found` is one answer for an identity that is not the caller's or does not exist and for a channel
the caller cannot see. 409 is `conflict` (this key was used with another request) or `not_member` (the
identity's Companion does not carry the channel). Leaving does not revoke invites already given.

<!-- leaveChannel 201 -->
Accepted; the device write says what happened on the Companion

<!-- leaveChannel 200 -->
The existing answer for this key and the same request

<!-- leaveChannel 403 -->
`session_ended`, `identity_receive_only`, `identity_device_absent` or `public_channel_fixed`

<!-- leaveChannel 409 -->
This key was used with another request (`conflict`), or the Companion does not carry the channel (`not_member`)

<!-- createChannelInvite -->
Share a channel as a limited bearer invite (contact and channel writes)

See "Contact and channel writes" above. Not idempotent: each call mints a new invite that carries no key. 403
is `session_ended` or `channel_not_shareable` (the caller can see the channel and the core does not grant
sharing it). 404 `not_found` is one answer for a channel the caller cannot see and one that does not exist. 422
is `malformed_request` for a broken envelope. 429 `throttled` carries `retry_after_s`, and nothing is minted.

<!-- createChannelInvite 201 -->
The invite

<!-- createChannelInvite 403 -->
`session_ended` or `channel_not_shareable`

<!-- getDeviceWrite -->
What happened to a contact or channel write on its Companion (contact and channel writes)

See "Contact and channel writes" above. 403 is `session_ended`. 404 `not_found` is one answer for a write of
another user and an id that does not exist.

<!-- getDeviceWrite 200 -->
The device write as it stands

<!-- getPushKey -->
The core's VAPID public key (Web Push)

See "Web Push" above. The same for every caller; it changes only when the core rotates its key pair. 403 is
`session_ended`.

<!-- getPushKey 200 -->
The key

<!-- createReport -->
Record the caller's report of a message or a contact (draft 19)

See "Reports" above. 403 is `session_ended`. 404 `not_found` is one answer for a conversation, message or
contact the caller cannot read and one that does not exist. 422 is `malformed_request` for a body that breaks
`ReportRequest`; the facade has already refused such a body, so the core's own 422 is the same refusal for a
caller that reaches it another way. 201 is a new report, 200 the caller's existing report of the same target.

<!-- createReport 201 -->
Recorded

<!-- createReport 200 -->
The caller's existing report of this target, as first made

<!-- listAssignmentOffers -->
The device assignment offers made to the caller that are still open (draft 22)

See "Device assignment offers" above. 403 is `session_ended`. 404 `not_found` when the core does not serve offers.

<!-- listAssignmentOffers 200 -->
The caller's `pending` offers, newest first; empty when there are none

<!-- acceptAssignmentOffer -->
Accept an offer; the device is assigned to the caller, idempotent by key (draft 22)

See "Device assignment offers" above. 403 is `session_ended`. 404 `not_found` is one answer for an offer to another
account and one that does not exist. 422 is `malformed_request` for a body that breaks the schema.

<!-- acceptAssignmentOffer 200 -->
The offer, now `accepted`, or the first answer to the same request under this key

<!-- acceptAssignmentOffer 409 -->
The offer is not accepted and nothing changed: `conflict`, `offer_expired`, `offer_answered`, `offer_withdrawn`, `offer_authority_lost`, `device_assigned`, `user_not_in_fleet`, `assignment_limit` or `device_busy`

<!-- declineAssignmentOffer -->
Decline an offer; nothing is assigned, idempotent by key (draft 22)

See "Device assignment offers" above. The refusals are those of the accept up to `offer_withdrawn`: a decline needs no
authority of the offerer and does not look at who holds the device.

<!-- declineAssignmentOffer 200 -->
The offer, now `declined`, or the first answer to the same request under this key

<!-- declineAssignmentOffer 409 -->
The offer is not declined and nothing changed: `conflict`, `offer_expired`, `offer_answered` or `offer_withdrawn`

<!-- AnswerOfferRequest.idempotency_key -->
The Reader API's `Idempotency-Key`, one per answer to an offer, scoped to the caller

<!-- listPushSubscriptions -->
The caller's push subscriptions (Web Push)

See "Web Push" above. Not paged. Only the caller's own subscriptions whose session still lives, oldest first.
Never carries a key or a full endpoint. 403 is `session_ended`.

<!-- listPushSubscriptions 200 -->
The caller's subscriptions

<!-- createPushSubscription -->
Register a browser's push subscription for the caller's session (Web Push)

See "Web Push" above. Idempotent by endpoint, with no idempotency key: the caller's existing subscription for
the endpoint answers 200 with its keys replaced. 403 is `session_ended`. 422 is `malformed_request` for a broken
envelope (including keys that break the schema's patterns), `invalid` for a `keys.p256dh` that is not an
uncompressed P-256 point (draft 16) or a `key_id` that is not the current one, or `push_endpoint_rejected`. The endpoint and keys are never echoed.

<!-- createPushSubscription 201 -->
Registered

<!-- createPushSubscription 200 -->
The caller's existing subscription for this endpoint, now with these keys and this session

<!-- createPushSubscription 422 -->
`malformed_request` for a broken envelope; `invalid` for a `key_id` that is not the current one; `push_endpoint_rejected` for an endpoint the core does not allow

<!-- deletePushSubscription -->
Delete one of the caller's push subscriptions (Web Push)

See "Web Push" above. Nothing is pushed to it afterwards. 403 is `session_ended`. 404 `not_found` is one answer
for a subscription of another user and one that does not exist or no longer exists, so a repeat is 404.

<!-- deletePushSubscription 204 -->
Deleted

<!-- testPushSubscription -->
Send a test push to one of the caller's subscriptions (Web Push)

See "Web Push" above. Sends one push of kind `test`, whatever the preferences. 403 is `session_ended`. 404
`not_found` is one answer for a subscription of another user and one that does not exist. 429 `throttled`
carries `retry_after_s`, and nothing is sent.

<!-- testPushSubscription 202 -->
Handed to the push service

<!-- getPushPreferences -->
What the caller is pushed (Web Push)

See "Web Push" above. Per user. Before any change: direct messages on, channel messages off, nothing muted,
`revision` 0. 403 is `session_ended`.

<!-- getPushPreferences 200 -->
The preferences

<!-- updatePushPreferences -->
Change what the caller is pushed (Web Push)

See "Web Push" above. 403 is `session_ended`. 409 `revision_conflict` is a stale `expected_revision`, and
changes nothing. 422 is `malformed_request` for a broken envelope (no member to change, an unknown member, more
than 500 or repeated ids), or `invalid` for a muted id that is not a conversation the caller can read.

<!-- updatePushPreferences 200 -->
The preferences now

<!-- updatePushPreferences 409 -->
`revision_conflict`: `expected_revision` is not the current revision

<!-- updatePushPreferences 422 -->
`malformed_request` for a broken envelope; `invalid` for a muted id the caller cannot read

<!-- readEvents -->
Events after a cursor the caller may see (long poll, at most 25 s)

See "Events" above.

<!-- readEvents 200 -->
The events held after the cursor (possibly none) and where to continue

<!-- readEvents 410 -->
The cursor is unknown or outside retention (code `cursor_expired`)

<!-- createLease -->
Issue or renew the caller's offline lease

As the Reader API's `POST /leases`: the core decides every field. 404
`not_found` when this core does not issue leases; 503
`lease_signing_unavailable` with `retryable: false` when it issues
them but cannot sign now. With sending switched off a lease is still
issued, without send operations.

<!-- createLease 200 -->
A signed lease

<!-- createLease 429 -->
Rate limited (code `throttled`, with `retry_after_s`), or `rate_limited` for an agent-token caller over its rate (draft 15)

<!-- createLease 503 -->
`core_unavailable` (retryable), or `lease_signing_unavailable` (not retryable)

<!-- listLeaseKeys -->
The public keys that verify leases

As the Reader API's `GET /leases/keys`; 404 when this core does not issue leases.

<!-- listLeaseKeys 200 -->
Verification keys

<!-- endpointCatalogue -->
The signed endpoint catalogue of the Deployment, in the form asked (draft 17)

Serves `GET /.well-known/mecon/endpoints/v1/catalogue` of `contracts/endpoint-discovery/v1`. The body is
`{"form": "public" | "full"}`; the answer is `{"catalogue": <the signed catalogue document>}` in that form
(`EndpointCatalogueDocument`, a copy of that contract's `schemas/catalogue.schema.json`). The core signs it
with the Deployment's root key, so the facade never holds a key. **The core decides nothing about who may
have the full form: the facade asks for it only for a request that carries a valid session cookie of this
instance** (the contract's rule `cat-forms`); a core answers whatever form it is asked. The `form` member of
the answer is the form asked, and a public form lists no endpoint with a pinned key or an address literal;
the facade refuses (503 to the caller) an answer of the wrong form. Pre-session, so no caller reference.
A core with no endpoint discovery configured answers **404 `not_found`** (the contract's `not_configured`:
nothing is signed, nothing is guessed). The request carries nothing about the caller, so nothing here is
scoped to a user.

<!-- endpointCatalogue 200 -->
The signed catalogue

<!-- endpointIdentity -->
One fresh signed identity answer to a challenge (draft 17)

Serves `GET /.well-known/mecon/endpoints/v1/identity?nonce=<nonce>` of `contracts/endpoint-discovery/v1`.
The body is `{"nonce", "host"}`: the client's challenge and the host name the request arrived for (lower case,
no port; the facade takes it from the request's `Host` header). The answer is `{"identity": <the signed
identity document>}` (`EndpointIdentityDocument`, a copy of that contract's `schemas/identity.schema.json`),
signed with the instance key the catalogue lists for the endpoint, naming exactly the `nonce` and `host` of
the request. One fresh signature per call: a core never caches or replays an answer. The per-source limit of
600 a minute is the facade's. Pre-session, so no caller reference. A core with no endpoint discovery
configured answers **404 `not_found`**.

<!-- endpointIdentity 200 -->
The signed identity answer

<!-- issueEndpointGrant -->
Issue a one-use grant for another instance or another origin of this one (draft 18)

Serves `POST /api/endpoints/v1/grants` of `contracts/endpoint-discovery/v1`. Caller-scoped like the other
session operations; the caller must be a session, never an agent token (a token never makes a browser or
native session: the core answers a token's caller reference 404 `not_found`, and the facade refuses a
bearer itself, 403 `forbidden`, before it calls). The body is `{caller, audience_instance_id}`; the answer
is `{"grant": <the signed grant>}` (`EndpointGrantDocument`, a copy of that contract's grant schema).

The core signs the grant with this instance's key (`iss` is this instance's id), names the audience, the
caller's user, a unique `jti` (at least 128 random bits), an `exp` at most 60 seconds after the issue and
the `session_exp` of the session it came from: the end of the caller's session, or, when that session
itself came from an exchange, the end it inherited, so a chain of exchanges never outlives the sign-in it
started from. The audience must be an instance of this core's catalogue that is not revoked, either another
instance or this one (for another origin of it); any other `audience_instance_id` is 422 `invalid`. A core
that is stale (it has peers and has not converged with any of them for more than 3600 seconds) refuses to
issue: 403 `authorization_stale`. A core with no endpoint discovery configured answers 404 `not_found`.
Nothing is stored for a grant: the audience's own replay record makes it single use.

<!-- issueEndpointGrant 200 -->
The signed grant

<!-- issueEndpointGrant 403 -->
The caller's session is not live (`session_ended`), or the core is stale (`authorization_stale`)

<!-- issueEndpointGrant 422 -->
A malformed body (`malformed_request`), or an audience that is not an instance of this Deployment's catalogue or is revoked (`invalid`)

<!-- acceptEndpointGrant -->
Accept a grant and create a session (draft 18)

Serves `POST /api/endpoints/v1/exchange` of `contracts/endpoint-discovery/v1`. Pre-session, so no caller
reference: the grant is the credential. The body is `{grant, origin}`; `origin` is the browser request's
Origin header, or null when it had none. The answer is `{"session": {credential, expires_at}, "expires"}`:
the new session exactly as `confirmLogin` releases one (the facade sets it as the cookie and never stores or
logs it) and `expires`, the same end as Unix seconds. An exchanged session ends at the earlier of the grant's
`session_exp` and twelve hours after the exchange, is marked exchanged in the session lookup and is an
ordinary session otherwise.

**Order of checks**, after the transport answers (401, 422, 503): the core's Origin rule (`origin` with one
trailing `/` removed is on its allow-list; unlike a login, `Sec-Fetch-Site` is not an alternative: 403
`origin_rejected`), then the grant: its `deployment_id` is this Deployment's (403 `foreign_deployment`);
`iss` is an instance of this core's catalogue that is not revoked (403 `unknown_issuer`); the signature
verifies under that instance's catalogue key over the RFC 8785 form of the grant without `signature`
(403 `bad_signature`); `aud` is this instance (403 `wrong_audience`); `exp` is not past, allowing a clock
skew of at most 5 seconds (403 `grant_expired`); the `jti` of that issuer has not been accepted before
(409 `grant_replayed`); the user exists and is enabled here (403 `user_not_authorized`); the core is not
stale (403 `authorization_stale`). The replay record is persistent, kept in the same transaction that
creates the session and kept until the grant's `exp` plus the skew has passed, so one grant makes at most
one session, across restarts, and a refused grant leaves nothing behind. Nothing here is logged: not the
grant, not its `jti`, not the session. A core with no endpoint discovery configured answers 404 `not_found`.

<!-- acceptEndpointGrant 200 -->
The new session, released once

<!-- acceptEndpointGrant 403 -->
Refused, whichever applies first in the order above: `origin_rejected`, `foreign_deployment`,
`unknown_issuer`, `bad_signature`, `wrong_audience`, `grant_expired`, `user_not_authorized` or
`authorization_stale`. None sets a session.

<!-- acceptEndpointGrant 409 -->
The grant was accepted before (code `grant_replayed`)

<!-- CallerRef -->
The `user_id` and `session_ref` of the session lookup's `Caller`, unchanged.

<!-- PageCursor -->
Opaque; absent for the first page. Only a `next_cursor` this list issued.

<!-- SendOptionsRequest.scope_id -->
The scope to state the budget of. Absent: the default scope.

<!-- CreateChannelInviteRequest.request -->
What the caller asked of the invite; absent when the browser sent no body.

<!-- EventsRequest.cursor -->
Null to start from now; else a `cursor` or `event_id` this core issued to this caller.

<!-- EventsRequest.wait_s -->
How long the core may hold the call when nothing is held. 0 answers at once.

<!-- EventBatch.events -->
Oldest first. Never a `session_revoked` envelope (the facade frames that itself).

<!-- EventBatch.cursor -->
Where the next read continues.

<!-- LoginStartRequest.origin -->
The browser request's Origin header, or null when it had none.

<!-- LoginStartRequest.sec_fetch_site -->
The browser request's Sec-Fetch-Site header, or null when it had none.

<!-- LoginStartRequest.client_address -->
The browser's IP address, an IP literal, as the facade derives it behind its trusted proxies. The core keys its login limits on it.

<!-- LoginPollRequest.client_address -->
The browser's IP address, an IP literal, as the facade derives it behind its trusted proxies. The core keys its login limits on it.

<!-- LoginApproveRequest -->
Draft 12.

<!-- LoginApproveRequest.token -->
The approve token from the link. Secret; the facade never logs, echoes or stores it.

<!-- LoginApproveRequest.origin -->
The confirming request's Origin header, or null when it had none.

<!-- LoginApproveRequest.sec_fetch_site -->
The confirming request's Sec-Fetch-Site header, or null when it had none.

<!-- LoginApproveRequest.client_address -->
The browser's IP address, an IP literal, as the facade derives it behind its trusted proxies.

<!-- LoginApproval -->
Draft 13. `code` and `requested_at` come with `approved` only; `credential` and `expires_at` with `signed_in` only.

<!-- LoginApproval.outcome -->
`approved`: a login link; the page shows `code`, which the user types into the Reader that asked. `activated`: a mailed invitation; no session. `signed_in`: a printed bearer link; the session is for the confirming browser.

<!-- LoginApproval.requested_at -->
When the login was started.

<!-- LoginApproval.credential -->
The new session's cookie value. The facade sets it as the cookie and never stores or logs it.

<!-- LoginCode -->
Draft 13. A confirmation code: 8 characters from 23456789ABCDEFGHJKMNPQRSTUVWXYZ. Secret until typed; never logged.

<!-- LoginConfirmRequest -->
Draft 13.

<!-- LoginConfirmRequest.code -->
As the user typed it; the core compares it, after upper-casing, in constant time.

<!-- LoginConfirmRequest.client_address -->
The browser's IP address, an IP literal, as the facade derives it behind its trusted proxies.

<!-- LoginConfirmed -->
Draft 13. The new session, released once.

<!-- LoginConfirmed.credential -->
The new session's cookie value. The facade sets it as the cookie and never stores or logs it.

<!-- LoginPoll -->
Draft 13: no state carries a session; `confirmLogin` releases it.

<!-- LoginPoll.state -->
`approved`: the link is confirmed; ask the user for the code.

<!-- Refusal -->
Every refusal but the 401. Carries nothing from the request.

<!-- Refusal.retry_after_s -->
Only on a 429.

<!-- Refusal.budget -->
Only on a 422 over_budget.

<!-- Refusal.used_bytes -->
Only on a 422 over_budget: the UTF-8 bytes of the text.

<!-- Refusal.attempts_left -->
Only on a 422 code_rejected.

<!-- ThrottledRefusal -->
A `Refusal` that always carries `retry_after_s` (a list read's 429).

<!-- SendInvalid -->
createSendAttempt's 422. `invalid` is the Reader API's code for the same refusal. `over_budget` always
carries `budget` and `used_bytes`, and `retryable: false`; no other code carries them.

<!-- OptionsInvalid -->
getSendOptions' 422. `scope_not_available` is the Reader API's code for the same refusal; it carries no `budget`.

<!-- ReportInvalid -->
reportLocalSend's 422. `invalid` is the Reader API's code for a report that breaks `LocalSendReport`.

<!-- MarkReadInvalid -->
markConversationRead's 422. `validation_failed` is for `up_to` only.

<!-- OfferAcceptRefused -->
What a 409 on `acceptAssignmentOffer` carries

<!-- OfferDeclineRefused -->
What a 409 on `declineAssignmentOffer` carries

<!-- RateLimited -->
Over the login limit for `client_address`, or (draft 15) an agent-token caller over its per-minute rate.

<!-- ServiceError -->
As session lookup's.

<!-- EndpointIdentityRequest.host -->
Lower case, no port, no brackets.

<!-- EndpointExchangeRequest.origin -->
The browser request's Origin header, or null when it had none (which is never on the allow-list).

<!-- EndpointExchangeAnswer.expires -->
Unix seconds: `session.expires_at`, the end of the exchanged session.
