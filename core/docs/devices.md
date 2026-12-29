# Devices and access

The `devices` module holds who may use which device. Fleets, roles, devices and assignments are made with the
operator commands below. The capability resolver, `mecon_core.access`, reads them for a caller. The core serves the
caller's own devices and events over reader-core (see [The reader-core operations](#the-reader-core-operations)),
enrolment and the two reads of a device and of a fleet's devices from the device-management API (see
[Enrolment](#enrolment) and [Device reads](#device-reads)); the rest of the device-management API is not built yet, so
its capabilities are `unavailable`.

- **Fleets** have owners and members (`devices_fleet_roles`). A fleet is created with its first owner in the same
  transaction, and the database refuses to remove or demote its last owner (`last_owner`). Co-owners are equal.
- **Devices** are records: a fleet, a role (`companion` or `repeater`), a label and a lifecycle. A device added
  by `device add` has no node key, is not enrolled and cannot be reached. An enrolled device also has its identity
  (`devices_identities`, step 3): see [Enrolment](#enrolment).
- **Assignments** give a Companion to one account. The database holds the rules, below any code path:
  - one live assignment per device and five per account, by two partial unique indexes: an assignment takes the
    lowest free slot (1 to 5) of its account in its own `INSERT`, and with five live ones the slot is NULL and refused;
  - a trigger names the reason a new assignment is refused: `device_revoked`, `unsupported` (not a Companion),
    `user_not_in_fleet` (no role in the device's fleet, or a disabled account; an invited member may be assigned),
    `device_assigned`, `assignment_limit`;
  - an assignment is history: it cannot be deleted, only its end can be written, and only once. A reassignment is an
    unassignment, then a new assignment;
  - a role row whose account holds a device of that fleet cannot be removed (`member_assigned`) until the device is
    unassigned.
- **Disabling an account** ends every live assignment it holds, in the same transaction, with the actor `system` and
  the reason `account_disabled`. Enabling it again restores none.
- **Audit.** Every fleet creation, role grant, change and removal, device registration, assignment start and end
  writes one `devices_audit` entry: actor (an account id, `local operator` or `system`), action, fleet, device,
  subject account, assignment, enrolment and job (step 3), and time. No label, address or name. Assignment entries are written by triggers, the
  others by the command, always in the same transaction: a change whose entry cannot be written does not happen.
- **Events.** Each assignment start and end, and each role change or removal, writes an `authorization_changed` row
  for the account to `messaging_events`, and an assignment start or end raises the device's `revision`. Nothing in the
  core writes a `device_status` event yet (that comes with enrolment); `devices.api.record_device_status` writes one,
  with the device's assignee at that moment as its holder, and the tests use it.
- **Views.** `devices_v_principals` (who is the `assigned_user`, `fleet_owner` or `fleet_member` of each device, for
  active accounts only; an owner is not a device's assigned user unless an assignment says so) and
  `devices_v_fleet_principals` are the module's public SQL, which the resolver reads.
- **Presence.** `devices_presence` (step 2) keeps the last live status the Backend received for each device, by the
  broker contract's presence rule: who sent it (the device's own status, republished every 300 s, or a Connector's,
  sent on connect and change), the broker and the receipt time. A device is online when that status said so and, for
  its own status, arrived at most 600 s ago; with no status it is offline. A status older than the one held, and an
  offline from another broker than the one the device was last online on, are ignored. A retained copy is never
  recorded. Nothing in the core receives a status yet (that comes with the broker transport), so every device is
  offline until then; `devices.api.record_presence` records one, and the tests use it.

## Enrolment

`devices.enrolment` serves the enrolment of contracts/device-management/v1 (`createEnrolment`, `bindEnrolment`,
`confirmEnrolment`, `getEnrolment`, and `cancelJob` for an enrolment's job), as core operations the facade calls:

    POST /device-management/enrolments/create   {caller, fleet_id, idempotency_key, request}
    POST /device-management/enrolments/read     {caller, enrolment_id}
    POST /device-management/enrolments/bind     {caller, enrolment_id, request}
    POST /device-management/enrolments/confirm  {caller, enrolment_id, request}
    POST /device-management/enrolments/cancel   {caller, job_id}

They are served when enrolment is on, and only then: without the `[enrolment]` table every one of them answers 404.
The table gives the app its `Enrolments` (this peer's id and the Deployment's record that every provisioning carries):

```toml
[enrolment]
peer_id = "peer-a"                  # required; 1 to 64 letters, digits, "_" or "-": this peer on the jobs it owns
deployment_name = "Home"            # required; 1 to 64 bytes: the name every provisioning carries
broker_host = "broker.example.org"  # required; a host name or IPv4 literal, host:port at most 64 characters
broker_port = 8883                  # required
broker_tls = true                   # default true; false is refused (devices would log in in clear)
broker_profile = 1                  # default 1; the device's profile slot, 0 to 255
broker_role = "primary"             # default "primary"
broker_fingerprint = "..."          # exactly one of broker_fingerprint (1 to 128 characters)
broker_ca = "..."                   # and broker_ca (base64 DER, at most 1920 characters): the broker's anchor
```

- It needs `[deployment]` and `[identity]`: the rest of the record (`dak`, the authority epoch, the authority set and
  its signature) is the set this peer holds, read at the start, and the routes are called with the facade's service
  token. Without either the config is refused. A new authority revision reaches the record only on a restart.
- The values are public: the table holds no secret, and a broker's own user name and password are not part of it.
- **`mecon-core enrolment status`** reads the config only and prints `{"enrolment": "on", "peer_id": ..., "deployment_id":
  ...}` with exit status 0, or `{"enrolment": "off"}` with exit status 1. It does not start the service or open a
  database; `--check-config` still checks the file.
- Creating the device's broker client is not part of enrolment.

- **Who.** A Fleet Owner of the fleet opens an enrolment (the resolver decides: no relation is `not_found`, a relation
  without owning it `forbidden`), for a Companion of one account of the fleet (their own by default) or for a
  Repeater. Only the account it names (the enrolee, while still of the fleet) binds and confirms it; anyone else, the
  opener included, is `not_found`. The opener, every owner of the fleet and the enrolee read it. The opener cancels it
  before the bind. If the opener no longer owns the fleet, or is disabled, the next bind or confirmation voids it:
  its job is `refused` on authority and the answer is `forbidden`.
- **The nonce** is 128 bits from the operating system's CSPRNG, drawn for that enrolment alone. Only the enrolee's
  read carries it, and only while the enrolment is `open` and its opener still owns the fleet; a replay of the create
  carries it to its caller while the enrolment is open. It is spent by the one bind that uses it: the schema refuses
  an enrolment that leaves `open` going back, and a `bound` one ends only as `completed` or `failed`.
- **The bind** verifies the device's Ed25519 binding: the node key's signature over `MECON-DEVID-v1`, 0x00, the
  device id (16 bytes), the node key (32 bytes) and this enrolment's nonce. Another key, nonce or device id is
  `binding_invalid`. One device id, one enrolled key: a node key already enrolled or bound, or a device id another
  key holds, is `already_enrolled`; two partial unique indexes keep two bound enrolments from holding one id or one
  key. A first provisioning goes over USB only (`cable_required`). The answer carries the provisioning: the broker
  profile and its anchor as typed steps, then `deployment.provision` with its exact text.
- **The confirmation** verifies the device's signed read-back with the bound node key: the firmware's result
  envelope, its trailing `usig` stripped and checked over `MECON-UPLINK-v1`, 0x00, `result`, 0x00 and the bytes as
  received; then `status` `ok` and a `result` that says `provisioned` for this Deployment, revision 1 and (for
  `deployment.provision`) this device's id and key. Anything else is `proof_invalid`. The device then joins the
  fleet, a Companion is assigned to the enrolee, and `devices_identities` keeps, once and unchangeable: the device's
  own id on the broker topics (`device_uid`, 32 lowercase hex), its node key (64 lowercase hex) and the binding proof
  (the nonce and the signature), each id and each key unique across the Deployment.
- **Expiry.** An open enrolment past its time (900 s, or less if asked) is `expired`; a bound one not confirmed
  within 900 s of the bind ends `failed` with its job `unknown`.
- **The jobs module** reads the stored identity: `DeviceTopicIds` (every enrolled `active` device's own id on the
  topics), `DeviceVerifier` (a `resp` envelope opened with the device's enrolled key) and the `Reach` port's
  `node_key`.
- **Not in this slice:** contests of a device id another key claims (the claim is refused and nothing is opened),
  the local unlock secret, the federated assignment event, the job reads (`getJob`, `listJobs`) of an enrolment's job
  (it lives on the enrolment's row).
- **Tests.** `tests/test_devices_enrolment_cases.py` replays the contract's 35 enrolment cases (`cases/enrol.json`)
  through the routes: 34 cases and 248 operation steps; `enr-33` (the unlock secret) is skipped, and so are the steps
  of operations this core does not serve (the job reads, `readAudit`, capabilities, previews and the
  reference's own peeks). `tests/test_devices_enrolment.py` checks the firmware's public vectors, the schema's
  guarantees below the code and the jobs ports. `tests/test_enrolment_enabled.py` checks the `[enrolment]` table, that
  the routes answer 404 without it, a made-up device enrolled end to end (open, bind, confirm) through an app built from
  a config file, that a second confirmation is refused and stores nothing more, and `enrolment status`.

## Device reads

`devices.reads` serves `getDevice` and `listFleetDevices` of contracts/device-management/v1, as core operations the
facade calls (`devices/reads.py`, always served beside `listDevices`):

    POST /device-management/devices/read    {caller, device_id}
    POST /device-management/fleets/devices  {caller, fleet_id, cursor?, limit?}

- **Who.** The resolver decides (`device.read`: the device's assigned user or a Fleet Owner of its fleet;
  `fleet.inventory`: a Fleet Owner of the fleet). A caller with no relation, another fleet's owner, a device or fleet
  that does not exist: `not_found`. A relation without the right (a member of the fleet who is not the device's
  assignee, an Instance Admin who does not own the fleet): `forbidden`. An agent token needs the `fleet` area and, when
  it names a fleet, reads only that fleet. A Device User reads their own device and nothing of the fleet's list.
- **What the core holds.** A device's fleet, role, lifecycle, record revision, assignee and the last live status it
  received. These are answered as held: `presence` is online by the presence rule (a revoked or lost device is never
  online; `since` is the time of the last status held, since the core does not record when a state began, or the time
  the device's record was made when it never sent one) and `last_heard_at` is the time of that status, or null. What
  the core was never told is null and never estimated: `firmware_version`, `health`, `update`, `name`, `battery`,
  `uptime` and `packets`; `reported` is empty. `hardware` is the placeholder `unknown` (the contract requires a name)
  and `needs_recovery` is `false`, `identity_sync` `none`. A device whose role is `room_server` or `unknown` is shown
  with that role, which the contract's `Role` does not list.
- **Pages.** The inventory is in device id order (by code unit) after `cursor`, which is the last id of the page before;
  `limit` is 1 to 200 (50 by default). A `limit` or `cursor` out of bounds is 422 `invalid_value`, answered only to an
  owner of the fleet. A device added between two pages is on the page its id falls on, none twice and none left out.
- **Never in an item:** message content, a key or a secret, a location or a device of another fleet; an item is
  built from the members above and nothing else.
- **Tests.** `tests/test_devices_reads_cases.py` replays the contract's cases that read a device or a fleet's devices
  (`acc-01` to `acc-04`, `inv-01` to `inv-09`, `cap-05`: 14 cases) through the routes, comparing the members this core
  holds and an expected null, and checks the rest on its own terms. The route walker does not walk these routes.

## Broker administration

A broker administration port lets the core create, read and delete a device's broker login and role through
Mosquitto's dynamic-security plugin (`devices/broker_admin.py`). `DynsecAdmin` encodes each call as one JSON document
published on `$CONTROL/dynamic-security/v1` and reads the answer from `$CONTROL/dynamic-security/v1/response`; the wire
is a `Transport` (`PahoTransport`: one short session per request with the administrator login, its password read from
`credential_file` at every request).

```toml
[broker_admin]                  # optional; without it the core administers no broker
url = "mqtts://broker-a.example.org:8883"
login = "core-admin"            # the administrator login, never the Backend's own
credential_file = "/run/secrets/broker_admin_credential"
writer = false                  # the default; true only on the one core that writes broker administration
```

- **One writer.** Only one Backend may write broker administration at a time, and the hand-over is a deliberate
  switch: `writer = true` on exactly one core. A core without it refuses every write (`create_device`,
  `delete_device`) with `AdminWriterRefused`, code `not_admin_writer`, before anything is sent. Reads stay allowed.
- **Scope.** A device's role holds only its own topics, derived from `contracts/broker/v1` (`roles.device`): it
  publishes `mecon/<device_id>/resp`, `/status`, `/probe` and `/ev/+`, and it subscribes `mecon/<device_id>/req` and
  `/probe` (a subscribed topic is granted as `subscribeLiteral` and `publishClientReceive`), with no wildcard device
  level. The client's id equals its login, `mecon-<node8>` (the first 4 bytes of the node key as 8 hex digits). Keep
  the plugin's default ACL access denied, so that a client holds only what its role grants.
- **Create, read, delete.** `create_device` refuses (`already_exists`) when the client or the role exists, and undoes
  what it made on a part-way failure; `delete_device` removes the client and the role (`not_found` when neither
  exists); `get_device` returns the client and its role, or None.
- **The password** is sent once, inside the `createClient` command. It is never logged (commands are logged redacted),
  never in a refusal, never returned by a read-back (a fixed allowlist of fields) and never stored by the core.
- **The device lifecycle.** With `[broker_admin]` configured and `Enrolments.broker_enrolment` set (`create_app` sets
  it from the config, given the enrolment path's `device_password(device_uid, node_key)` supplier), a completed
  enrolment creates the device's login and role after the enrolment has committed. A refusal there is logged by name
  and does not undo the enrolment. `DeviceEnrolment.removed` deletes them; the core has no device removal or
  revocation operation yet, so nothing calls it.
- **Repairing a login.** An enrolment is stored first and its broker client created after it, so a stop between the
  two leaves an enrolled, active device with no login. The core records each login it created or found in
  `devices_broker_logins` (state `created`). `mecon-core broker ensure-client DEVICE` repairs one device: it reads the
  broker back, creates the client when it is missing (deleting a leftover role of a create that stopped half-way) and
  does nothing when the client exists with the device's own role, recording the login either way and writing an audit
  entry (`broker_client_created`) only when it created one. Enrolment runs the same step, so the normal path and the
  repair are one code path. The command connects to the broker with its own MQTT client id (`<login>-cli`), so it can
  run beside the serving core; a broker that pins the admin's client id refuses it, and the service is stopped first
  then. The command has no source for a login password, so it refuses to create a client
  (`no_password_source`) and only records one that exists; it also needs `[broker_admin]` (`no_broker_admin`) and, to
  write, `writer = true` (`broker_refused`, naming `not_admin_writer`). It refuses an unknown device (`not_found`), one
  that was never enrolled (`not_enrolled`), one that is not active (`device_revoked`), and a login that another device's
  node key shares or that the broker holds with other roles (`client_id_collision`, naming the other device or the
  roles); nothing is created or recorded then. `mecon-core broker sweep` prints how many active enrolled devices have
  no login on record; the service logs the same count once at start (`broker sweep: N enrolled device(s) without a
  broker login`). Both only count: nothing is fixed by itself.
- **Removing a login.** A revoked or removed device's login and role are deleted from the broker in two steps, so a
  revocation never waits on the broker. The operation that revokes or removes a device calls
  `broker_ops.mark_login_removal` inside its own write transaction: a login in state `created` becomes
  `removal_pending` (the login stays on its row), and a device with no login or a `removed` one has nothing to do.
  After the commit it calls `broker_ops.retire_login` (or, for several, `remove_pending_logins`), which deletes the
  client and role (already gone on the broker counts as done) and writes state `removed` with an audit entry
  (`broker_login_removed`) in one write. A broker that is down leaves the login `removal_pending` and the call returns
  `removal_pending`, never an error. Only the broker's own "not found" answers count as already gone; any other refusal
  leaves the login pending. A retry round takes the pending logins least recently tried first (a failed attempt moves
  its row to the back) and stops at the first broker it cannot reach. The serving core, with `[broker_admin]` and enrolment configured, retries every
  pending login right after its start and then every 300 s (`MECON_BROKER_RETRY_S` overrides), logging `broker login
  removal: N removed, M pending` when either is not zero; the same retry also picks up a `created` login whose device is
  no longer active (a revocation that landed during a repair). `mecon-core broker retry-removals` runs one retry and
  prints `N removed, M pending`; `mecon-core broker remove-login DEVICE` does the whole removal for one device (the
  operator's path until the revoke operation calls it) and prints `removed`, `removal pending` or `none`; an active
  device is refused (`device_active`), since deleting its login would lock a live device out. Both need
  `[broker_admin]` (`no_broker_admin`) and `writer = true` (else `broker_refused: not_admin_writer`); the periodic
  retry runs only on the core that has `writer = true`. `device_facts` reports the state as `broker_login` (None,
  `created`, `removal_pending` or `removed`).
- **Tests.** `tests/test_broker_admin.py` runs the port against a fake transport (encoding, scope against the contract
  file, the guard, the password); `tests/test_broker_admin_mosquitto.py` runs it against a real Mosquitto with the
  plugin and is skipped without `mosquitto`, `mosquitto_ctrl` and the plugin library. Its mutants are `ba1` to `ba23`
  (`python scripts/mutation.py ba1 ba2 ...`); `tests/test_broker_ops.py` covers the repair and the sweep (mutants `bo1`
  to `bo23`), and `tests/test_broker_removal.py` the removal.

## The reader-core operations

Both are `core_operation`s, so the service token, the body, the core's availability and the caller's session are
checked first, in that order, as reader-core says.

- **`listDevices`** (`POST /reader/devices/list`, capability `devices.list`): the devices assigned to the caller now.
  The list joins `scope()` in its own query and is paged by device id: a page holds `limit` (1 to 200, default 50)
  devices whenever that many remain in scope, and `next_cursor` is a signed cursor holding the last id shown, or null
  on the last page. A cursor from another list or another account, or a changed one, is 422 `invalid`. A Fleet
  Owner lists only the devices assigned to them, an Instance Admin none they are not assigned. A reassignment applies
  from the next call; a cursor from before it is used only as a position inside the current scope, so it shows
  nothing of a device the caller no longer holds. A device has no observations yet: `reachability` is `unknown`,
  `capability_evidence` is empty, `battery_pct` is null and `observed_at` is when its record last changed.
- **`readEvents`** (`POST /reader/events/read`, capability `events.read`): the event log after a cursor, filtered
  in the read's query. A row reaches the caller when its audience is the caller's account (`authorization_changed`),
  or when it is a device's `device_status` (capability `events.device_status`) and the caller held the device both
  when the row was recorded and when it is read. The holder at write time is recorded with the row (`holder_id`,
  messaging step 2: a time column cannot tell two assignments in one second apart); the holder at read time is the
  caller's live assignment then. So a former assignee's older cursor replays nothing about the device, a new
  assignee reading from a cursor of before the move gets no status of the former assignee's period, and a status of
  a device no one held reaches no one. Cursors and
  event ids are global positions, `evc_<n>`: a null cursor starts from now; one this core never issued, or one whose
  rows have been pruned, is 410 `cursor_expired`. The read is a long poll of up to `wait_s` (at most 25 s): every
  0.5 s a round re-checks the session (an ended session is 403 `session_ended`) and the caller's scope, and the
  answer comes as soon as a round finds an event. A batch holds one envelope per kind and resource, the newest, and
  its `cursor` is past everything the batch covers. Rows are kept 7 days (pruned once a minute; the newest row is
  always kept, so positions never restart).
- A reassignment (an unassignment, then an assignment) sends `authorization_changed` to the former and to the new
  assignee, written by the assignment triggers, and to nobody else. The core ends no session for it: scope is read
  from the tables on every call.

## Operator commands

```sh
mecon-core [--config PATH] fleet create NAME --owner ACCOUNT          # prints the fleet id
mecon-core [--config PATH] fleet grant FLEET ACCOUNT --role owner|member
mecon-core [--config PATH] fleet remove FLEET ACCOUNT
mecon-core [--config PATH] device add FLEET --role companion|repeater --label LABEL   # prints the device id
mecon-core [--config PATH] assign DEVICE ACCOUNT                      # prints the assignment id
mecon-core [--config PATH] broker ensure-client DEVICE                # see Broker administration
mecon-core [--config PATH] broker sweep                               # counts enrolled devices without a login
mecon-core [--config PATH] unassign DEVICE
mecon-core [--config PATH] access audit [--fleet FLEET | --device DEVICE]
```

- Like the identity commands, each runs one `BEGIN IMMEDIATE` transaction on its own connection, beside a serving
  process or without one, with its audit entry (actor `local operator`) in it. A refusal goes to stderr with its
  code, for example `assign refused: the device is assigned already; unassign it first (device_assigned)`, and exits
  1 with nothing changed. A change whose audit entry cannot be written is refused as `unavailable`.
- `ACCOUNT` is an account id or its current address; fleets and devices are named by their ids. Names and labels are
  1 to 64 characters.
- `access audit` prints the entries as JSON lines: ids and times only.
- They are local commands, not routes: they do not go through any authorization of a caller.
