# The federation module

## The Deployment authority

A single core peer can be its Deployment's authority, as the [join-recovery contract](../../contracts/join-recovery/v1/README.md) has it: its root key is
the firmware's Deployment authority key (DAK), and it signs the authority set the devices follow. The multi-peer
parts (a join, retiring a peer, a cold recovery, and the import of a sealed root on a new peer, which hands the root
over) are not built here.

```toml
[deployment]                  # optional; needs [signer]
root_key_file = "/run/secrets/root_key"   # the root's Ed25519 seed; mode 600, owned by the core's user, not a link
deployment_id = "dep_<32 lowercase hex>"  # as deployment create printed it
```

- **Creating a Deployment.** `mecon-core deployment create ROOT_KEY_FILE RECOVERY_FILE` draws a genesis key and a
  root key. The Deployment id is `dep_` and the first 16 bytes of the SHA-256 of the genesis public key, in hex; the
  firmware's `deployment_id` is the same 32 digits without `dep_`. It asks twice, at the terminal, for a passphrase
  of at least 12 characters, never from an argument or the environment. It then writes two new files, neither
  replacing anything:
  - the recovery file: the genesis seed (the recovery key) wrapped by the passphrase. The key is Argon2id of the
    passphrase (64 MiB, 3 passes, 4 lanes, a random salt, all in the file), and the seal ChaCha20-Poly1305 with the
    Deployment id and genesis public key as associated data. Nothing keeps the passphrase or a check value: a wrong
    one is found only by the seal not opening;
  - the root key file, mode 600, like the manager key's.

  It records the Deployment and its first root (public keys only) in the data directory, and prints the Deployment
  id, the genesis and root public keys and the recovery file's path. The core never keeps the genesis key: move the
  recovery file off the host and keep the passphrase apart from it. Losing either loses any recovery. A data directory
  holds one Deployment; a second `create` is refused.
- **The start.** The root key file has the manager key's custody checks, naming `deployment.root_key_file`. The data
  directory's Deployment and current root must be the configured ones. The first start signs the first authority set
  and stores it. Every later start checks the held set: it verifies against its root, lists the manager key of
  `[signer]`, and has the revision `[signer]` signs under. Any mismatch refuses the start and says which.
- **The authority set** is the firmware's set text (its `AUTHORITY.md`, section 3.1), compact JSON in its field
  order, signed with the root over `MECON-AUTHSET-v1`, 0x00 and the text. The first set has epoch 1 and revision 1,
  and lists this peer's manager key under the instance id the signer derives, admitted at revision 1. The firmware's
  public vectors `authority_set_rev1` and `authority_set_rev2` are reproduced byte for byte in the tests. A signed set
  is stored once, as the exact bytes signed, and never changes: a device refuses a different text at a revision it
  holds. A new revision is signed by `deployment revoke-manager` and `deployment rotate-root` (see the next point).
