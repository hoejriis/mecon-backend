# Application roadmap

MeshContinuum's application grows from a familiar messaging Reader into a self-hostable service for people and communities operating MeshCore networks. The architecture is designed to work locally first, with optional multi-site connectivity. See the [target architecture](TARGET_ARCHITECTURE.md) and [product vision](PRODUCT_VISION.md).

## Reader for everyday messaging

The first application experience focuses on Device Users: chats (with channels inside), map, contacts, Companion selection, and the account's devices in Settings and reliable explanations of what a message's status actually means.

- Direct Web Bluetooth access to a compatible Companion where the browser and hardware support it.
- Account-authorized online history and messaging through a versioned Backend API.
- Clear separation between local BLE and Backend send/read paths, including provenance and acknowledgements.
- MeshCore One-inspired GUI workflows with original React components, official MECON branding and existing Apache-2.0 license.
- Privacy boundaries that prevent administrators and fleet owners from reading other users' private messages.

The [Reader architecture](MVP1_ARCHITECTURE.md), [experience design](READER_UX.md) and [delivery and acceptance](MVP1_PLAN.md) describe this first increment. Hardware and browser compatibility must be demonstrated before it is advertised as available. A restricted Reader is deployed for existing users; see the dated [availability record](DEPLOYMENTS.md#restricted-reader-deployment-and-availability).

## Native Apple app

The native iOS/iPadOS app is developed in the separate public repository [mecon-app](https://github.com/hoejriis/mecon-app), which has a pinned import of the upstream [MeshCore One](https://github.com/Avi0n/MeshCoreOne) code (GPLv3) and a tested Swift adapter for this repository's Reader API (`MECONReaderAPI`). Its design, licensing and release work are kept in that repository, not here, and nothing in this repository states that its GUI is identical to, or approved as the same as, the web Reader's. The React web Reader remains mandatory; Fleet Owner and Instance Admin GUI use cases remain **web-only**.

Which contract versions the app pins is recorded in the [pin files](https://github.com/hoejriis/mecon-app/tree/main/MECONReaderAPI/Contract) of the app repository, not here. The native coverage credentials are implemented by the public core, the facade and the coverage service (see the [releases page](https://git.deimos.dk/hoejriis/mecon-backend/releases)); they are off by default and no deployment runs them together. The app has a coverage upload client and an endpoint discovery client, both checked only against fakes, fixtures and a synthetic Backend, and none of its Backend features is accepted against a deployed Backend. The [compatibility page](NATIVE_APP_COMPATIBILITY.md) keeps the pin, the published contract, the implementation, the deployment and acceptance apart. Two decisions about how the app uses this Backend are made: sign-in is the web Reader's flow, which the app implements (simulated only), and push is **not built** on either side:

- **Sign-in and session.** The app authenticates to the Reader API exactly as the web Reader does: a host-only session cookie, a CSRF token, the web Reader's origin, and a magic-link sign-in completed by typing the confirmation code that the link's page shows, which the app sends with `POST /login/{request_id}/confirm`. No new credential kind is added.
- **Push.** The Backend will push to native apps through the platform push service with minimal content only: the payload carries the conversation ID only, with no unread count, and never message text, sender, identity or keys; the app fetches the content itself over the Reader API. The registration of a native push token (Reader API draft 28) and the sender exist in the public core. The sender is off by default, nothing calls it until the core receives messages, and it has not pushed to a real device.

This section changes no contract.

## Fleet operations and administration

Fleet Owners gain device inventory, assignment, configuration, diagnostics and observation-sharing controls. Instance Administrators manage deployments, accounts, infrastructure, public sources and security. Permissions remain composable; owning or administering a device does not grant access to its user's private conversations.

## Self-hosting, continuity and resilience

The complete application brings together a Python Backend (FastAPI is the framework named in the architecture decision; the facade built so far is Starlette, see [components](COMPONENTS.md#framework-note)), served TypeScript/React Reader, SQLite state, a standard MQTT broker and optional transparent USB Connector. It is designed for a single small site first, then trusted multi-Backend federation, continuity and recovery. A secure local Reader cache and broader offline support are later capabilities.

See [deployments](DEPLOYMENTS.md), [components](COMPONENTS.md), [security](SECURITY_AND_PRIVACY.md) and [roles](ROLES_AND_PERMISSIONS.md).

## Staged public Backend

The Backend moves into this repository one testable block at a time: the contract and synthetic conformance cases live here, the existing, still private, reference Backend replays them in its own CI, and a block has moved when a public implementation passes the same cases and runs behind a switch with a tested way back. The order is capture and processing, then the observation contracts, the Reader API facade, the job lifecycle and device dispatch, and last the core (accounts, identity, key custody, domain persistence, federation).

**Merged so far (the releases are on the [releases page](https://git.deimos.dk/hoejriis/mecon-backend/releases); what is in production is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means); the dated evidence is in [availability](DEPLOYMENTS.md#restricted-reader-deployment-and-availability)):** contracts with conformance cases or fixtures for the Reader API, session lookup, reader-core, observations, the anonymous public map feed, observation capture and processing, job lifecycle and device dispatch, and the draft contracts for the deployment profiles; public capture and processing services; the Reader facade with its four HTTP adapters (session lookup, reader-core, access tokens and native coverage credentials), which serves REST and SSE, has run against fakes, a stub and, for the operations the core serves, the public core, and serves the production Reader's API in front of the hosted Backend; the anonymous public map feed as a separate app, off by default and deployed on the shared production host together with capture and processing (see [availability](DEPLOYMENTS.md#restricted-reader-deployment-and-availability)); and the coverage ingestion service, which has not run in any deployment; and a partly built public core (accounts and sign-in, devices and access, access tokens, native coverage credentials, the job store and dispatcher with a broker transport and the connector-hold socket, request signing with the Backend's manager key, a single peer as its Deployment's authority with manager revocation and root rotation, the take-over of a running Deployment by a rotation statement, the import-handover of a sealed root, the broker administration port over Mosquitto dynamic security with the repair of a missing device login, import-backend (the first import of the live Backend's export), the session lookup's `fleet` and `admin` role facts, endpoint discovery with grants and the session exchange, and device enrolment, whose routes are mounted only when an enrolment store is passed in, which no configuration does yet), tested in CI; a rehearsal instance with test devices only runs on the production host, serving no production traffic, and none of it has run against a real device. **Planned next, unscheduled:** the core's message history, deduplication and send outcomes, and its remaining HTTP routes. **Planned, not built or not merged:** a join, retirement and cold recovery of a Deployment, the job and device-management routes, enabling enrolment in a deployment, and federation of events. A broker acknowledgement proves only the first hop, and the firmware publishes device answers and events at QoS 0, so no delivery guarantee is claimed. Per-block status and the conformance replays are in [migration status](MIGRATION_STATUS.md).

## Go-live and cutover

Go-live is the current programme. The Reader facade and the first block (capture, processing and the anonymous public map feed) are already in production, and the public core runs as a rehearsal; the state is stated once, in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means). Go-live is the public core serving production Device Users behind the facade, then the cutover from the hosted Backend. Per-block status is in [migration status](MIGRATION_STATUS.md).

**Contract policy.** Contracts reach 1.0 by freezing at go-live. Until then the reader-api, session-lookup and reader-core drafts are batched weekly: changes to them are collected and published together rather than one draft per change.

## Deployment profiles (target)

The public Backend is planned as four composable profiles: Cloud Only, Local Only, Local + Proxy (recommended) and N × Local + Cloud + Proxy, all running identical Backend software with a standard coverage component. A hosted managed service is a product offering, not a fifth architecture. Nothing in this section is shipped. Planned, in dependency order: the broker and Proxy contracts and implementation, the remaining parts of Reader endpoint discovery and failover (the core, facade and web Reader implement its catalogue, identity, grants and session exchange; the Proxy and a native client are not built), the coverage service wired into a Backend, and federation, which depends on the core and so moves last. Lowest-tier hosting feasibility is not yet measured. See [deployments](DEPLOYMENTS.md), the [decision](ARCHITECTURE_DECISIONS.md#deployment-profiles-proxy-and-reader-endpoints--accepted-29-november-2026) and the [contract inventory](MIGRATION_STATUS.md#contract-inventory).

## Availability

The roadmap describes intended capabilities, not a claim that they are implemented. See the [public availability statement](https://github.com/hoejriis/MeshContinuum/blob/main/docs/CAPABILITIES.md) for current software and hardware evidence.

## Reader MVP2 offline continuity and desktop USB (approved target)

After the first Reader MVP, the Reader supports encrypted bounded offline cache, trusted local unlock, Backend-issued scoped offline leases, and **direct desktop Chromium Web Serial** to a Companion. With a valid lease, an authenticated and locally unlocked user may send/receive through authorized **BLE or USB** while the Backend is unreachable. Lease expiry blocks outbound local actions; locally unlocked private cache becomes read-only. Browser USB is separate from the headless USB-to-MQTT Connector. Updates require user-confirmed activation and safe draft/attempt-preserving migration. The private Backend remains online authority; no functionality or hardware support is claimed verified. See [Reader MVP2 design](READER_MVP2_DESIGN.md) and [ADR](ARCHITECTURE_DECISIONS.md).
