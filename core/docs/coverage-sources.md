# Coverage sources

The `coverage_sources` module serves the Reader API's native coverage credentials (draft 22, "Native coverage
credentials"): a signed-in person's own coverage sources, the `native` credential each uploads with, and the consent
records that let the Deployment keep what a source uploads. A source is always the person's own (`scope: user`); the
module holds no fleet or global source.

- **Switch.** `[coverage_sources] enabled = true` serves the operations and reports `coverage_sources: available` in
  the session lookup; `false` reports `unavailable` and every operation answers 404 `not_found`, as a core with no
  such table does not report the capability at all. The lookup of an agent token reports it `forbidden` unless the
  token's areas include `observations`.
- **Operations.** Seven core operations, each `POST`ed by the facade with the caller's reference, behind the service
  token, never on the Proxy allowlist: `/coverage-sources/list`, `/create`, `/get`, `/consent`, `/withdraw`, `/rotate`
  and `/revoke`, for `listCoverageSources`, `createCoverageSource`, `getCoverageSource`, `recordCoverageConsent`,
  `withdrawCoverageConsent`, `rotateCoverageCredential` and `revokeCoverageCredential`. The request is `{caller, ...}`
  with the `Idempotency-Key` as `key`, the JSON body as `body` and the path members as sent; the answer is the Reader
  API's body with its status (200, or 201 where something is issued), or `{code, retryable}`. The routes are not part
  of any published contract: the facade (`reader-backend/`, `HttpCoverageCore`) is their one caller.
- **Order of checks** (the contract's `native-order`): the capability (404), the session (403 `session_ended`), the
  caller's kind (an agent token on a write is 403 `forbidden`: the two capability rows, `coverage_sources.read` with
  the `observations` area and `coverage_sources.write` with none, say so), the `Idempotency-Key` where required
  (422), the source (404 for a source that is not the caller's, whoever the caller is, an Instance Admin included),
  the body (422), the key's replay (200 without the value) or conflict (409), then the state (409 `source_retired`,
  `consent_not_recorded`). Every operation, its checks included, runs in one write transaction, so a refusal records
  nothing.
- **Credentials.** The value (`mcv_` and 43 URL-safe characters) is made once, from `secrets`; only its SHA-256 is
  stored, and it is in no answer but the 201 that issues it. A replay of an issuing request answers the credential
  as it now stands, with no value. A source has at most one credential that is not revoked (a unique index); a
  rotation revokes the previous one in the transaction that issues the next. A revocation is final (a trigger refuses to
  change it) and effective at once; revoking again is 200. Signing out or losing a session revokes nothing.
- **Consent.** The newest consent record of a source is its consent. Recording consent while it is granted is 200 and
  the first notice stands; withdrawing without deletion stops uploads and keeps the source, and consent may then be
  recorded again; withdrawing with deletion retires the source for good and revokes its credentials.
- **Disable and deletion.** Disabling an account is not deleting it: it records `delete_after` 30 days on, and the core
  deletes nothing yet. The module's trigger on the identity audit log (`action = 'disable'`) therefore only revokes
  every live credential of the account's sources (reason `account_disabled`), in the transaction of the disable, so an
  upload is refused 401 `credential_revoked` at once. Consent is untouched, the sources stay `active` and no record is
  deleted (the coverage service's maintenance finds no retired source). `coverage_sources.api.retire_account` is the
  deletion: it withdraws consent with deletion, revokes the credentials and retires the sources, and answers how many it
  retired. No trigger calls it; the code that deletes an account at `delete_after`, which is not built, is to call it.
- **The coverage service's authority.** `coverage_sources_v_authority` is the module's public SQL: one row per
  credential with its hash, kind, revocation, expiry, its source's state and its source's newest consent. The coverage
  service (`coverage/`, `CoreAuthority`) opens the core's database file read only and reads that view on every upload,
  so a revocation, a rotation, a withdrawal or a retirement the core has committed is refused on the very next upload,
  with no copy to go stale. The view holds no value. It needs the coverage service to read the core's data volume
  (a read-only mount of the same file); if the two run on different hosts, an internal route would take its place.

Decisions the contract does not state: a rotation of a retired source is 409 `source_retired` (as is recording consent
for one); the `Idempotency-Key` of a rotation is scoped to the caller and names the source, so the same key for another
source is 409 `conflict`; a creation's body accepts only `label` (1 to 64 characters); a credential never expires
(`expires_at: null`) though the schema and the authority honour an expiry; a source retired by a withdrawal keeps its
records for the account's own list (the coverage service deletes the uploaded observations, not the core).