- **Revocation and rotation** (`federation/rotation.py`). `mecon-core deployment revoke-manager MANAGER_ID` puts a
  manager in the revocation register and signs the next set (revision + 1) without it; a revoked key is never admitted
  again, and the set carries the newest 16 revoked. `mecon-core deployment rotate-root` draws a new root key: the OLD
  root signs a rotation statement (`MECON-DAKROT-v1`, 0x00, then the compact JSON of the firmware's section 3.2), the
  new root is stored at the next epoch (a chain holds at most 16 links) and signs the next set, all in one transaction.
  The new seed is written beside the root key file first and replaces it only after the commit; a stop in between
  makes the start refuse with `root_not_held`, and `deployment finish-rotation` moves the waiting file into place.
  `statements_from` gives the statements a device at an epoch needs, at most 8; a device further behind needs the cable.
  Tested in `tests/test_federation_rotation.py`; not run against a real device or in any deployment. What is not merged
  is the other half of a root handover: importing the sealed root from a backup into a new peer and signing the devices
  over to it (`deployment open-sealed-root` only checks that a seal opens).
- **Devices.** `federation.api.provisioning_record` builds the Deployment record of `devices.api.Enrolments` (the
  firmware id, `dak`, `authority_epoch`, `authority_set`, `authority_set_sig` as held, and the broker part) for a
  first provisioning by cable. `federation.api.authority_update_request` builds the plain
  `deployment.authority_update` request that brings an enrolled device to the held set: no wrapper, no manager
  signature, no job id. Nothing in the core composes `Enrolments` from its config yet, and the job store cannot
  deliver this request yet: the dispatch catalogue has no such operation, and every job gets a job number that the
  device's answer to an unsigned request does not carry.
- **The sealed root.** `mecon-core backup` adds the root sealed to the recovery key (`mecon-jr-root-seal-v1`). The
  recipient is the X25519 form of the genesis key: the Montgomery u of its Ed25519 public key by the birational map
  of RFC 7748, computed with integers (a key that is not a curve point is refused). Its private side is the clamped
  SHA-512 scalar of the genesis seed. Each seal draws a fresh X25519 key, and an all-zero shared secret is refused.
  The key is HKDF-SHA256 with salt = the ephemeral then the recipient public key, and info = `MECON-JR-ROOTSEAL-v1`,
  0x00, the 16-byte Deployment id and the 4-byte big-endian epoch. The root's 32-byte seed is sealed with
  ChaCha20-Poly1305 under a zero nonce, with the info and the root public key as associated data.
- **Taking over a running Deployment** (a Backend that already runs one, the old peer, hands its root to this core by
  rotation; no private key moves). Two steps:
  1. `mecon-core deployment new-root ROOT_KEY_FILE` draws a new root seed into the new file (mode 600, exclusive
     create, no link followed, synced; an existing file is refused) and prints only its public key, 64 lowercase hex
     digits. It reads no config and touches no database. The old peer signs a rotation of its newest root to that
     key.
  2. `mecon-core deployment import-handover BUNDLE --expect-sha256 HEX [--member KEY ...]` takes the bundle, with `[deployment]` naming
     the new root key file and the old peer's Deployment id. `--expect-sha256` is the bundle's SHA-256 (64 lowercase hex digits) as the old peer gives it over a
     channel of its own: the revoked-keys register is not signed, so the digest is what binds it. The command prints
     the SHA-256 of the file it read (and nothing else of its contents), and the import compares it with the given one
     before it parses the bundle. It verifies everything first and then stores in one
     transaction; it prints the Deployment id, the root and the held set (public values only). Set `[signer]
     authority_revision` to the printed revision, make sure the held set lists this peer's manager (`--member` gives
     the next set's members; without it the old set's are kept) and restart the serving process.

  The bundle is one JSON object of at most 256 KiB, all public:

  ```json
  {"deployment_id": "<32 lowercase hex>",
   "genesis_public_key": "<64 lowercase hex>",
   "chain": [{"epoch": 1, "public_key_hex": "<64 hex>", "rotation_text": null, "rotation_sig": null},
             {"epoch": 2, "public_key_hex": "<64 hex>", "rotation_text": "<text>", "rotation_sig": "<base64>"}],
   "authority_set": "<the old peer's current set text>", "authority_set_sig": "<base64>",
   "revoked": [{"manager_id": "<32 hex>", "public_key": "<64 hex>", "revoked_at": 1790000000}],
   "handover": {"rotation_text": "<text>", "rotation_sig": "<base64>"}}
  ```

  `genesis_public_key` is the Deployment's genesis key, which for a running Deployment is its epoch 1 root (the first
  chain row's key); it is refused (`broken_chain`) when it is not. The Deployment id is **given**, not derived: the old
  peer's is random, every device pinned it at its first provisioning and it never changes, so the import never
  requires it to be the genesis key's hash. The store marks the Deployment as imported (`deployment show` prints
  `"id_given": true`); every check that holds a Deployment made here to the hash rule uses the stored id and genesis key
  for an imported one instead (the start, the endpoint catalogue, the backup's root seal), and what needs a genesis
  seed or a recovery file is refused by name: an imported Deployment's backup carries no `root-seal.json`, and sealing
  its root is refused `genesis_not_held`. `revoked` is the old peer's revocation register as the set carries it: exactly
  the set's `revoked` ids, in the same order (`revoked_at` in seconds). The set text has only the ids, so each
  id and key pair is taken from the bundle, as the genesis key is; keys are unique and none is also a member's. It is
  stored whole in the order given, at the old set's revision, and the next set carries the same ids (a later
  revocation here keeps the newest 16). **Instance ids are given, not derived**: the old peer's manager ids are random,
  the devices accept them as they are, and each member's `(instance_id, public_key)` pair is as the set's signature
  binds it. The import never derives an id from a key for them, and every set this core issues afterwards keeps a
  member's listed id (the collision and revocation checks use these ids); only a key new to the set, such as this
  core's own manager, gets the id derived from its key. `deployment revoke-manager` takes the id the held set lists
  and refuses this core's own manager by the id the set lists for its key (the derived id when the key is not listed).
  For a Deployment made here the two ids are the same, so nothing changes there. The chain's epochs are 1, 2, 3 and so on without a gap; each later row holds the
  statement its previous row's key signed to rotate to this row's key, and epoch 1 has none. `handover` rotates the
  newest chain key to the key `new-root` printed. The import refuses, storing nothing, with a named reason:
  `digest_required` (no `--expect-sha256`), `bad_digest` (not 64 lowercase hex digits), `digest_mismatch` (not the
  SHA-256 of the bytes read; checked before the bundle is parsed),
  `bad_bundle` (not this shape), `deployment_mismatch` (the configured Deployment is another one, or this data
  directory holds another), `chain_full` (more than 16 epochs with the
  handover), `broken_chain` (a genesis key that is not the epoch 1 root, a skipped epoch, a statement on epoch 1 or missing later, a repeated key, a statement that
  does not step from the previous epoch or rotates to another key than its row's), `bad_statement` (a signature that
  does not verify under the previous key over `MECON-DAKROT-v1`, 0x00 and the text, or a text that is not the six
  fields with `v` 1, an integer `issued_at` and at most 1,024 bytes), `foreign_deployment` (a statement of another
  Deployment), `not_our_root` (the handover is to a key the root key file does not hold), `bad_authority_set` (the
  set does not verify under the newest chain key, is of another Deployment or epoch, breaks the firmware's limits, or
  its `revoked` ids are not the bundle's register one to one, a revoked key is listed twice or is a member's) and
  `already_imported`.
  **A statement is verified and stored as the bytes received, never re-serialised**: peers write the same fields in
  different key orders (one signs compact JSON with sorted keys, this core puts `v` first), a signature holds only
  for the bytes it was made over, and the same JSON in the other order is refused. `statements_from` then returns the
  imported statements exactly as received, so a device up to 8 epochs behind gets them. The old peer's set is held at
  its epoch and the next set (revision one higher) is signed by the new root at the new epoch.
