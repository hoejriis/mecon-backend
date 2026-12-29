# Jobs

The `jobs` module is the authoritative job store of `contracts/job-lifecycle/v1`: one caller's request that one
device run one typed command, from its committed acceptance to its outcome. It also holds the device dispatcher of
`contracts/device-dispatch/v1`: over which route each delivery of a signed request goes, and what the transports, the
gateways and the device report back. Neither has an HTTP route yet. Of the transports, the `direct` route has the broker
transport (see [The broker transport](#the-broker-transport)), and, with `[broker]`, the core serves the connector-hold
socket `/gateway/ws` of `contracts/connector-hold/v1` (`jobs.holdsocket`, behind a bridge or connector token; without
`[broker]` the path is 404): `jobs.api.JobStore` and `jobs.api.Dispatcher` run over one SQLite
connection, and the rest of the Backend reaches them through four ports,
`Clock` (UNIX seconds), `Authority` (the caller's right on the device, the device's fleet and its blocked flag, and the
device's role), `Signer` (the signed bytes of one request, opaque to the store) and `Reach` (the world a route needs:
each device's fleet, role, node key, enrolment state and own link, the Reader sessions and the node key each one's link
proved, and the gateways to try for a target, in order). An operation's `Answer.deliveries` is what a transport is
handed.

- **One transaction per operation.** Expiry and the abandon deadline are swept, the operation runs, the sweep runs
  again, and the jobs it touched are written back; `updated_at` moves when anything in the creator's view moved. An
  answer is returned only after the commit, so a created job is committed in `accepted`, and a delivery is counted
  before it is handed over.
- **Claim and lease.** A worker claims a job for 30 s and signs and delivers only while its lease is live. Opening the
  store is a boot: a lease taken before it is void, and nothing else in the persisted state changes.
- **Send safety.** An attempt's signed bytes are stored before its first delivery and never signed again; a
  re-delivery hands over the same bytes, at most every 60 s, only while no device answer has opened the job, and never
  after an answer that may mean it ran (`duplicate`, a `message.get` that found nothing). A job has at most one new
  attempt, after a `replay` to an attempt delivered exactly once, numbered above the device's mark. A job that nothing
  settled ends `unknown` 3600 s after its current attempt was signed, and a lost job or a device-reported unknown
  ends `unknown` too: never `failed`, never sent again. A result that does not correlate, or arrives for a terminal
  job or a replaced attempt, is ignored and counted.
- **Cancel and authority.** A cancel before dispatch ends the job at once; after dispatch it is recorded, and a signed
  `job.cancel` goes out only once the device has acknowledged the job in a cancellable state with no other request to
  it open. The authority is asked at create and before every signing and delivery; a refusal before the first
  delivery ends the job `refused`, before a re-delivery it halts re-delivery for good. Reads, lists and cancels are
  the creator's only; any other id is `not_found`.
- **In the schema.** Triggers refuse a move outside the transition table, any change to a terminal job's state or
  outcome, a change to an attempt's bytes, request id or job number, a delivery count that goes down, a job number
  that does not increase for its device, a third attempt, and a handover recorded as refused before transmission
  that is not the attempt's latest or comes after a transport acceptance or a device answer.
- **The catalogue.** The device dispatch catalogue's ops and argument schemas are carried in
  `mecon_core/jobs/catalogue.py`, since the image has no `contracts/` tree; a test fails when it differs from the
  contract's file.

## The ports from the devices module

`jobs.api.open_store` and `jobs.api.open_dispatcher` build the store and the dispatcher with the `Authority` and
`Reach` ports read from the devices module (`jobs/device_ports.py`) on the same connection, inside each operation's
transaction: every check is the database's state at that moment, and nothing is cached between two deliveries.

- **Authority.** The caller has a right when it is the device's fleet owner or its assigned user now (active accounts
  only, through `devices_v_principals`), or the Backend itself (`jobs.api.BACKEND`) for its own jobs. A member with no
  assignment, an Instance Admin who does not own the fleet and anyone else have none. The right is read through the
  device's fleet as it is now, so a device moved to another fleet leaves its old owner's reach at the next delivery.
  A `revoked` or `lost` device is blocked for every caller, the Backend included.
- **Reach.** A device's fleet, role and owners and its assigned user come from its records; its state is `active`, or
  `revoked` for a `revoked` or `lost` record (this core has no contested or removed record: a device not in the table
  is unknown); `online` is the presence rule above. The gateway order is the other devices of the target's fleet in a
  random order; the route rules decide eligibility at each delivery.
- **Not yet real.** A device's node key is the one it proved at its enrolment, but no Reader session is linked to a
  device, so `reader_bridge` is never eligible. Only the broker transport records a status (see below), so without `[broker]`
  no device is online and every delivery waits `no_route`.

## The broker transport

The `direct` route over MQTT, following `contracts/broker/v1` (its topic and ACL tables and the Backend role, "A
Backend on more than one broker"). `jobs.api.BrokerService` attaches to every configured broker at once, with one login
and its own subscriptions on each, and runs a worker (`jobs/worker.py`) that delivers due jobs through the transport
(`jobs/broker.py`), one session per broker over paho-mqtt (`jobs/mqtt.py`).

```toml
[broker]                      # optional; without it no broker is attached and no job is delivered
urls = ["mqtts://broker-a.example.org:8883", "wss://broker-b.example.org/mqtt"]
login = "backend-a"           # this Backend's login and client id on every broker
credential_file = "/run/secrets/broker_credential"   # its password, mode 600; read at every connect, never logged
ca_file = "/etc/mecon-core/broker-ca.pem"            # optional; the system's trust anchors by default
keepalive_s = 30
poll_s = 1                    # how often the worker looks for due jobs
```

- **Transports.** `mqtts` (TLS over TCP, 8883 by default) and `wss` (secure WebSocket, 443) verify the certificate and
  host name, TLS 1.2 or later. Plain `mqtt` and `ws` are refused except on the loopback interface (the contract's
  closed test profile). A broker is named `host:port`; presence records it under that name.
- **What goes out.** A delivery's stored signed bytes, exactly as the store hands them over, on
  `mecon/<device_id>/req`, QoS 0, never retained. A request goes to exactly one broker: the one the device's latest
  live online status came on, while that status counts it online and the subscription on that broker has been
  continuous since. Otherwise it is not sent, and the reason is named: `presence_unknown` when the device was seen
  only through a retained online in the last 600 s, else `no_online_broker`. A job whose device no broker can reach is
  not delivered at all, so nothing is counted for it.
- **Never again by itself.** The worker's store runs with re-delivery of an unanswered request off
  (`Settings.redeliver_unanswered`): an unanswered request is read with a status read when quiet and otherwise ends
  `unknown` at the abandon deadline. The transport refuses a request id it has published unless the caller marks an
  explicit retry, which the worker does only after the device's plain `busy`. A publish whose acceptance had not come
  back when its broker dropped is logged as uncertain and never resent, on reconnect or on another broker.
- **A handover refused before it went out.** When the transport refuses a handover without publishing anything (the
  device's presence changed between the worker's route check and the send, the route is not `direct`, the device has
  no topic id, or the link refused the publish), the worker settles it with the store as never
  transmitted (`JobStore.handover_refused`). The delivery count stays; the refusal is recorded beside it and the route
  delivery is settled `ineligible`. An attempt whose every handover was refused counts as not yet delivered: a later
  round hands over the identical stored bytes once a broker sees the device online, or the job ends `refused`
  (nothing ran) at its expiry, not `unknown`, and a cancel ends it at once. A handover a transport accepted or a
  device answered is never settled so (a trigger refuses the record too), a publish lost in flight stays uncertain,
  and the transport's guard against publishing a request id twice is never read as "not sent": the bytes went out.
- **What comes in.** Per device id (a Backend login has no wildcard device level), `resp`, `status` and `ev/+` of the
  devices the `DeviceIds` port names. A live `status` is recorded by `devices.record_presence` (only its `online`
  member is read; one naming a `profile` is the firmware's own, republished every 300 s and stale after 600 s, one
  without is a Connector's, held until its offline). A retained copy is never a sighting: a retained online makes the
  device `unknown` for at most 600 s and nothing is sent to it. A late offline from a broker the device has left never
  overrides its online on another. A lost broker session ends the sightings on that broker only. `resp` and `ev`
  envelopes are opened by the `Verifier` port (the device's own signature) and handed to the store as a device answer
  or event, each envelope once whichever broker delivered it (an event by device, stream, epoch and seq; an answer by
  its exact bytes); anything that does not verify, an unknown device, a bad event name or a retained copy is dropped
  and counted.
- **Acceptance.** `transport_accepted` is recorded when the broker connection took the publish (for QoS 0, when the
  client wrote it to the broker's connection), and is never a device answer.
- **Storage.** Every store and presence write goes through the writer of the jobs module's file; the store's
  operations join the writer's transaction.
- **Envelopes.** The three `Envelopes` ports are `Signer`, `Verifier` and `DeviceIds`. The `Signer` is
  `jobs.api.DeviceSigner`, with the manager key of `[signer]` (see
  [The device-request signer](#the-device-request-signer)). `DeviceIds` (`jobs.api.DeviceTopicIds`) and `Verifier`
  (`jobs.api.DeviceVerifier`) read what each device proved at its enrolment: its own id on the topics, and its node
  key, with which a `resp` envelope's `usig` is verified. The verifier reads the envelope's members as the dispatch
  result (`id`, `job_id`, `status`, `error`, and `state`, `mark`, `epoch`, `outcome`, `duty_held`, `rf_count` and
  `data` from `result`): that mapping is this core's reading, as no contract here says where a firmware answer carries
  its job state or replay mark, and an event (`ev`) is not opened, as its signed bytes are not specified here. A core
  with `[broker]` and no `[signer]` refuses to start and says why. The broker tests use a clearly named test-only
  stand-in signer; `tests/test_jobs_signer.py` runs the real one.
- **Tests.** `tests/test_jobs_broker.py` runs the transport and the worker in process against fake brokers with the
  contract's ACL, retained and will semantics and an injected clock: the identical bytes, one broker, QoS 0 and not
  retained; acceptance never a device answer; a `resp` ending the job; a forged answer dropped; a retained online
  that is not a sighting; two brokers with a stale offline; online on both; presence stale after 600 s; a Connector's
  status; a lost broker; a disconnect with no automatic resend; the one retry after `busy`; a handover refused before
  it went out (deliverable again, identical bytes, no false `unknown`, never after an acceptance, an answer or a
  publish lost in flight); an event stream with
  duplicates; per-device subscriptions; no credential in any log line; and the worker off without `[broker]`.
  `tests/test_jobs_broker_mosquitto.py` runs one job end to end through a real mosquitto with the contract's ACLs
  (skipped without a `mosquitto` binary; CI installs it). `scripts/mutation-jobs.py` breaks the transport's rules one
  at a time too.

## The device-request signer

`jobs.api.DeviceSigner` signs each device request with this Backend's own **manager key**, following the firmware's
management authority contract (`docs/contract/AUTHORITY.md` in hoejriis/mecon-firmware, sections 2, 3.3, 7 and 8).
A device runs a request only from a manager that the Deployment's current authority set (signed by the Deployment
authority key) lists. A core with `[deployment]` holds that key and signs the set (see
[The Deployment authority](federation.md#the-deployment-authority)); otherwise the set comes from elsewhere.

```toml
[signer]                      # optional; [broker] needs it
manager_key_file = "/run/secrets/manager_key"   # the Ed25519 seed; mode 600, owned by the core's user, not a link
deployment_id = "<32 lowercase hex>"            # the Deployment the devices belong to
authority_revision = 1                          # the authority-set revision this manager signs under
```

- **What is signed.** The request travels as the exact `body` text of a wrapper,
  `{"mecon_auth":1,"issuer":"<instance_id>","sig":"<88 base64 characters>","body":"<text>"}`. The body is `v` (1), `id`
  (the request id), `op` and `args`, then `issuer`, `deployment_id`, `authority_revision`, `issued_at` (the core's
  clock), `target_public_key` (the device's node key, as its enrolment stored it) and `job_id`, and `channel_nonce` on
  a sensitive operation only, as compact UTF-8 JSON. The signature is Ed25519 over `MECON-DEVMSG-v1`, 0x00, `iface`,
  0x00 and the body's bytes. The firmware's public vector `iface_request` is reproduced byte for byte in the tests
  (`tests/fixtures/`, copied unchanged from the firmware). The vector's issuer id is not derived from its key, so that
  one test passes it through a private constructor parameter (`_issuer_for_vector`) that nothing else uses.
- **The instance id is derived, never configured.** It is the first 16 bytes of the SHA-256 of the manager key's
  Ed25519 public key (its 32 raw bytes), written as 32 lowercase hex digits (the join-recovery contract). There is no
  `instance_id` in `[signer]`; a config that still sets it is refused, naming `signer.instance_id`.
- **The job id** is the job store's per-device job number (`jobs_device_numbers`), stored in the same transaction as
  the signed bytes, so it increases strictly per device across restarts. After a `replay` refusal, the one new attempt
  the store allows is numbered above the refusal's `result.mark`, and so is every later request to the device. A retry
  of the same attempt resends its stored bytes and never signs again. The firmware's plain reads (`job.get`,
  `status.get` and the rest of its list) may go without a job id; every other operation needs one, from 1 to
  4294967294.
- **Refusals.** Nothing is signed, numbered or stored for a refused request, and nothing is truncated: a device with no
  node key on record (`unknown_device`; never signed with an empty key); an operation that needs a job id and has
  none (`job_id_required`) or one out of range (`job_id_out_of_range`, also once a device's numbers are used up); a
  sensitive operation (an identity key export, a BLE PIN read, a private stream and the rest of the contract's list),
  since this core has no source of the link's channel nonce yet (`no_channel_nonce`); `deployment.authority_update`,
  which the root signs and which goes to the device with no manager signature (`not_manager_signed`); and a wrapper
  over the 1,551 bytes a request over a broker may have (`too_large`). The broker worker logs the reason once per job and goes on
  with the next; such a job ends at its expiry.
- **Custody** (`mecon_core.keyfile`, shared with the root key). The key file holds the 32-byte seed as 64 lowercase
  hex characters and an optional newline. At start the core refuses it, naming `signer.manager_key_file` but never the path or the content, unless it is a regular
  file, not a symbolic link, owned by the user the core runs as, with no permission bit outside 0600 (0400 is
  accepted). It is read once; the key is never written to the database, a log, an exception, `repr` or an answer. A
  core with `[signer]` and no `[broker]` checks the file at start all the same.
- **One key per Backend instance**, never shared. `mecon-core signer keygen FILE` creates a new key file (mode 600;
  an existing file is never replaced) and prints only the public key and the instance id derived from it. A key
  whose id's first 6 bytes (by which a job names its issuer) equal those of any `--avoid` id is drawn again, at most
  16 tries, then the command fails and writes no file. The public key and instance id go into the authority set.

## Device dispatch

- **Requests and their facts.** Every signed request (a job store attempt or control, or one the dispatcher numbers
  and signs itself, such as the Backend's own `job.get`) has its own dispatch facts: the five dispositions, kept
  apart (broker acceptance is never a device answer), how it ended (`nothing_ran` or `device_final`), and one
  delivery per route used, with its route, time, deadline, relay answer, transport acceptance and settlement. A
  command is checked against the catalogue and the target's role before anything is numbered or signed.
- **Route choice, per delivery.** `direct` while the target's own link is up; else `reader_bridge` through a Reader
  session of the target's owner or assigned user whose link proved the target's node key; else, for an op the
  catalogue marks relayable, `lora_relay` through the caller's named gateway or the first gateway in the port's order
  that is of the target's fleet, active, online, of a relay role (Companions in the catalogue), not the target
  itself, out of its relay wait, within its hourly budget (6 by default) and has not refused this request.
  Eligibility is asked of the port at every delivery and every sweep. A named gateway is never replaced: when it is
  not eligible the delivery is refused `ineligible`. A gateway named for an op that is not relayable is refused
  `not_relayable` at create. With no route the delivery waits `no_route` and nothing is sent.
- **Never sent twice while uncertain.** While a delivery is open no other route is tried (`delivery_open`); the
  schema holds at most one open delivery per request. A delivery is settled by the target's own correlated answer
  from any route, by `relay_busy` or `relay_refused`, `ineligible` when its route turned ineligible before a transport
  took it, or `deadline_passed` at its deadline (60 s `direct` and `reader_bridge`, 120 s `lora_relay`). Only then
  may another delivery follow, and it hands over the identical stored bytes, request id and job number. A request is
  not delivered again once it ended or once any answer other than a plain `busy` arrived.
- **Relay answers are not device results.** `relay_accepted` sets the transport acceptance; `relay_busy` (with
  `wait_s`, honoured for every request through that gateway) and `relay_refused` settle the delivery. None of them
  sets the device answer or ends the request; a reply signed by the gateway, or naming another request id or job
  number, is ignored and counted.
- **The origin profile.** A multi-gateway send of a packet with fixed bytes is scheduled by the contract's origin
  rules (the Companion first, rounds after its 120 s or each window, a native ACK cancelling only Repeater origins,
  the send's lifetime); its state is kept in `jobs_origin_sends`.
- **With the job store.** Given a `Reach` port, `JobStore` routes its own attempts and controls by these rules inside
  its own transactions: a create may name a gateway (`via`), every handover names its route and delivery, a delivery
  the route rules hold back hands over and counts nothing (`waiting` or `route_refused`), a status read is signed only
  when a route can carry it, and `relay_answer` records a gateway's answer. Every lifecycle rule still applies on top,
  so a re-delivery needs both the lifecycle's cadence and a settled delivery. Without the port the store behaves as
  before and takes no gateway.
- **In the schema.** Step 2's triggers keep a request's device, command, gateway, job number and signed bytes fixed,
  job numbers increasing over attempts, controls and the dispatcher's own requests, and a delivery's route, time and
  deadline fixed with its relay answer, transport acceptance and settlement set once.
- **Tests.** `tests/test_jobs_dispatch_cases.py` replays the device dispatch fixtures I, J, L and M step by step
  against a SQLite file and checks that every document of K fails its schema; `scripts/mutation-jobs.py` breaks the
  route rules, the origin profile and the store's routing one at a time and requires the tests to fail for each.
- **Tests of the ports.** `tests/test_jobs_device_ports.py` runs the store with the real ports against a core with
  real fleets, roles, devices and assignments: each caller's right (owner, co-owner, assigned user, the Backend; not a
  member, another fleet's owner, an Instance Admin, a stranger, a disabled or unassigned user), a revoked or lost
  device and gateway, a device or a gateway moved to another fleet between two deliveries, a gateway of another fleet,
  a blocked device halting re-delivery, the presence rule, and one job from create through signing, delivery and the
  device's answer. `scripts/mutation-jobs.py` breaks the ports and the presence rule one at a time too.
