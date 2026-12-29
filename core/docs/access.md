# Capabilities and isolation

## The capability resolver

`mecon_core.access` is the one place the core decides what a caller may do. It is framework code: of the modules it
imports only `identity.api` and `tokens.api`, and it reads the devices module only through its two views.

- **The table.** `CAPABILITIES` gives each capability its resource kind (device, fleet, account, enrolment), the
  principals allowed to use it, whether it can return content (message text, keys or another person's private data)
  and whether the core serves it. The reader rows are `devices.list` and `events.device_status` (the device's
  `assigned_user` only) and `events.read` (the caller's own account). The device-management rows are its profile's
  allowlist, principal for principal; a test compares them. No row allows `fleet_member`, which is a relation and
  never a permission, and no content row allows a Fleet Owner, a member or an Instance Admin. Each row also names
  the session-lookup area an agent token must hold to use it (none for `tokens.manage`: no token reaches it) and
  whether it writes. The three reader rows, `tokens.manage` (the caller's own account) and the three enrolment rows
  (`enrolment.create`, `enrolment.complete`, `enrolment.read`) and the two device-read rows (`device.read`,
  `fleet.inventory`) are served; no other device-management row is.
- **`authorize(conn, caller, capability, resource_id)`**, on every call, in this order:
  1. the session: it must exist, belong to `user_id`, be neither ended nor expired, and its account must be
     `active`. Read from the tables each time, so a session that ended after the facade's lookup is refused
     (`session_ended`). A `session_ref` that is a token id (`tok-<n>`) names an agent token instead: it must be live
     now and minted by `user_id` (see [Access tokens](tokens.md#access-tokens)); the caller is then its minter, narrowed to
     the token's areas (`forbidden` outside them), to writes only with `write` access, and to its fleet when it names
     one (`not_found` outside it, and every list scope bound to that fleet);
  2. the capability: an unknown name, or one the core does not serve, is `unavailable`;
  3. the caller's principals toward the resource, read from the views: the assignee (a live assignment of an active
     account), a fleet's owners and members, and `instance_admin` from the account's flag, read now. A principal the
     row allows: allowed. A relation without permission: `forbidden`. No relation, or no such resource: `not_found`.

  A row that allows no one refuses everyone, and a read error is 503 `core_unavailable`, never an allow. Nothing is
  cached: a reassignment, a demotion or a removed role applies from the next call. A change of the admin flag or the
  account's state ends the session (see [Identity](identity.md#identity)).
- **Lists** are scoped in SQL: `scope()` gives the subquery of ids the caller reaches through the allowed
  principals, which a list joins in its own query. A Fleet Owner's device list holds only the devices assigned to
  them; an Instance Admin's holds none they are not assigned.
- **Cursors** are opaque: base64url of the list name and the last key the caller was shown, and an HMAC-SHA256 over
  the list name, the caller's account id and that payload, under a third key derived from `identity.hmac_key_file`.
  Another list's cursor, another account's cursor, a changed one or one over 512 characters is 422 `invalid`, never
  the first page. A cursor works across the account's sessions.
- **`/lookup`'s `capabilities`** come from `areas()`. A capability area is `available` only when the core serves
  its capability and the resolver allows it for the account: `devices` and `events` are `available` for every live
  caller (one with no device gets an empty list); `messaging`, `send` and `observations` have none yet. `fleet` and
  `admin` are role facts of the account, not served capabilities, read on each call with no cache: `fleet` is
  `available` when the account holds the owner role on at least one fleet (an empty fleet counts, since the role
  lives in the fleet-role table, not in a device), `admin` when the account is an Instance Admin now. They are
  independent of each other, advisory only and grant nothing; every operation is authorized on its own. An account
  that is not active gets every area `unavailable`. The lookup of an agent token reports `fleet` and `admin` only when
  the token holds that area (as its minter's role, read now), `forbidden` otherwise, so a token never reports an
  area it was not minted with.
- **Routes.** A caller-scoped route is declared with `core_operation`, which checks, in order, the service token
  (401), the body and its `caller` (422), the operation's own first check if it has one (the tokens routes' refusal
  of a bearer), whether the core can answer (503), then calls `authorize`; for an agent token it then counts the
  token's per-minute limit (429 `rate_limited` with `Retry-After`) and records the use (`last_used_at`, and for a
  write capability the audit entry, before the operation runs), and passes the decision to the operation. reader-core's answers: `session_ended` is 403; `not_found`, `forbidden` and
  `unavailable` are the same 404 `{"code":"not_found","retryable":false}`, so no call is an existence oracle. A test
  walks the app's routes: each is a `core_operation` or on the fixed list of routes that are not caller-scoped
  (health, `/lookup`, `/revocations`, sign-in and sign-out). Another test checks that only `access.py` makes an
  allow decision.

## Isolation and the route walker

The tests hold the access rules in a world of two fleets: north (an owner who holds no device; members alice, who
holds devices, and dora and bram, who hold none) and south (an owner who holds no device; carol, who holds one), an
Instance Admin in no fleet and a stranger in no fleet. Every account's address, display name and id, and every
device's id and label, is a planted private value (a canary) that belongs to that account, to the device's assignee,
or to no one for a device no one holds.

- **Isolation** (`tests/test_isolation.py`): each caller lists only the devices assigned to them and receives only
  their own devices' `device_status`; a missing device and a device the caller has a relation to but no permission on
  (an owner or member of its fleet, the Instance Admin) get the same 404, byte for byte; a reassignment moves the
  list on the next call, an older list cursor and an older event cursor give the former holder nothing of the device,
  the new holder reading from a cursor of before the move gets no status of the former holder's period, a status of
  a device no one held reaches no one, and only the two assignees get `authorization_changed`; disabling an account ends its sessions at once, its devices
  are unassigned with the actor `system`, and no one else gains them. The same is run through the facade over HTTP and
  server-sent events (`reader-backend/tests/test_core_isolation.py`): `GET /devices`, `GET /events` with both
  assignees' streams open during a reassignment, a reconnect with an older `Last-Event-ID`, and a disable that ends
  an open stream with `session_revoked`.
- **The route walker** (`tests/walker.py`, `tests/test_walker.py`) reads the app's route table and classifies each
  route: a `core_operation` by its operation name, any other route by its path. It calls every route as each caller
  (the Instance Admin, both owners, the members, the device users and the stranger): health and the revocation feed
  once, `/lookup` with the caller's own credential, the sign-in routes through a whole sign-in, `listDevices` with
  every page followed, `readEvents` from now and from the start of the log, and sign-out last. It fails when an
  answer or an event holds a canary that is not the caller's (in clear or inside a base64url value such as a cursor),
  when a route was never called, when a `core_operation` answered no caller 200, and when a route exists that it
  cannot classify. A new operation is therefore walked from its first commit, and its author adds its class and its
  requests to the walker before it can pass. Today's routes and their classes: `/healthz` and `/readyz` (health),
  `/revocations` (the service feed), `/lookup` (session lookup), the four sign-in routes, `listDevices` (a list),
  `readEvents` (events), `/reader/logout` (sign-out), and `mintToken`, `listTokens` and `revokeToken` (tokens: each
  device holder has minted a bridge token for each device it holds before the walk; the walker mints an agent token
  and a bridge token for each device the caller holds, lists, revokes its last mint and tries every other person's
  token id; for mint and revoke, a success answered to any caller meets the rule that some caller is answered 200).
- **No export route exists.** A future export is a `core_operation` like any other list, and the walker covers it.
- No Admin API exists yet; when it comes its routes are `core_operation`s, walked the same way. The capability table
  test (no content row allows a Fleet Owner, a member or an Instance Admin) is also checked for every capability a
  walked route uses.
