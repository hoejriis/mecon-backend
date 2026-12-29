# The core's modules

## What the core holds and serves

The public Backend core: a Starlette and uvicorn process (Python 3.11 or later) with its storage, migrations,
integrity checks, backup, config and internal health routes, and the `identity` module: invitation-only accounts,
magic-link sign-in, sessions and their revocation. The `devices` module holds fleets, fleet roles, device records and
their assignment to accounts, managed by operator commands (see [Devices and access](devices.md#devices-and-access)); the
`messaging` module holds the event log; the `tokens` module holds access tokens (see [Access tokens](tokens.md#access-tokens));
the `coverage_sources` module holds the sources, native credentials and consent records of the Reader API's native
coverage credentials (see [Coverage sources](coverage-sources.md#coverage-sources));
the `jobs` module holds the job store of the job lifecycle contract and the device dispatcher of the device dispatch
contract with the broker transport of its `direct` route (see [Jobs](jobs.md#jobs)), with no HTTP route yet; the `custody`
module keeps a delegated Companion identity key sealed at rest (see [Identity custody](custody.md#identity-custody)).
The capability resolver (`mecon_core.access`) decides what a caller may do. Of the reader-core contract the core
serves the login and logout operations, `listDevices` and `readEvents`; of the access-tokens contract it serves
`mintToken`, `listTokens` and `revokeToken`; of the Reader API's native coverage credentials (draft 22) it serves the seven
operations as internal routes the facade calls; no route serves messages, sends, identities, observations or federation
yet.

## Modules

The core is one process with ten modules, each a subpackage of `mecon_core`:
`messaging`, `identity`, `devices`, `observations`, `federation`, `operations`, `tokens`, `coverage_sources`, `jobs` and
`custody`.

- Each module has one public interface, `mecon_core.<module>.api`, and its own migration steps in
  `mecon_core.<module>.migrations`.
- A module may import anything of its own, but of another module only its `api`. The framework (everything outside
  the modules) is held to the same rule. `tests/test_boundary.py` reads every import in the source and fails the build
  on a violation; it also checks that the check itself catches each kind of violation.
- The same holds for SQL: a string in the source names another module's tables only through that module's views
  (`<module>_v_*`). Migration steps are exempt, since their keys, triggers and views are what `depends_on` declares
  (the devices triggers write `messaging_events` and read `identity_accounts`). `tests/test_boundary.py` checks this
  too, against the names the modules' steps create.
- `operations` holds the instance record and the import map of `import-backend` (see
  [Importing the Backend export](backend-import.md#importing-the-backend-export)). Its `instance_id` (`ins_` and 32 hex digits) is created at the first start
  and kept across restarts.
- `identity` holds accounts, login requests, sessions, the revocation feed and its own key (see
  [Identity](identity.md#identity)), and, from step 3, the native push tokens bound to its sessions (see
  [Native push tokens](identity.md#native-push-tokens)).
- `devices` holds fleets, fleet roles, device records, assignments and their audit log (see
  [Devices and access](devices.md#devices-and-access)).
- `messaging` holds the event log, `messaging_events` (step 2 adds each device status's holder at write time), and
  serves it as reader-core `readEvents` (see
  [The reader-core operations](devices.md#the-reader-core-operations)).
- `tokens` holds agent, bridge and connector tokens and their audit log (see [Access tokens](tokens.md#access-tokens)). Its
  steps depend on identity and devices: its triggers on their audit logs revoke tokens in the transaction of the
  change.
- `coverage_sources` holds a person's coverage sources, their native credentials (as sha256 only), their consent
  records and the keys that replay an issuing request (see [Coverage sources](coverage-sources.md#coverage-sources)). Its step depends on
  identity: its trigger on the identity audit log revokes an account's credentials in the transaction of the disable (deleting the account's sources is `retire_account`, called by no trigger).
- `jobs` holds jobs, their attempts, controls and events, each device's job numbers, and the dispatcher's requests,
  deliveries and multi-gateway sends (see [Jobs](jobs.md#jobs)). It depends on no other module: a caller and a device are
  opaque ids to it, and the facts a route needs come through a port.
- `federation` holds the Deployment this peer is the authority of: its id and genesis public key, its roots by epoch
  and every authority set the root signed, all public (see [The Deployment authority](federation.md#the-deployment-authority)).
- `custody` holds the custody record of each identity, its copy wrapped under a key-encryption key, the key
  generations, the identity jobs and the custody audit log (see [Identity custody](custody.md#identity-custody)). It depends on no
  other module's tables: the devices facts it needs come through `devices.api`.
- `observations` holds the public observation sources the Instance Admin registers (step 1): a unique name, a contact
  kept only on opt-in, the state `active`, `paused` or `retired` (retiring is final, and a retired source keeps its
  name while its marker lasts), and the keys that replay a registration, scoped to the actor that sent them. Its store
  states a source's health (`ok`, `stale` after more than 3600 seconds without a sighting, `unknown`, `inactive`); no
  route serves it yet.