- **Commands.** `deployment show` prints the Deployment and the held set (public values only).
  `deployment open-sealed-root BACKUP RECOVERY_FILE` asks for the passphrase at the terminal and opens the seal. It
  checks that the seed is the root the seal names, and prints the Deployment id, the epoch and the root public key.
  A wrong backup, recovery file or passphrase is refused as `sealed_root_invalid`.

## Endpoint discovery

With `[endpoints]` the core serves the two reader-core operations of
[`endpoint-discovery/v1`](../../contracts/endpoint-discovery/v1/README.md) (draft), which the Reader API facade calls
for `GET /.well-known/mecon/endpoints/v1/catalogue` and `.../identity`. Without the table (and with `[identity]`) the two paths are still routes:
each answers 401 `service_unauthorized` without the service token, then 404 `{"code":"not_found","retryable":false}`,
which the facade's adapter reads as "not configured".

```toml
[endpoints]                   # optional; needs [deployment] and [identity]
catalogue_file = "/etc/mecon-core/endpoints.json"   # the operator's catalogue spec (JSON; not a secret)
instance_key_file = "/run/secrets/instance_key"     # this instance's Ed25519 seed; mode 600, the core's user, not a link
instance_id = "instance-a"                          # this instance's id in the catalogue (1 to 64 of A-Za-z0-9_-)
```

