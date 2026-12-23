# Deployment models and lifecycle — target

**Post-MVP architecture.** Four deployment profiles are the canonical models (below). MVP1 reuses the existing MECON Backend; these models describe the eventual public application, not a released installer. The only current deployment of this repository is the restricted Reader described at the end of this document; there is no public production service. The capture shadow trial that ran beside the hosted Backend is recorded under [availability](#restricted-reader-deployment-and-availability).

## Vocabulary

**Deployment:** one administrator/trust domain with long-lived cryptographic identity, users, fleets and authority. **Backend instance:** one independently authenticated server in that Deployment. **Fleet:** devices owned by one Fleet Owner. **Site:** physical/network location hosting components. **Broker:** MQTT transport, not application storage or authority.

## The four deployment profiles (target)

**Canonical and target only.** Accepted 29 November 2026 ([decision](ARCHITECTURE_DECISIONS.md#deployment-profiles-proxy-and-reader-endpoints--accepted-29-november-2026)); diagrams are in the [target architecture](TARGET_ARCHITECTURE.md#deployment-profiles-target). No profile is shipped as an installable product, no installer or install command exists, and no provider is supported or required. A hosted managed service is a product offering, not a fifth Backend architecture.

Common to all four profiles:

- **Identical software.** Cloud and Local run the same Backend software, each with its own application SQLite and its own coverage SQLite. No peer is a privileged cloud primary.
- **Devices.** A device keeps one active broker and the existing trusted-LAN, then primary, then secondary failover. MeshCore RF operation continues independently if MECON is down.
- **Backends and brokers.** A Backend connects concurrently to every Internet broker configured for it. Brokers are transport only.
- **Reader endpoints.** A Reader knows every configured endpoint and prefers direct trusted Local, then Cloud, then Local via Proxy ([ADR-023](ARCHITECTURE_DECISIONS.md)); it never sends one message to two endpoints, and never resends an uncertain attempt automatically.
- **Coverage** is a standard component of every full Backend.

| | Cloud Only | Local Only | Local + Proxy (recommended) | N × Local + Cloud + Proxy |
|---|---|---|---|---|
| Full Backends | 1 cloud | 1 local | 1 local | N local and 1 cloud |
| Proxy | No | No | Yes | Yes, separate from the cloud peer |
| Needs the Internet | Yes | No | Only for remote access | Only for remote access and federation with the cloud peer |
| Inbound ports at a site | Not applicable | None needed | None: the tunnel is outbound | None: tunnels are outbound |
| Intended for | An operator with no site hardware | A site that wants no cloud | The general case | Several sites or redundancy |

Terms used below: **Proxy** is the stateless cloud broker and tunnel endpoint; **peer** is a full Backend. Where a section says "not yet specified", the matter is listed under [unresolved decisions](ARCHITECTURE_DECISIONS.md#open-questions) and nothing is claimed.

### Cloud Only

One complete Backend, Reader, SQLite files and broker on a cloud host.

- **Prerequisites:** a cloud host the operator chooses, a DNS name, a certificate, and an email service if magic-link login is wanted (magic links need email configured). No provider is mandatory.
- **Hardware and storage:** not yet measured. Sizing for the processes and for the two SQLite files, including retention, is not recorded.
- **Network, DNS and TLS:** one public name serving HTTPS for the Reader and API, and the broker over TLS or secure WebSocket on standard ports where the host allows. Certificates are the operator's.
- **First-admin bootstrap:** `mecon-core bootstrap-admin ADDRESS` on the Backend host makes the first Instance Admin and prints one single-use bearer sign-in link (15 minutes), to a terminal or into a new mode-600 file; a lost link is replaced with `mecon-core recover`. Accounts are invitation-only ([security](SECURITY_AND_PRIVACY.md), [core README](../core/README.md#identity)). A single peer's Deployment is created with `mecon-core deployment create`, which writes the root key file and a passphrase-wrapped recovery file ([core README](../core/README.md#the-deployment-authority)); how a Deployment of several peers is first created is not yet specified.
- **Broker provisioning:** the broker runs with the Backend and uses standard credentials and topic ACLs; the provisioning flow is not yet specified. No tunnel.
- **Joining peers:** another peer can later join the same Deployment ([migration between profiles](#migrating-between-profiles)).
- **Upgrades:** the Backend and its SQLite migrations are upgraded together; a documented, tested upgrade and rollback procedure is a public-installation acceptance item and does not exist yet.
- **Backup and restore:** the operator backs up both SQLite files. A tested restore procedure is not yet written. Continuity material restores authority, not history. The draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md) states what an owner must hold to rebuild a Deployment (a recovery key and a backup) and what that can and cannot give back, including the checks the owner makes before recovering because the guard cannot show that an old peer is gone; none of it is built.
- **Failure behaviour:** see the [matrix](#failure-matrix). The cloud host is a single point of failure for MECON service; MeshCore RF is unaffected.
- **Local and remote access:** Reader over the Internet only. A site's devices reach the broker over the Internet.

### Local Only

The same stack on a local host such as a Raspberry Pi, with no Internet dependency.

- **Prerequisites:** a local host and the site network. No cloud account.
- **Hardware and storage:** a Raspberry Pi class host is the documented reference for one site, with Mosquitto and the USB Connector beside it. Memory and storage needs are not yet measured (the Connector's own footprint on a small board is not measured either).
- **Network, DNS and TLS:** LAN name resolution and certificates the operator controls, for example a local certificate authority and mDNS; guidance is a public-installation acceptance item, not yet written.
- **First-admin bootstrap:** `mecon-core bootstrap-admin ADDRESS` on the host makes the first Instance Admin of an instance with no account and prints one single-use bearer sign-in link (15 minutes), to a terminal or into a new mode-600 file; it needs no email. A lost link is replaced with `mecon-core recover` on that account. Without SMTP every later sign-in is mediated by the operator: `invite` and `recover` print bearer links ([core README](../core/README.md#identity)).
- **Broker provisioning:** a local broker with TLS and topic ACLs; devices prefer it when the LAN is verified.
- **Joining peers:** a second peer joins through an approved continuity flow, or the profile changes ([migration](#migrating-between-profiles)). The join, its proofs and its approval are stated in the draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md): interface only, not built.
- **Upgrades, backup and restore:** as for Cloud Only; the operator owns both. Not yet documented as a tested procedure.
- **Failure behaviour:** the host is the single point of failure for MECON service; RF is unaffected.
- **Local and remote access:** Reader on the LAN only. No remote access by design in this profile.

### Local + Proxy (recommended)

A complete local stack plus a lightweight cloud broker and stateless Proxy. The general-purpose profile because the site keeps working with no Internet, and remote access and a second broker add no inbound port.

- **Prerequisites:** those of Local Only, plus a cloud host for the Proxy, a DNS name and a certificate for it, and a scoped pairing credential that registers the local Backend with the Proxy. Provider choice is the operator's; no provider is claimed supported.
- **Hardware and storage:** the local host as in Local Only. The Proxy holds no durable data, so it needs no storage for application state. Whether the lowest-priced hosting tiers can run it is **not yet measured** (long-lived connections, idle shutdown, MQTT over TCP and WebSocket, request limits and cost have not been measured here).
- **Network, DNS and TLS:** the site opens no inbound port: the Backend opens an outbound, authenticated reverse HTTPS tunnel to the Proxy, preferring standard HTTPS and secure WebSocket on port 443. The Proxy terminates HTTPS for the public routes (initially acceptable; the Proxy operator can see that traffic, see [security](SECURITY_AND_PRIVACY.md#endpoint-trust-and-the-proxy-target)) and re-encrypts into the tunnel.
- **First-admin bootstrap:** as Local Only; the printed link points at the configured `public_base_url`, so a remote first login also needs the Proxy registered. The Reader facade must list the Proxy in its trusted proxies, or every browser behind it shares one login rate limit; an `X-Forwarded-For` from any other peer is ignored and logged.
- **Broker provisioning:** a local broker and a cloud broker; the Backend connects to both, and a device keeps one active broker. Easy setup through a deploy template and the scoped pairing credential is the target; the flow is not yet specified, and no central MECON service may be required.
- **Joining peers:** a further local peer or a cloud peer makes the fourth profile.
- **Upgrades:** the local Backend and the Proxy are upgraded independently; the tunnel contract version must stay compatible across an upgrade (the draft [Proxy contract](../contracts/proxy/v1/README.md) has a registration that lists the versions a Backend speaks). No tested procedure yet.
- **Backup and restore:** back up the local SQLite files. Nothing needs restoring on the Proxy; a replaced Proxy is re-registered.
- **Failure behaviour:** the site keeps working with the Proxy or the Internet down ([matrix](#failure-matrix)).
- **Local and remote access:** direct on the LAN (preferred), and remotely through the Proxy.

### N × Local + Cloud + Proxy

N local full peers and one full cloud peer, plus a separate stateless Proxy, preferably on a provider independent of the cloud peer.

- **Prerequisites:** those of Local + Proxy for each site, a cloud host for the cloud peer, and a cloud host for the Proxy.
- **Hardware and storage:** as above for each peer; the cloud peer holds its own SQLite files. Not yet measured.
- **Network, DNS and TLS:** each local peer opens its own outbound tunnel; the cloud peer has its own public name and certificate; the Proxy has its own. Peer-to-peer traffic uses mutually authenticated instance keys, direct HTTPS first and MQTT fallback.
- **First-admin bootstrap:** once, in the Deployment; further peers join rather than bootstrap.
- **Broker provisioning:** each peer connects to the Internet brokers configured for it; a site's devices keep one active broker.
- **Joining peers:** a short-lived pairing code made by one Backend and redeemed by the other, with mutually authenticated instance keys retained, or the approved continuity flow ([enrollment](#enrollment-and-continuity)). Convergence by versioned events and snapshots, with no copying of SQLite files. The draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md) states the code (12 characters, 900 seconds, single use, five guesses), what each side proves, the administrator's approval (bound to the fingerprint of the new peer's key, read from its own screen), the catalogue version that admits the peer and the first catch-up; it is interface only, and the owner's open choices on it are queued.
- **Upgrades:** peers upgrade one at a time. Version compatibility between peers is stated in the draft [`federation/v1`](../contracts/federation/v1/README.md): released versions of one major read each other, a draft only the identical draft, a different major is not read, unknown fields are relayed intact and unknown kinds are held until the peer learns them.
- **Backup and restore:** every peer holds its own copy, so a lost peer can rejoin and catch up from the others; a Deployment with no surviving trusted peer needs the separate cold Recovery. The catch-up is stated in the draft [`federation/v1`](../contracts/federation/v1/README.md) and the join and recovery in the draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md); neither is built.
- **Failure behaviour:** [matrix](#failure-matrix). No peer is a primary, so no single peer's loss ends service while another peer is reachable.
- **Local and remote access:** direct local, else the cloud peer, else a local peer via the Proxy.

### Failure matrix

Target behaviour. Each cell describes what is expected once the profile exists; none of it is verified. MeshCore RF and any direct BLE or USB use continue in every row.

| Failure | Cloud Only | Local Only | Local + Proxy | N × Local + Cloud + Proxy |
|---|---|---|---|---|
| Internet lost at a site | MECON unreachable from the site | No effect | Local use unaffected; remote access and the cloud broker unavailable until restored | Local peers serve the site; federation with other peers pauses and resumes with catch-up |
| Cloud host lost | MECON service down | Not applicable | Not applicable (the cloud holds no application data) | The other peers serve; the cloud peer catches up when back |
| Proxy lost | Not applicable | Not applicable | Remote access and the cloud broker unavailable; local use unaffected; replace and re-register | Reader falls back to direct local or the cloud peer; local peers keep federating over direct HTTPS where reachable |
| Local host lost | Not applicable | MECON service down until restored | MECON service down; the Proxy has nothing to forward | Other peers serve; devices fail over by their broker profile |
| Broker lost | Devices cannot reach MECON | Devices cannot reach MECON | Devices fail over to the other broker; Backend uses the one still up | As Local + Proxy per site |
| Network partition between peers | Not applicable | Not applicable | Not applicable | Each peer keeps serving with its own data; events converge deterministically on rejoin |
| A send whose result is uncertain on a failing endpoint | Marked unknown, never resent automatically | Same | Same, also across a failover | Same, across peers |
| Backend unreachable but the Reader app is available | Cached read-only plus local BLE or USB while a lease is valid | Same | Same | Same, and other endpoints are tried first |

**App offline is not Backend offline.** Reader unable to reach any endpoint (the app is offline) and a Backend being down are different states; the client monitors endpoints and distinguishes them, see [security](SECURITY_AND_PRIVACY.md#app-offline-versus-backend-offline).

### Migrating between profiles

A Deployment keeps its identity, users, fleets and authority when its profile changes: moving to another profile adds or removes peers and Proxies, it never replaces the Deployment. All of the following is target design; no migration procedure is shipped.

| From to | What changes |
|---|---|
| Local Only to Local + Proxy | Add a cloud broker and Proxy, register the local Backend with a scoped pairing credential; no inbound port opens |
| Cloud Only to Local + Proxy, or Local + Proxy to Cloud Only | A peer is added in the new place and joined to the Deployment, converges, and the old one is retired; the identity stays |
| Local + Proxy to N × Local + Cloud + Proxy | Join further local peers and a cloud peer to the Deployment |
| Any to Local Only | Retire the cloud peers and the Proxy; remote access ends |

Retirement is stated in the draft [`federation/v1`](../contracts/federation/v1/README.md): an owner confirmation, then the retired peer's local data is wiped once every event it originated has been acknowledged by at least one remaining peer (owner decision, 2 December 2026); a peer retired while unreachable that returns holding events nobody else has is not wiped (owner decision, 3 December 2026). The draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md) adds the rest of a move, still as interface only: a new peer is joined and converges before the old one is retired, a Proxy is a listed address of a Local Backend and not a new instance, the Deployment id, the genesis key and every federated entity stay, the root signing key is handed over and rotated, and a retired peer is removed from the catalogue and its key revoked. Unresolved: how coverage data moves and the first administrator of a new Deployment; the join and recovery draft leaves no owner choice open ([unresolved decisions](ARCHITECTURE_DECISIONS.md#open-questions)).

### Smoke probe after a deploy

`scripts/smoke.sh [--commit <sha>] [--no-reader] <reader-base-url>` is a short probe of a running deployment, using only bash, curl and the Python standard library. It prints `ok <check>` for each passing check and stops at the first failure with one line `smoke: FAIL <check>: <detail>` and exit status 1; on success the last line is `smoke: ok (<N> checks)`. A usage error exits 2.

- **Reader** (unless `--no-reader`): the index page is served and holds a script tag, `/sw.js` is not empty, and `/version.json` carries a commit; with `--commit` that commit must equal the given one or start with it (a short prefix may be given, a longer one never matches).
- **Components**, each only when its URL variable is set: `SMOKE_READER_BACKEND_URL` (`/api/reader/v1/health` is `ok`, or also `degraded` with `SMOKE_ALLOW_DEGRADED=1`, and `/api/reader/v1/session` answers 401 without a session), `SMOKE_CORE_URL` (`/healthz`, `/readyz`), `SMOKE_PUBLIC_MAP_URL` (`/api/public/v1/nodes` answers with a node list within 2 seconds; 404 is accepted with `SMOKE_PUBLIC_MAP_OFF=1`, since the feed is off by default), and `SMOKE_CAPTURE_URL`, `SMOKE_PROCESSING_URL`, `SMOKE_COVERAGE_URL`, `SMOKE_CONNECTOR_URL` (`/healthz`).
- `SMOKE_TIMEOUT` sets the seconds allowed per request (default 10). `SMOKE_CURL` replaces the curl command, for example `docker run --rm --network container:NAME IMAGE` to probe from inside a container's network.

CI runs the probe against the built Reader and, in the image workflow, against the public map and Reader API images. A deploy step is expected to run it against the public Reader URL with the released commit, and when it fails to roll back to the previous release and record the failure with the probe's output.

### Lowest-tier hosting feasibility

Not yet measured. The repository holds no measurement of long-lived connections, idle shutdown, MQTT over TCP and WebSocket, multi-instance routing, request limits or cost on a low-priced hosting tier. Feasibility will be recorded here as measured and not assumed. No hosting provider is mandatory; a provider-neutral fallback is a design requirement.

## Enrollment and continuity

When an existing trusted Backend survives, a new instance joins through an approved, authenticated continuity flow using protected canonical continuity material from an eligible Normal-posture Companion via USB and an approved peer/admin authorization; a pairing-code fallback exists. If no trusted Backend survives, use **separate cold Recovery**, not ordinary Join. Continuity material restores authority/rendezvous, **not** complete message history or SQLite database. Never publish secrets or private deployment exports.

The draft [`join-recovery/v1`](../contracts/join-recovery/v1/README.md) states both paths at the interface level, against fake peers only. Cold recovery needs the **recovery key** (the Deployment's genesis private key, held offline by the owner and by no Backend); with a backup it rebuilds the Deployment id, a new instance and catalogue and the state of the backup, and with the key alone an empty Deployment. Without the key, nothing is recovered. Everything after the last backup is lost, sessions and the old peers' grants are void, and every credential restored from the backup is revoked for re-issue. The owner alone holds the recovery key, wrapped by a passphrase kept apart, with no second copy, and one holder's key and passphrase are enough for a recovery (owner decisions, 3 December 2026); losing the key or its passphrase means no cold recovery. The catalogue's root key is also the devices' Deployment authority key (owner decision, 12 December 2026), so every backup carries the root sealed to the recovery key: a recovery from a backup opens it once to sign the devices over to the new root, and devices up to 8 rotations behind follow without a cable. A recovery from the key alone cannot move the devices; each then needs a factory reset and cable provisioning. Of this, the core builds the sealed root in every backup and a check that it opens; the import of the sealed root on a recovery host is not yet merged.

## Public installation acceptance (later)

Reproducible images, secrets separation, TLS, local CA/mDNS guidance, backup/restore, migrations, independent new-operator setup, health monitoring and no forced fleet migration. All remain target design until evidenced.

## Restricted Reader deployment and availability

**Canonical availability record; updated 2026-12-23** (previous statement: 2026-12-19). Every row names its evidence and the date of that evidence. A deployment fact that this repository cannot show is written "not verified", never guessed; a row dated earlier than 2026-12-23 was not re-checked on that date. Other documents link here instead of restating it. Four words are kept apart: *released* (a tagged release exists; the latest is v0.9.49, tagged 2026-12-21), *merged* (the code is in this repository), *deployed* (something serves users or a bounded trial, with evidence recorded here) and *accepted* (a physical or release acceptance check passed, recorded in the [acceptance matrix](MVP1_ACCEPTANCE.md)). **A release tag is not a deployment.** "Not recorded" means this repository states nothing, which is different from "no".

The first Reader deployment, approved 17 November 2026, is an access-restricted integration environment on its own origin, independently deployed from the public Reader code and connected to the existing hosted Backend. It is **not** a public beta, a cutover or a public Backend replacement.

- **Access:** exactly the existing hosted-Backend users, through the Backend's own login, session and per-user capability checks. No independent user store, self-signup, extra grants or bypass through the API or live updates. Administrators and Fleet Owners do not gain other users' private messages.
- **Integration:** the versioned Reader API ([contract](READER_API_CONTRACT.md), [OpenAPI](../contracts/reader-api/v1/openapi.yaml)), HTTPS, a secure cross-origin session/CSRF/live-update arrangement, sanitized fixtures and auditable configuration. No private credentials in public client code.
- **Coexistence:** the existing hosted UI, Backend, MQTT and USB agent stay in service.
- **Separate gates:** public beta/GA and production RF writes each need their own acceptance and approval. Nothing in the restricted deployment waits for, or is blocked by, those gates or by real-hardware Bluefy results.

| Component | State (each row dates its own evidence) | Evidence |
|---|---|---|
| **Reader, restricted deployment** | **Deployed:** release v0.9.49 (tagged 2026-12-21), pinned on both Reader hosts; on 2026-12-23 the production origin's `version.json` reported commit 7f791fa0ea48cb4abcdff85b6588c22f1f559b9b, the release tag's. The served Reader moved to v0.9.46 on 2026-12-20 at about 12:45 UTC, to v0.9.47 at about 18:45 UTC the same day, and to v0.9.49 on 2026-12-23 at about 09:22 UTC. Before that the record read v0.9.35 (published 2026-12-12; pinned on both hosts on 2026-12-12, commit 6c44c55). It contains the Chats / Map / Fleet / Settings shell (an ordinary user sees no Fleet tab), the connectivity header, the Chats split pane with independent scrolling, the offline cache and leases, safe updates, USB access and a Fleet workspace and role-aware Settings that show only when the session reports the matching capability. Since 2026-11-27 the served Reader moved from v0.9.4 to v0.9.35 and, by the 2026-12-23 check, to v0.9.49; v0.9.35 changed the Reader only by its generated API types (no UI change). This row has not re-read what v0.9.36 to v0.9.49 changed in the served Reader screen by screen. | Deployment pin output and the served `version.json`, 2026-12-23 (2026-12-12 for v0.9.35); release notes. |
| **Reader, acceptance** | Live signed-in acceptance with test users passed (33 passed, 1 manual row skipped) on 2026-11-19 against an older build; the later rows are mostly simulated. Not accepted on hardware: BLE and USB on a real Companion, Bluefy on iPhone/iPad, a real passkey on a phone, the USB hardware session. The Backend-path messaging client and local sends are implemented, not accepted on hardware. | [Acceptance matrix](MVP1_ACCEPTANCE.md); live run dated 2026-11-19 |
| **Reader API facade** (`reader-backend/`) | **Deployed: the production Reader's API (mecon.cloud) goes through the facade since 2026-12-18, about 12:00 UTC.** The switch followed the [runbook](RUNBOOK_READER_FACADE_SWITCH.md) after its rehearsal; the way back the runbook keeps stays in place. A 24-hour hourly watch of the facade's log after the switch ended clean on 2026-12-19: 4,313 lines, no errors, no 5xx answers, no failed session lookups, the container healthy with no restarts. The facade's upstream is still the hosted Backend; the public core in `core/` does not serve production. It serves REST and SSE and reaches a core through the session-lookup and reader-core contracts (`HttpSessionLookup`, `HttpReaderCore`), run against fakes and a stub, and over HTTP against the public core in `core/` in the facade's tests (v0.9.35). An interop run against the reference Backend's reader-core is pending. The app test endpoint is the facade over a stub core and a synthetic world; it serves the native coverage credential routes (Reader API draft.22) as of v0.9.35, 2026-12-12. It is a test world for the native app, not a Backend; a hosted instance ran v0.9.35 from 2026-12-12, where a live check of the coverage source routes (create, replay without the value, list, rotate, revoke, another account's source not found) and the endpoint's standard 12-check replay passed. The app's own replay of the native cases runs in the app's CI. From v0.9.43 the facade and the app test endpoint also serve the endpoint catalogue and identity routes and the grant exchange (the hosted instance's current version is **not verified**). | [Migration status](MIGRATION_STATUS.md); [runbook](RUNBOOK_READER_FACADE_SWITCH.md); switch 2026-12-18 and 24-hour watch to 2026-12-19; hosted-instance check 2026-12-12 |
| **Anonymous public map feed** | **Merged** as a separate app in `reader-backend/`, off by default; no deployment recorded in this repository (checked 2026-12-19). Whether any source may be published is decided by an eligibility file and fleet membership, and publication needs its own privacy approval. | [`public-map/v1`](../contracts/public-map/v1/openapi.yaml), [reader-backend](../reader-backend/README.md); absence of a deployment record checked 2026-12-19 |
| **Observation capture and processing** | **Merged** (`capture/`, `processing/`). Capture release v0.9.2 ran from 2026-11-25 as a bounded 7-day subscribe-only shadow trial beside the hosted Backend. The 7 days ended on 2026-12-02. At the last recorded check it was connected and subscribed with no observation traffic received. The trial's final outcome and whether anything still runs are **not recorded** here. The only parity evidence recorded is a replay-parity run on 9,314 real captures (2026-12-02); there is no live-network test. Nothing was cut over. | [Migration status](MIGRATION_STATUS.md#observation-capture-shadow-trial); last recorded check 2026-11-27, parity run 2026-12-02 |
| **USB Connector** | **Merged;** release v0.9.6 ran as a service against the hosted Backend in a test setup, as of 2026-11-27. No user deployment; no later deployment of the Connector is recorded (checked 2026-12-19). | [Connector README](../connector/README.md); state as of 2026-11-27 |
| **Coverage ingestion service** (`coverage/`) | **Implemented, not deployed:** it has not run in any deployment. The routes, durable acknowledgement, catch-up, daily SQLite store and scheduled maintenance pass their tests, and a container image with a file-backed test authority exists, off by default. Released in v0.9.20; v0.9.35 (2026-12-12) adds an authority that reads the public core's credential and consent records on every upload (off by default, failing closed with 503). **No deployment runs the core and the coverage service together** (none is recorded, 2026-12-19). Contract `coverage-ingestion/v1` is draft.2. | [coverage README](../coverage/README.md); [migration status](MIGRATION_STATUS.md), checked 2026-12-19 |
| **Core (accounts, identity, key custody, persistence, federation)** | **Partly built, not deployed (v0.9.49, checked 2026-12-23):** foundation, identity, devices and access, access tokens, native coverage credentials (off by default), the jobs module (store, dispatcher, broker transport of the `direct` route and the connector-hold socket; no job HTTP route), request signing with the Backend's own manager key, a single peer as its Deployment's authority (Deployment creation with a recovery file, the signed authority set, manager revocation, root rotation, the root sealed in every backup, from v0.9.46 the take-over of a running Deployment by a rotation statement and the import-handover (which binds the bundle by its SHA-256 from v0.9.47), from v0.9.47 the broker administration port over Mosquitto dynamic security, and from v0.9.48 import-backend, the first import of the live Backend's export), endpoint discovery (catalogue, identity, grants and session exchange) and device enrolment (mounted only when an enrolment store is passed in; no config does). **Not built or not merged:** a join, retirement and cold recovery, messages and sends, observations and federation of events. Nothing here has run against a real device or in a deployment. | [Migration status](MIGRATION_STATUS.md); [core README](../core/README.md); tags v0.9.37, v0.9.40, v0.9.43 and v0.9.46 to v0.9.48, checked 2026-12-23 |
| **Delivery over the broker** | From broker contract draft.3, a device publishes `resp` and `ev` at QoS 0, as the firmware does (decided 2026-12-17; released in v0.9.44); a Connector publishes them at QoS 1 by default. A lost answer is recovered by retrying the request with the same id, and a lost event shows as a gap in `(epoch, seq)`. A broker acknowledgement proves only the first hop, so **no delivery guarantee is stated or implied**. | [Broker contract](../contracts/broker/v1/README.md), [contract inventory](CONTRACT_INVENTORY.md); contract text of 2026-12-18 |
| **Planned** | Contacts, and the staged public Backend. | [Roadmap](ROADMAP.md), checked 2026-12-19 |

Evidence is recorded in the [acceptance matrix](MVP1_ACCEPTANCE.md); the normative design is [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md). Nothing here implies public availability or verified full messaging.

## Reverse proxy and internal routes

When a Reader facade and a core run as separate services, the calls between them (the session-lookup and reader-core contracts) are internal routes: plain HTTP on the deployment's private network, gated by a per-deployment service token. A public reverse proxy must route only the Reader API and the observation paths to the facade, and must never route the internal routes: they are never reachable from a browser. The deployer chooses the internal base path, so configure the proxy by an explicit allow-list of public paths, not by excluding a prefix. The same rule binds the target Proxy ([components](COMPONENTS.md#public-routes-and-internal-routes)): the Proxy never carries the session-lookup or reader-core routes.

## Known limitation: interrupted serial DFU needs UF2 recovery

On the nRF52 boards tested, a serial DFU that is interrupted after data writing has begun (past the erase) can only be recovered by a UF2 copy. It held with both the stock DFU tool and the Connector, including the Connector's clean stop. A later serial DFU may report success while the application never starts. UF2 is the accepted field recovery, and firmware releases from v0.3.22 (a pre-release at the time of writing) carry a `recovery_uf2` asset for each nRF52 variant. The Connector detects that state and reports it as `needs-uf2-recovery` ([connector-hold](../contracts/connector-hold/v1/README.md) 12.9); it never retries a serial DFU for that device. That detection has run against fakes only, not yet on hardware. See [migration status](MIGRATION_STATUS.md#known-limitation-serial-dfu-recovery).
