# Reader-first MVP1 — delivery plan and acceptance

> **Normative baseline (17 November 2026):** [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md) governs milestone order, navigation, privacy, map, restricted deployment and acceptance; this plan summarizes its delivery sequence. Real hardware and Backend API conformance still require verification.

**Status:** Reader MVP delivery plan. The full-product (public Backend) replacement is separately scoped and not part of MVP1. This document authorizes no production cutover; the restricted deployment below is approved separately.

## Workstreams in dependency order

1. **Product, visual and navigation contracts.** MeshCore One-familiar **persistent bottom navigation on phone, tablet and web**, with Channels inside Chats. The M1 shell had five tabs (Chats / Nodes / Map / Tools / Settings); history. The navigation was [revised on 29 November 2026](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026) to Chats / Map / Fleet / Settings, with a role-gated Fleet tab and role-aware Settings, and release v0.9.20 contains it. Brand usage and user acceptance; bounded Map MVP acceptance without inventing public data rights.
2. **Bluefy BLE feasibility spike.** Real iPhone/iPad Bluefy + supported Companion, connection, GATT, send/receive, reconnect, screen lock and permission behavior. Record actual supported firmware/board/browser versions. Android Chrome Web Bluetooth simulation is permitted for development but is never reported as physically verified, and real-hardware Bluefy evidence gates the BLE claim, not the restricted shell.
3. **MECON Backend compatibility contract** ([Reader API contract](READER_API_CONTRACT.md), [OpenAPI](../contracts/reader-api/v1/openapi.yaml)). Inventory current endpoints and central authorization; define minimal versioned contract and sanitized fixtures, then implement adapter only where needed without breaking existing Reader.
4. **New Reader shell.** React/TypeScript app, account/session context, the persistent bottom navigation across viewports (Chats / Map / Fleet / Settings as revised; five tabs in the M1 shell), MECON brand assets and accessibility.
5. **Direct BLE Companion adapter.** Pairing, capability discovery, status, device message/send flow; source/provenance and error semantics.
6. **Messaging and Backend integration.** Chats (with Channels inside), nodes, contacts, compose, normalized outcomes, authorized identity selection, clear BLE-vs-Backend path.
7. **End-to-end acceptance.** Cross-user isolation, honest send outcomes, reconnect, duplicate prevention, Bluefy iPhone/iPad and secondary desktop browser, compatibility with current Reader.

## MVP1 launch gates

- A Device User can connect an accepted Companion from Bluefy on iPhone/iPad and read/send the supported native MeshCore message types.
- A signed-in Device User can read only messages to public/authorized channels and their assigned identities, with no private-message exposure through Fleet Owner/Admin.
- Device identity and send route are clear; no silent duplicate sends or false delivery/read acknowledgements.
- Familiarity review by a stock MeshCore user: basic chat, channel, node, contact and Companion workflows discoverable without a tutorial.
- Branding follows MeshContinuum's existing brand guide; the GUI is original React/TypeScript work inspired by MeshCore One, with no GPLv3 MC1 code or artwork copied.
- Existing MECON Backend, USB agent, MQTT and Reader continue to work. No production migration required.
- Real device/browser test evidence and known limitations documented before describing MVP1 as available.

## Release staging

**Design/feasibility** → **access-restricted integration deployment (approved; deployed, see availability)** → **Backend-connected messaging and map** → **BLE hardware and privacy acceptance** → **separate approval for public beta/GA**. The restricted deployment does not wait for the later stages; public beta/GA and production RF writes do.

Delegated receive identities (up to four extra), offline secure cache and fully standalone Reader are later increments, not MVP1 blockers.

## Tracking

- [Application roadmap](ROADMAP.md)
- [Acceptance matrix and evidence](MVP1_ACCEPTANCE.md)

## Restricted Reader deployment and availability

**Availability is recorded once, dated, in [deployments](DEPLOYMENTS.md#restricted-reader-deployment-and-availability)**; this document does not restate it. The first Reader deployment, approved 17 November 2026, is an access-restricted integration environment for existing hosted-Backend users only, independently deployed from the public Reader code and connected to the existing hosted Backend. It is **not** a public beta, a cutover or a public Backend replacement; public beta/GA and production RF writes each need their own acceptance and approval. Evidence is in the [acceptance matrix](MVP1_ACCEPTANCE.md); the normative design is [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md).