The Deployment's root key is `[deployment] root_key_file`. The catalogue spec is the contract's catalogue document
without `contract`, `form` and `signature` (any of the three, or an unknown member, a repeated JSON member or a
non-integer number, is refused): `deployment_id`, `genesis_key`, `root_key`, `root_chain` (links `{from, to,
signature}`, signed beforehand by the key each leaves: the core never holds the genesis key), `version`, `issued_at`,
`expires_at`, `endpoints` (each `id`, `kind`, `instance_id`, `instance_key`, `origin`, `tls`, optional `rtt_hint_ms`)
and `revoked_instances`. A spec is at most 64 KiB. Raising `version` and re-issuing is the operator's: change the
file, then restart the core.

- **The start refuses** (`StartRefused`, naming the setting or member, never a key or a path) unless:
  `deployment_id` is `[deployment].deployment_id` and is `dep_` and the first 32 hex digits of the SHA-256 of the 32 raw
  genesis key bytes; the chain leads link by link from `genesis_key` to `root_key`, each link's signature by its `from`
  over the RFC 8785 text of `{"from","to"}` (at most 16 links; none when the genesis key is the root); the loaded root
  key is `root_key`; the limits hold (1 to 8 endpoints, ids once, the three kinds, `https` origins of a host and an
  optional port and nothing else, at most 4 pins, `version` of at least 1, `expires_at` after `issued_at` and within 30
  days of it); no endpoint is of a revoked instance and one `instance_id` has one key; at least one endpoint lists
  `instance_id`, and the public key of `instance_key_file` is the `instance_key` every endpoint of it lists (and is not
  the root key); and the public form lists at least one endpoint.
- **What is signed.** At start, once, two documents with the contract's field set, each over the RFC 8785 canonical text
  of the document without `signature`, with the root key (`RootKey.sign_catalogue`, which signs only the text of a JSON
  object, never an authority set), the signature as base64url without padding (86 characters): the **full** form
  (every endpoint) and the **public** form, which drops every endpoint with `pinned_spki` or whose host is an address
  literal (an IP address, or a name whose last label is all digits). Both are served as signed; `form` is the form
  asked, and the core decides nothing about who may have the full form (the facade asks for it only with a session of
  this instance). The RFC 8785 function is a port of the coverage package's (`federation/discovery.py`), with its own
  tests against the contract's `wire.json` vectors; the tests also rebuild the contract's full and public catalogues from
  the same seeds byte for byte.
- **Past `expires_at`** the catalogue is still served as signed: the contract has a client treat a stale catalogue as
  stale and keep using its endpoints, and a core that stopped answering would lock out clients that cannot tell why.
- **The identity answer** is signed afresh on every call (never cached) with the instance key over `contract`,
  `deployment_id`, `instance_id`, `host`, `nonce`, `authz_age_s`, `id_scope` and `catalogue_version`. `authz_age_s` is
  0 and `id_scope` is `instance`: this core has one peer, no convergence time to report and no promise that ids are
  stable across peers.
- **The host allowlist.** The core signs only for a host it serves: the lower-case host, without port, of the origin of
  each endpoint whose `instance_id` is this instance's (the full form's, address literals included). Any other `host` is
  refused with **404 `not_found`**, nothing signed, the same answer as a core with no discovery and reader-core's
  answer for something the caller may not have, so it names no host. Without the list a relay that forwards a client's
  challenge to this instance (`host_mismatch` in the contract) could have the genuine answer signed for the relay's own
  name. A `host` outside the request schema (a port, an upper-case letter) and a nonce outside it are 422
  `malformed_request`; a missing or wrong service token is 401 `service_unauthorized`, checked first.
