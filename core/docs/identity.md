# The identity module

## Identity

Accounts exist only by invitation. A person signs in with a single-use link mailed to the account's address and a
code the link's page shows, typed into the Reader that asked; the Reader then holds a session cookie whose value the
core keeps only as a hash. The facade in `reader-backend/` reaches the core over two internal contracts, both behind
the service token:

- [`session-lookup/v1`](../../contracts/session-lookup/v1/openapi.yaml): `POST /lookup` resolves a session credential to
  its caller, and `GET /revocations` is the server-sent event feed of ended sessions.
- [`reader-core/v1`](../../contracts/reader-core/v1/openapi.yaml): `POST /reader/login/start`, `/reader/login/poll`,
  `/reader/login/approve` (draft), `/reader/login/confirm` (draft) and `/reader/logout`.

Like the health routes, these are internal: publish them on the private network only, never through the Proxy.

### Config

```toml
[identity]
origins = ["https://reader.example.org"]          # the Reader origins allowed to start, confirm and write
public_base_url = "https://reader.example.org/api/reader/v1"   # links are <this>/login/link#token=...
token_file = "/run/secrets/core-service-token"   # the service token the facade sends; 32 bytes or more
hmac_key_file = "/run/secrets/core-identity-key" # the key of the CSRF tokens and the codes; 32 bytes or more

[identity.smtp]                                   # optional: without it no mail is sent
host = "smtp.example.org"
port = 587
sender = "MECON <signin@example.org>"
username = "signin"                               # optional
password_file = "/run/secrets/smtp-password"     # optional; read at each send
tls = "starttls"                                  # starttls (default), implicit, or none (loopback relay only)
```

- An origin and the base URL must be `https`; plain `http` is allowed only on a loopback host, for local tests.
- Every `*_file` is read the same way: it must be a regular file with no group or other permission (mode 600 or 400),
  and one trailing newline is stripped. A refusal names the config key, never the path or the value. The service
  token and the HMAC key are read once at start, and the start is refused when either is missing, too open or
  shorter than 32 bytes; the SMTP password is read at each send. A secret docker or orchestrator mounts must be given
  mode 0400 or 0600 for the core's user.

### Sign-in

- **Start.** `startLogin` records a request for every well-formed address and answers the same 202 whether or not an
  account exists, so the answer says nothing about which addresses have accounts. Only an active account's request
  gets a link, mailed when SMTP is configured. The request id holds 128 random bits, apart from the link's token, and
  carries its start time, so an unknown id reads `pending` until it would have expired, like a real one.
- **Link.** A link holds a 256-bit approve token, in the URL fragment (no server or access log sees it); the core
  stores only its sha256. Opening the link shows a page that approves nothing; the page's form posts the token, and
  the facade sends it to `approveLogin`, with the Origin rule below. An unknown, used or expired token, or one whose
  account cannot use it, gets one answer: 404 `not_found`. What a confirmed link does depends on its kind:
  - a mailed **sign-in link** (15 minutes) approves the waiting request and answers its **confirmation code** (8
    characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, made at that moment) and the request's start time, which the
    page shows. Nobody is signed in. The mail never carries the code.
  - a mailed **invitation** (7 days) makes the invited account active. Nobody is signed in: the person then signs in
    by the normal flow.
  - a printed **bearer link** (15 minutes: the first admin, a recovery, an invitation without mail) signs the
    confirming browser in (activating an invited account first). Whoever confirms it first is that account, which is
    why the commands only print it to a terminal or a new mode-600 file and never mail it.
- **Code.** `confirmLogin` takes the request id and the code as typed (trimmed and upper-cased, compared in constant
  time against its HMAC, which is bound to the request id). The right code answers the session, once; the request
  then reads `delivered`. A wrong code answers 422 `code_rejected` with `attempts_left`; the fifth wrong code ends the
  request (its polls read `expired`, and even the right code is then 404). Before the link is confirmed the answer is
  409 `not_approved` and no attempt is counted.
