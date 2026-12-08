# MVP1 architecture — Bluefy Reader + MECON Backend

> **Normative baseline (17 November 2026):** [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md) governs milestone order, navigation, privacy, map, restricted deployment and acceptance. Real hardware and Backend API conformance still require verification.

**Status:** Target integration design; interfaces require inventory and conformance. No new Backend implementation or migration in MVP1.

```mermaid
flowchart TD
  U["Device User · Bluefy on iPhone/iPad"]
  R["New public TypeScript/React Reader"]
  C["Assigned MeshCore Companion · BLE"]
  A["MECON Backend · versioned Reader API"]
  M["Existing MQTT / USB agent / storage"]
  U --> R
  R <-->|"Web Bluetooth · user gesture · capability gated"| C
  R <-->|"HTTPS + authorized live updates"| A
  A <--> M
```

## Responsibilities

**Reader:** persistent bottom **Chats / Map / Fleet / Settings** navigation across phone, tablet and web, under a connectivity top bar, with Channels inside Chats and Fleet shown only to Fleet Owners and Instance Admins ([revised 29 November 2026](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026)); presentation, device/transport state, user interactions, local BLE adapter, identity selection and normalized message display. No direct MQTT credentials, MECON Backend internals, fleet-management bypass or Backend business logic.

**Companion:** canonical device identity and native MeshCore BLE operations; BLE may provide local messages and sends where supported. No assumption that browser can export keys or perform all stock-app operations.

**MECON Backend:** session/auth, assigned-device authorization, authorized message history, online send, contacts/channels and outcome evidence, MQTT and USB-agent integration. Provide a **versioned, bounded compatibility API**. Preserve current Reader and existing production behavior.

## Critical integration rule

There are **two possible send/read paths** (direct BLE and online Backend). MVP1 must define an explicit active path, source provenance, stable message/attempt IDs and outcome mapping. **Never silently transmit the same draft through both paths** or merge local device messages into the wrong account. If safe dedup/reconciliation is unavailable, keep paths separate and show that limitation; do not imply full cross-source history or automatic failover.

## Browser support

**Primary target:** Bluefy on iOS/iPadOS with Web Bluetooth, subject to real-device proof and device GATT compatibility; not yet tested on hardware. Android Chrome Web Bluetooth may be used in simulation and is not physical verification. **Secondary:** desktop Chromium Web Bluetooth where supported. **Fallback:** Backend-only Reader in browsers without compatible BLE. Standard iOS Safari is not a promised BLE path. BLE access is permission- and foreground-sensitive; background behavior must be verified, not assumed.

## MVP1 API inventory

- Session, account and capability scope
- Assigned Companion list and authorized identities
- Conversations/messages with paging and provenance
- Channels/contacts/favourites with actual access rules
- Authorized send request and normalized outcomes
- Device status and transport/reachability evidence
- Live update subscription/reconnect where supported

Do not publish private production URLs, credentials, customer data or internal source code in this public repository. Build sanitized fixtures and contract tests.

## Deferred

Broad offline history (a bounded encrypted cache with passkey unlock and leases is deployed and awaiting acceptance), automatic BLE/Backend event reconciliation, the Fleet Owner and Instance Admin workspaces (the Fleet tab and role-gated Settings), advanced observation analytics, public Backend implementation, OTA and firmware protocol expansion.

[Product vision](PRODUCT_VISION.md) · [UX](READER_UX.md) · [MVP plan](MVP1_PLAN.md) · [Reader API contract](READER_API_CONTRACT.md) · [OpenAPI](../contracts/reader-api/v1/openapi.yaml) · [Acceptance](MVP1_ACCEPTANCE.md)

## Restricted Reader deployment and availability

**Availability is recorded once, dated, in [deployments](DEPLOYMENTS.md#restricted-reader-deployment-and-availability)**; this document does not restate it. The first Reader deployment, approved 17 November 2026, is an access-restricted integration environment for existing hosted-Backend users only, independently deployed from the public Reader code and connected to the existing hosted Backend. It is **not** a public beta, a cutover or a public Backend replacement; public beta/GA and production RF writes each need their own acceptance and approval. Evidence is in the [acceptance matrix](MVP1_ACCEPTANCE.md); the normative design is [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md).