- **Not built:** the `Mecon-Invite` header's full form for a bootstrap fetch, any other instance's `authz_age_s`, and
  the facade's public `GET` routes in front of these (the facade's). The reader-core cases for discovery
  (`contracts/reader-core/v1/cases/discovery.json`, all 13) are replayed against this core by
  `reader-backend/tests/test_core_interop.py`, through the case driver (`tests/interop_driver.py`): its
  `endpoint_discovery` switch picks, per request, an app of the same core with or without the discovery service, and
  its catalogue lists this instance's two hosts the cases probe (`reader.example.test` and `other.example.test`), as a
  real core refuses a host its catalogue does not list for this instance.

### The session exchange

With `[endpoints]` the core also serves reader-core `issueEndpointGrant` and `acceptEndpointGrant`
(`endpoint_exchange.py`; the facade's `POST /api/endpoints/v1/grants` and `/exchange`). A grant is a credential that
mints a session, so every rule has a test that fails when it is broken and a mutant (`scripts/mutation.py`, `xg1` to
`xg42`). The routes without `[endpoints]` answer 404 `not_found`, after the service token.

- **Issue.** The caller is a session, never an agent token (404 `not_found`); the capability `endpoints.grant` has no
  area, so no agent token reaches it. The audience is an instance of the catalogue (this one too, for another origin of
  it), else 422 `invalid`. The grant is signed with this instance's key over the RFC 8785 form of
  `{iss, aud, user, jti, exp, session_exp, deployment_id}`: `jti` is 192 random bits, `exp` is 60 seconds on, and
  `session_exp` is the end of the caller's session, which for an exchanged session is the end it was given, so a chain
  of exchanges never outlives the first sign-in. Nothing is stored.
- **Accept, in this order**, each refusal creating and recording nothing: the Origin rule (the request's Origin, one
  trailing `/` removed, is on `[identity] origins`; no `Sec-Fetch-Site` alternative; 403 `origin_rejected`); the
  grant's `deployment_id` (403 `foreign_deployment`); the issuer is in the catalogue (403 `unknown_issuer`); the
  signature under that issuer's catalogue key (403 `bad_signature`); `aud` is this instance (403 `wrong_audience`);
  `exp` has not passed by more than 5 seconds, is not more than 65 seconds ahead, and `session_exp` has not passed (403
  `grant_expired`); then, in one write transaction, the `jti` of that issuer has not been accepted (409
  `grant_replayed`), the user is an active account here (403 `user_not_authorized`), the instance is not stale (403
  `authorization_stale`), and only then the `jti` is recorded and the session created. Nothing is logged: not the grant,
  its `jti` or the session.
- **The replay record** is the table `identity_grants_seen (issuer, jti, expires_at)` (identity migration 2), kept until
  `exp` plus the 5 second skew has strictly passed (the identity sweep deletes it then, never before). It survives
  a restart; two requests for one grant at once make one session.
- **The session** is an ordinary one, marked exchanged, ending at the earlier of the grant's `session_exp` and 12 hours
  after the exchange. The session lookup says `"exchanged": true` for it and denies a `write` lookup, after the Origin
  and CSRF checks, with `authorization_stale` while the instance is stale (the facade answers 403 and keeps the
  cookie); reads, streams and every other session are unaffected.
- **Stale** means the instance has peers (another instance in the catalogue) and has a convergence source that reports
  no convergence with any peer for more than 3600 seconds (or never). Federation publishes no convergence marker yet,
  so none is wired: today an instance is never stale, and the stale paths are driven by tests through the same hook.
- **User ids** are per instance (`id_scope` `instance`): a grant for a user whose id this instance does not know is
  refused 403 `user_not_authorized`. Cross-peer exchange works only where the ids match.
