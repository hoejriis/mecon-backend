# MECON Backend & Reader

The public application architecture for [MeshContinuum (MECON)](https://github.com/hoejriis/MeshContinuum): a familiar MeshCore messaging Reader, fleet operations, observation history and a self-hostable Backend for individuals and small communities.

This is not a public release. The MeshContinuum repository's [availability statement](https://github.com/hoejriis/MeshContinuum/blob/main/docs/CAPABILITIES.md) separately explains what is ready to use, and this repository's own dated record is [deployment and availability](docs/DEPLOYMENTS.md#restricted-reader-deployment-and-availability).

## Where things live

Documentation and source are mirrored on GitHub at [hoejriis/mecon-backend](https://github.com/hoejriis/mecon-backend), and links to documentation point there. Development happens on the project's forge: [Issues](https://git.deimos.dk/hoejriis/mecon-backend/issues), [pull requests](https://git.deimos.dk/hoejriis/mecon-backend/pulls), CI ([actions](https://git.deimos.dk/hoejriis/mecon-backend/actions)) and [releases](https://git.deimos.dk/hoejriis/mecon-backend/releases) with their assets live there and are not mirrored. Without a forge account, send problems, questions and beta interest as [GitHub Issues](https://github.com/hoejriis/mecon-backend/issues) on the mirror; anything actionable is refiled on the forge and the GitHub Issue is closed with a pointer. Security reports go through [private vulnerability reporting](https://github.com/hoejriis/mecon-backend/security/advisories/new), as described in [SECURITY.md](SECURITY.md).

## The eight components

This repository holds eight components. Each directory has a README (the Reader's and the deployment files' are short).

| Component | Directory | Role | Status |
|---|---|---|---|
| core | [`core/`](core/README.md) | The public Backend core: accounts and sessions, devices, tokens, jobs, coverage sources, identity custody, storage | Rehearsal only: runs on the production host for a test fleet, with no public route |
| reader-backend | [`reader-backend/`](reader-backend/README.md) | The Reader API facade, the anonymous public map feed and the app test endpoint | The facade and the map feed are in production |
| reader | [`reader/`](reader/README.md) | The web Reader (React, TypeScript) | Served as the restricted Reader to existing hosted-Backend users |
| connector | [`connector/`](connector/README.md) | The standalone USB serial-to-MQTT Connector | Implemented; no user deployment recorded |
| capture | [`capture/`](capture/README.md) | The receive-only observation capture service | In production (first block) |
| processing | [`processing/`](processing/README.md) | Turns the capture archive into receptions | In production (first block) |
| coverage | [`coverage/`](coverage/README.md) | The coverage ingestion service | Implemented; no deployment recorded |
| deploy | [`deploy/`](deploy/README.md) | Caddy configuration, security headers and the compose files of the deployments | Not a service; the files the deployments use |

Contracts, with their synthetic fixtures, are in [`contracts/`](contracts/) and are not a component; what each component consumes and publishes is in [components](docs/COMPONENTS.md). The firmware owns its device interface contract; this repository owns every other contract ([who owns which contract](docs/CONTRACT_INVENTORY.md#who-owns-which-contract)).

## What is in production, what is rehearsed and what go-live means

- **In production today:** the Reader facade (`reader-backend/`), with the existing hosted Backend behind it as the core, and the capture, processing and anonymous public map feed path.
- **The two hosts:** `reader.mecon.cloud` serves the restricted Reader, and its API goes through the facade: `/api/reader/v1/health` there reports the facade's own `facade_commit`. `mecon.cloud` is the hosted Backend, which answers `/api/reader/v1` there itself, without the facade. The native app has no built-in Backend host; the person gives it one or joins through an invitation.
- **How far the migration is:** the Reader API has reached stage 4 of the [migration](docs/MIGRATION_STATUS.md), production switched, for the facade. The core has not.
- **Rehearsed:** the public core runs as a rehearsal on the production host, for a test fleet only, with no public route and no production user.
- **Go-live** is the current programme: the facade serving production Device Users through the public core, then the cutover from the hosted Backend. Until then the hosted Backend remains the only production Backend.

Every other document links here or to the [deployment record](docs/DEPLOYMENTS.md#restricted-reader-deployment-and-availability) instead of restating this.

## Start with the product

- [Overall target architecture](docs/TARGET_ARCHITECTURE.md)
- [User experience — messaging and Companions](docs/USER_EXPERIENCE.md)
- [Fleet Owner experience — devices, assignments, sharing](docs/FLEET_OWNER_EXPERIENCE.md)
- [Instance Administrator experience — infrastructure and accounts](docs/ADMIN_EXPERIENCE.md)
- [Roles and GUI permissions](docs/ROLES_AND_PERMISSIONS.md)
- [Security and privacy](docs/SECURITY_AND_PRIVACY.md)

## Build, test and try it

- [Development guide](docs/DEVELOPMENT.md) and [continuous integration](docs/CI.md). [`AGENTS.md`](AGENTS.md) has the rules a change must keep.
- `make check` runs every component's checks, as CI does apart from the end-to-end, mutation and image jobs, and `make check-core` (or another component's name) runs one. `make help` lists the targets. They need Python 3.12 and Node.js 22, and the capture and connector tests need `mosquitto`; everything else is installed inside the checkout.
- `make throwaway-up` builds and starts the whole system with made-up data on your own machine, and `make throwaway-down` deletes it. It needs Docker; see [the throwaway stack](deploy/throwaway/README.md).

## Understand the system

- [Components and contracts](docs/COMPONENTS.md), [migration status and contract inventory](docs/MIGRATION_STATUS.md#contract-inventory)
- [Native app compatibility: the contracts a native client pins, their status and its gaps](docs/NATIVE_APP_COMPATIBILITY.md)
- [Deployment models, the four target profiles, multi-site operation and recovery](docs/DEPLOYMENTS.md)
- [Roadmap — active MVP versus future target](docs/ROADMAP.md)

## The Reader experience

A web Reader for Device Users, targeting Bluefy on iPhone/iPad, with **Chats / Map / Fleet / Settings** bottom navigation (Channels inside Chats; the Fleet tab only for Fleet Owners and Instance Admins, so an ordinary user has none), a connectivity and identity header, dense split panes whose list and detail scroll independently, and a composer that shows the sender and the actual send path. MECON's original colors/mark, BLE connection to a supported Companion and authorized online history/messaging through an authorized MECON Backend. The GUI is inspired by [MeshCore One](https://github.com/Avi0n/MeshCoreOne) but is original React/TypeScript work under Apache-2.0; no GPLv3 MC1 code or artwork is copied. The Reader source implements this navigation, including a Fleet workspace and a role-aware Settings; which parts a user sees depends on the Backend's session capabilities, and Fleet and admin screens need Backend routes that no deployment is recorded as serving. See the [Reader interaction specification](docs/READER_UX.md) for what is implemented and what is target. Browser and hardware support vary; consult the [availability record](https://github.com/hoejriis/MeshContinuum/blob/main/docs/CAPABILITIES.md).

A native Apple app is developed in the separate public repository [mecon-app](https://github.com/hoejriis/mecon-app); its design stays there. How it is planned to sign in to and use this Backend is in the [roadmap](docs/ROADMAP.md#native-apple-app).

**Current availability.** One source: [restricted deployment and availability](docs/DEPLOYMENTS.md#restricted-reader-deployment-and-availability) (each row carries its own evidence). It separates *released* (a tagged release exists; the [releases page](https://git.deimos.dk/hoejriis/mecon-backend/releases) lists them), *merged* (code is in this repository), *deployed* (served somewhere, with the evidence recorded) and *accepted* (a physical or release acceptance check passed). A release tag is not a deployment. In short:

- **Production Backend:** the existing hosted Backend is the only production Backend; the state is stated once, in [what is in production](#what-is-in-production-what-is-rehearsed-and-what-go-live-means).
- **Reader:** the restricted Reader, for existing hosted-Backend users only, served a release that its `version.json` names; a later release is deployed only where the availability source records it.
- **Reader API facade and first block:** in production as stated above; their evidence is in the [availability source](docs/DEPLOYMENTS.md#restricted-reader-deployment-and-availability).
- **Everything else** (the USB Connector, coverage ingestion): implemented in this repository to the extent stated in the availability source; this repository records no deployment of them beyond what that source states, and where it says "not recorded" nothing is claimed.
- **Public core:** partly built (sign-in and sessions, devices and access, access tokens, native coverage credentials, a jobs module, device enrolment, endpoint discovery, device-request signing with a manager key, a single peer as its Deployment's authority (the authority set, manager revocation, root rotation, the take-over of a running Deployment and the import-handover) and the connector-hold socket, a broker administration port, the import of the live Backend's export, and the session lookup's `fleet` and `admin` role facts), tested in CI and run only as a rehearsal on the production host, for a test fleet, with no public route (the release that includes each part is on the [releases page](https://git.deimos.dk/hoejriis/mecon-backend/releases)). What a running core serves, and the config each part needs, is in its [route table](core/README.md#routes); device enrolment is off unless `[enrolment]` is configured. The import of a sealed root on a new peer is not yet merged, and the join, retirement and cold recovery of a Deployment are not built.
- **Native app:** which contract versions the app pins is recorded in the [pin files](https://github.com/hoejriis/mecon-app/tree/main/MECONReaderAPI/Contract) of the app repository, not here. The native coverage credentials are implemented in the public core, the facade and the coverage service and released, but they are off by default and no deployment runs the core and the coverage service together. The app is checked only against a synthetic Backend: none of its Backend features is accepted against a deployed Backend. The gaps for a native client (credentials, endpoint wire details, push) are listed in [native app compatibility](docs/NATIVE_APP_COMPATIBILITY.md).
- **Delivery:** no delivery guarantee is stated or implied; under the [broker contract](contracts/broker/v1/README.md) a device publishes answers and events at QoS 0, as the firmware does.
- **Target:** contacts and the staged public Backend, described in the [target architecture](docs/TARGET_ARCHITECTURE.md).

**Target deployment profiles (not shipped).** Four composable profiles are the target: Cloud Only, Local Only, Local + Proxy (recommended) and N × Local + Cloud + Proxy. No installer, provider support or production cutover exists, and lowest-tier hosting feasibility is not yet measured. See [deployments](docs/DEPLOYMENTS.md) and [target architecture](docs/TARGET_ARCHITECTURE.md#deployment-profiles-target).

## Reader design documents

- [MVP product vision](docs/PRODUCT_VISION.md)
- [Reader interaction specification](docs/READER_UX.md)
- [Reader BLE and Backend integration](docs/MVP1_ARCHITECTURE.md)
- [MVP delivery plan](docs/MVP1_PLAN.md) and [acceptance matrix](docs/MVP1_ACCEPTANCE.md)
- [Normative implementation design](docs/MVP1_IMPLEMENTATION_DESIGN.md), [Reader API contract](docs/READER_API_CONTRACT.md) and [OpenAPI](contracts/reader-api/v1/openapi.yaml)

## Related public repositories

- [MeshContinuum](https://github.com/hoejriis/MeshContinuum) — product story, branding, roadmap, hosted-beta context and public-facing documentation.
- [mecon-firmware](https://github.com/hoejriis/mecon-firmware) — independent managed-device firmware and contracts, hardware evidence and releases.

MECON is independent of [MeshCore](https://github.com/meshcore-dev/MeshCore); no official affiliation is implied. Protect private messages, device keys, credentials and sensitive deployment information.


## Architecture decisions

Before proposing changes to roles, fleets, devices, trust, messaging or federation, consult the [Architecture decisions](docs/ARCHITECTURE_DECISIONS.md). Accepted decisions should not be reopened without a documented change; unresolved matters are listed separately.