- **Poll.** `pollLogin` answers `pending`, `approved`, `delivered` or `expired`. No poll carries a session.
- **Origin rule.** Start, link confirmation and every write lookup need the request's `Origin` (one trailing `/`
  ignored) on `origins`, or `Sec-Fetch-Site: same-origin`.
- Without SMTP, sign-in is mediated by the operator: there are no mailed links, so `invite` and `recover` print
  bearer links.

### Sessions and revocation

- A session credential is 256 random bits, stored as its sha256. It lives 30 days from sign-in; there is no renewal
  and no idle expiry, so a Reader signs in again after 30 days.
- A session's `session_ref`, which the caller and the revocation feed carry, is 128 random bits of its own, not the
  stored hash.
- The CSRF token of a session is an HMAC-SHA256 of the session id under a key derived from `hmac_key_file`. It is
  derived on each lookup and never stored. A write lookup needs it, compared in constant time. The code HMAC uses a
  second key derived from the same file; neither key is in the database.
- The lookup judges the session first (unknown, ended, account not active (an invited or disabled account reads
  `revoked`), expired), then a write's Origin, then its CSRF token, and answers the caller's fields. Its
  `capabilities` come from the capability resolver (see [Devices and access](devices.md#devices-and-access)); today `devices` and
  `events` read `available` for every live caller, `fleet` reads `available` for an account that owns a fleet (an
  empty one included), `admin` for an Instance Admin, and every other area `unavailable`.
  `break_glass` is always `false`: nothing sets it.
- A lookup with `credential_kind: agent_token` (session lookup draft 9) judges an agent token instead of a session:
  see [Access tokens](tokens.md#access-tokens). Without `credential_kind`, or with `cookie`, the lookup is the session's.
- Logout, recovery and every change of an account's Instance Admin flag or state end sessions: a trigger on the
  accounts table ends every live session of an account whose flag or state changes, whatever made the change. The
  sweep (every 60 s) ends expired ones. Each ended session, expired ones included, becomes a row on the revocation
  feed. The feed starts with `subscribed`, sends each later row, and a heartbeat every 15 s. Feed rows are pruned
  after 7 days (the newest is always kept, so the feed's sequence never goes back), ended sessions after 30 days and
  login requests a day after they expired.
- The service token is compared in constant time; a missing or wrong one is 401 on every identity route.

### Accounts

- An account is `invited`, `active` or `disabled`. Disabling records `disabled_at` and `delete_after` (30 days on),
  and ends every device assignment the account holds, by the system (see [Devices and access](devices.md#devices-and-access)).
  Deleting the account's data on that date is not built yet: nothing is deleted today.
- The last active Instance Admin cannot be disabled.

### Limits

In-memory, fixed-window, at most 10,000 keys each. When a new key finds a table full, keys whose window has passed go
first; if it is still full, the new key is refused (fail closed), so a flood of new keys cannot reset anyone's count.
A client address is counted as itself for IPv4 and by its /64 for IPv6. Over a limit the answer is 429
`rate_limited` with `retry_after_s`; a mail cap only holds the mail back, and the start still answers 202.

| What | Key | Limit |
|---|---|---|
| Login starts | client address | 10 per 10 minutes |
| Login polls | client address | 120 per minute |
| Login polls | request id | 600 per 15 minutes |
| Link confirmations | client address | 30 per 10 minutes |
| Code confirmations | client address | 30 per 10 minutes (and 5 codes per request) |
| Login mails | account | 3 per 15 minutes |
| Login mails | client address | 10 per hour |
| Login mails | the instance | 200 per hour, persisted across restarts; logged at warning when it trips |

The client address is the facade's: behind the Proxy the facade must list it in its trusted proxies, or every browser
shares the Proxy's address and one limit. Mails go through a bounded queue on their own thread; a full queue drops
the mail and counts it. A mail never holds up an answer.

### Operator commands

```sh
mecon-core [--config PATH] bootstrap-admin ADDRESS [--name NAME] [--print-link-to-file PATH]
mecon-core [--config PATH] invite ADDRESS [--admin] [--name NAME] [--print-link-to-file PATH]
mecon-core [--config PATH] recover ACCOUNT --address ADDRESS [--confirm CURRENT] [--print-link-to-file PATH]
mecon-core [--config PATH] disable ACCOUNT
```

- `bootstrap-admin` makes the first Instance Admin of an instance with no account and prints its bearer link with its
  expiry. The "no account yet" check and the insert are one `BEGIN IMMEDIATE` transaction, so two runs (or one beside
  a serving process) cannot both pass. A lost bootstrap link is replaced with `recover ACCOUNT --address ADDRESS
  --confirm ADDRESS` on that account.
- `invite` mails an invitation when SMTP is configured; without SMTP, or when the mail fails, it prints a bearer link
  instead. An address whose account is still `invited` (an invitation that expired or was lost) may be invited
  again; the earlier link stops working.
- `recover` ends every session of the account, voids its links and moves its sign-in to the new address. Without SMTP
  it prints a bearer link. With SMTP it tells the old address of the change, and mails the new one a new invitation
  (an invited account) or a notice to sign in by the normal flow (an active one). An Instance Admin's recovery needs
  `--confirm` with its current address.
- `disable` ends every session and voids every link of the account at once, and ends its device assignments.
- `ACCOUNT` is an account id or its current address.
- Every change writes an audit entry (actor `local operator`, the account id, masked addresses such as
  `a***@example.org`, the time) in the same transaction, so a change whose entry cannot be written does not happen.
- A printed link goes to stdout only when stdout is a terminal, and only after the transaction that made it has
  committed. With stdout not a terminal (a pipe, a CI log, a service journal) the command is refused before it changes
  anything, unless `--print-link-to-file` names a new file: it is created mode 600 (an existing file is refused) and
  receives the link. Messages go to stderr. These are the only places a link token is ever printed: no log line,
  answer or error carries a credential, a CSRF token, a code or a link token.
- A command runs on its own connection beside a serving process. When the database is behind the code's head it
  migrates first if no process holds the data directory, else it is refused.

## Native push tokens

The core stores the platform push token a signed-in app registers (Reader API draft 28, `PUT` and `DELETE
/push/native`), so a later sender can push to it. This is storage only: nothing is sent, and no message, sender or
conversation is stored beside the token. They live in the identity module (`identity_native_push`, step 3), because a
registration is bound to a session. Two operations of the facade's calls for a signed-in caller, behind the service
token and declared through `access.core_operation` with the capability `push_native.manage` (an account's own, no
area: an agent token has no session and is refused 404):

    POST /push-native/put      registerNativePush    {caller, body}
    POST /push-native/delete   deregisterNativePush  {caller, body}

`body` is the request's JSON as it arrived. The order of checks: the service token (401), the envelope (422
`malformed_request`), the capability (404 `not_found` while `identity.push_native` is off), the session (403
`session_ended`), then the body (422 `invalid`, then `unsupported_platform`, then `invalid_token_shape`), then the rules.
The capability is on whenever `[identity]` is configured; there is no configuration for it, and the session lookup
reports it `available` (`forbidden` to an agent token).

- **Installation.** The contract's body has no installation id, so an installation is the `platform`, `app_id` and
  `environment`: a session holds one token per installation. A different token for the same installation replaces the
  earlier one (200); the same token again changes nothing (200); a first one is 201.
- **One holder.** A token another account holds is 409 `conflict` and nothing moves. The same account's token held by
  its other session moves to the asking session. A deregistration removes the caller's own registration of the token;
  an unknown token and another account's token are the same answer (200 `{}`, which the facade turns into 204), so
  neither is an oracle.
- **Removal.** A trigger on `identity_sessions.ended_at` deletes the session's tokens, so logout, revocation, expiry
  and an account's disabling all remove them whatever code path ended the session; the account's row cascades. Nothing
  keeps a token for a session that has ended.
- **The token is never shown.** It is stored in clear (the sender reads it back) and is in no answer, no log line (the
  two log lines name the platform, `app_id` and `environment` only) and no audit entry.
