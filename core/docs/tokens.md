# Access tokens

The `tokens` module implements the access-tokens contract (`contracts/access-tokens/v1`) in the core: three classes
of token, each minted by a person at a browser session, never by a token.

| Class | Bound to | Who mints it | Default lifetime | Cap |
|---|---|---|---|---|
| `agent` | areas and an access (`read` or `write`), optionally a fleet | an Instance Admin | 30 days | 365 days |
| `bridge` | one device | its assigned user, an owner of its fleet, an Instance Admin | 24 hours | 7 days |
| `connector` | one device | an owner of its fleet, an Instance Admin | 90 days | 365 days |

- **Mint, list, revoke** are core operations (`POST /tokens/mint`, `/tokens/list`, `/tokens/revoke`, capability
  `tokens.manage`) the facade calls for a browser session. Checks come in the contract's order: a presented bearer
  (`bearer_presented`) or a caller that is itself a token is 403 `token_cannot_mint` before anything else; then the
  session (401 `unauthenticated` when it ended or its account is not enabled); then the class, who may mint it, the
  binding and label (422 `invalid_value`; a device the caller may not know is 404 `not_found`, one it knows but may
  not hold as the class needs is 403 `forbidden`), the fleet (404 `not_found`, or 422 `fleet_mismatch` when the
  device is not in it), the rate limit, and the expiry. A lifetime under 60 seconds or over the class's cap is 422
  `invalid_expiry`, and a rate limit outside 1 to 600 a minute is 422 `invalid_value`: refused, never clamped.
- **The secret** is `mtk_` and 256 random bits in hex, returned once by the mint. Only its sha256 is stored; the
  database refuses any other value in that column. A list shows the token's record, never its secret or hash.
- **The list and the revoke by id are the minter's only**, whoever the caller is, an Instance Admin and a fleet owner
  included. Anyone else's token id is 404 `not_found`, like one that does not exist, and the token is untouched. An
  owner or an Instance Admin cuts off another person's device token through the device or the person (the
  revocations below), never by its id. A revocation is final: the database refuses to change it. A revoked token
  stays in its minter's list. A bridge or connector token revoked because its minter lost access
  (`minter_lost_role`, `fleet_transferred`) shows `binding` `{"device_id": null}` in a list or revoke answer, so a
  former holder or owner no longer sees a device id that now answers to someone else; its class, label, fleet,
  reason and times are kept, and the stored row and the audit keep the id. Any other reason keeps the device id.
- **Every use is checked live**, against the tables on that call, with no cache: not revoked, before `expires_at`
  (not at it), and its binding holds now. An agent token's minter must be enabled and an Instance Admin. A device
  token's device must exist, be `active` (the core's stand-in for enrolled and not retired) and be in the token's
  fleet when it names one, and its minter must still hold it as the class needs.
- **Session lookup** with `credential_kind: agent_token` (draft 9): a token that is not a live agent token (unknown,
  expired, revoked, unbound, or a bridge or connector secret) is 403 `unknown`; a `write` lookup with a `read` token
  is 403 `out_of_scope`. There is no Origin or CSRF check, and no CSRF token is answered. The Caller is the minting
  account with `credential: agent_token`, the token id as its `session_ref` and every area outside the token
  `forbidden`. Each later core operation carrying that `session_ref` re-checks the token (see
  [The capability resolver](access.md#the-capability-resolver)).
- **Bridge and connector tokens** are verified by `tokens.api.verify_device_token(secret, purpose, device_id)`:
  `hold` takes a bridge or connector token of that device, `dfu` a connector token of the job's device. The hold
  socket (`/gateway/ws`, served with `[broker]`; see [Jobs](jobs.md#jobs)) calls it; the DFU package fetch is not built yet.
- **Rate and last use.** An agent token has a limit of 120 calls a minute unless its mint names one (at most 600),
  counted by clock minute on each core operation it calls; over it is 429 `rate_limited` with the seconds to the next
  minute. `last_used_at` moves at most once a minute.
- **Audit.** Every mint and revoke writes a `tokens_audit` entry in the same transaction: the actor, the token id,
  class, binding, fleet, expiry, and for a revoke the reason; never the secret or its hash. A write made with an agent
  token records the token id beside its account, and the area, before the write runs.
- **Revocations that follow a change**, each in the transaction of the change, one audit entry per token:
  - an account disabled (its `identity_audit` entry): every token it minted, `account_disabled`, with the disabler as
    the actor;
  - a fleet role removed, or an owner demoted (its `devices_audit` entry): the bridge and connector tokens the
    person minted for that fleet's devices, `minter_lost_role`, whoever the minter is;
  - an assignment ended, a reassignment's end included (its `devices_audit` entry): the bridge and connector tokens
    the former assignee minted for that device only, `minter_lost_role` (an assignment ended by a disable is left to
    the disable's own revocation, `account_disabled`);
  - an enrolment revoked or a device retired: every token of the device, `enrolment_revoked` or `device_retired`;
  - a fleet transferred: every bridge and connector token of the fleet's devices, whoever minted it,
    `fleet_transferred`.

  The first three are triggers on the audit logs. Agent tokens are touched only by the disable. The core has no enrolment, retirement or transfer yet, so the last
  two are `tokens.api.end_for_device` and `tokens.api.end_for_fleet_transfer`, for the code that will make those
  changes to call in its own transaction.
- **The revocation feed.** A revoked agent token's id goes on the identity revocation feed as `revoked`; an expired
  one goes on it once as `expired`, put there by the minute's sweep.
