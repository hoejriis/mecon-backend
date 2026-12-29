# Fleet reads

Three more device-management operations (contracts/device-management/v1), each a `core_operation` of the module
`mecon_core.fleets` (`reads.read_routes`); its queries are in the devices module (`devices/fleet_reads.py`), which
alone reads its tables. An answer is `{code, retryable}` on a refusal, as for enrolment: a session that ended is 401
`unauthenticated`, no relation 404 `not_found`, a relation without the right 403 `forbidden`. Who may see what is the
resolver's decision on the profile's rows (`fleets.list`, `fleet.accounts`, `device.read`), never made in the route,
and the reads write nothing and audit nothing.

- **`listFleets`** (`POST /device-management/fleets/list`, `{caller}`): the fleets the caller owns, by name and then id,
  each with its id, name, device count, owner count (enabled owners) and `health_policy` (no fleet has a policy of
  its own yet: every fleet shows the default, 86400 s). An account that owns none (a member, a Device User, an
  Instance Admin who owns nothing, a stranger) is answered an empty list, not a refusal; being a member or an
  Instance Admin adds no fleet. A fleet with no owner is listed to nobody, since nobody owns it, and the core logs a
  warning with its id when it answers (`mecon-core check` reports it too). A token without the `fleet` area is
  answered the same empty list, not a refusal (it owns nothing it may show).
- **`listFleetAccounts`** (`POST /device-management/fleets/accounts`, `{caller, fleet_id}`): a Fleet Owner of the
  fleet reads the enabled owners and members, each once, as `user_id` and `display_name` and nothing else (no
  address, no role, no device), by name and then id; an account with no display name, or whose stored name is its own
  address (what the identity module keeps when none is given), is shown by its id: an address is never shown. A member and
  an Instance Admin who does not own the fleet are 403 `forbidden`; no relation, or no such fleet, is 404
  `not_found`. So an Instance Admin who owns nothing is shown no fleet and none of its members: only what the
  admin's own fleets hold.
- **`getCapabilities`** (`POST /device-management/capabilities`, `{caller, device_id?}`): the devices the caller is
  the assignee of or a Fleet Owner toward, by device id, each with the principals held (`assigned_user`,
  `fleet_owner`, `instance_admin`), its `fleet_id` and `role`, and the operations of the profile's allowlist that
  those principals allow, in the profile's order (a Device User's are `device.read` and `health.read`; the
  enrolment operations and the fleet reads belong to no device). Each is `allowed` (an operation that writes is not
  `allowed` to an agent token of read access, the resolver's own rule) and either `available` or `unsupported` with a
  reason. An operation this core does not serve (its capability row is not `served`: today every one but `device.read`)
  is `unsupported` with the reason "This Backend does not serve this operation yet." and stays `allowed` (the
  caller's principals allow it), whatever the device could do; of the rest, the operation does not apply to the device's role (assignment and offers are a
  Companion's; region and power settings a Repeater's), its credentials are revoked or lost (the Backend's own reads,
  and a removal, stay available; an assignee is none), no release can be shown newer than a version it never
  reported, or it did not advertise the capability (the `hello` it enrolled with: `health.read`, `diagnostics.read`,
  `logs.read`, `update.ota` or `update.serial_dfu`, `config.apply`, `region.set`, `power.saving`, `reboot`,
  `cli.run`, `stream.logs`). A device that advertised nothing, or was never enrolled by a `hello`, is unsupported
  for each of them. With `device_id` the answer is for that device: no relation, an unknown device or one of another
  fleet is 404, as is a caller that holds no principal toward it and is neither a member of its fleet nor an Instance
  Admin (the former assignee of a revoked device, as the list leaves it out); a relation that grants no operation (a
  member of its fleet; an Instance Admin who does not own it, who holds `instance_admin` and no operation) is an
  entry with none. The answer also names the caller (`user_id`, `is_admin`, `owned_fleets`) and the features of this
  version: a feature is `available` when this core serves one of the operations it stands on (the enrolment feature
  only while the enrolment routes are mounted, which `create_app` tells the reads) and `not_enabled` with the same
  reason when it serves none; `downgrade` is `not_enabled`. A device whose role the contract does not name
  (`room_server`, `unknown`) is not listed, and asked for by `device_id` is a 200 with no device; `needs_recovery` is
  false, since the core holds no recovery state yet; and a contested device is not known, for the same reason.

An agent token reads these only with the `fleet` area, and a token that names a fleet sees that fleet alone (an
account that owns no fleet, or a token without the area, is answered the empty list). The contract's own cases for
the three reads (`cases/fleets.json`, `cases/discovery.json`) are replayed in `tests/test_fleet_reads_cases.py`; the
cases of other operations that ask these reads after a change the core does not serve yet are not. Where a case
expects an operation `available` (or unsupported for a device's own reason) that this core does not serve, or a
feature `available` that it does not serve, that one assertion is skipped, not the rest of the case (cap-01, cap-02,
cap-03 and cap-05; named in the test file): the core answers what is true, not what the case says.
