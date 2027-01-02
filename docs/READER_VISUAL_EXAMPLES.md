# Reader — screen references

> **Normative baseline (17 November 2026):** [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md) governs milestone order, navigation, privacy, map, restricted deployment and acceptance. Real hardware and Backend API conformance still require verification.

**Status:** reference notes, not an approved pixel-perfect design. This repository holds no screenshots of the Reader, and one early wireframe of the Map and Fleet screens ([`design/`](../design/README.md)), which is a concept and not the current design. An earlier version of this page pointed to concept screens kept outside the repository; those references are removed and nothing here depends on them.

## What this page offers

The current target screens are described in words in the [Reader interaction specification](READER_UX.md), which also records what the Reader source implements. The running Reader and its own synthetic test data are the only first-hand reference for how a screen looks: the Reader's automated browser tests exercise each screen against fictitious fixtures (`reader/e2e/`, `contracts/*/fixtures/`), with fictitious names and counts. Versioned example images for website use do not exist in this repository yet (a gap: see below); a website must not present any image as an implemented or approved screen unless it is captured from the running Reader.

## Design constraints

- **Brand authority:** [MeshContinuum brand specification](https://github.com/hoejriis/MeshContinuum/blob/main/docs/BRAND.md). Use the original SVGs from [MeshContinuum/brand](https://github.com/hoejriis/MeshContinuum/tree/main/brand), unmodified; the Reader's copies are in `reader/public/brand/`. Never approximate or redraw the mark.
- Colours: navy `#0D1736`, turquoise `#25D6C9`, violet `#8B7CFF`, light `#F5F7FB`; dark surfaces `#0A1230` and `#131D45`. Respect documented contrast requirements.
- **All viewports:** persistent bottom **Chats / Map / Fleet / Settings** (an ordinary Device User has no Fleet tab; Fleet Owners and Instance Admins see a scoped Fleet), under a connectivity top bar, with Channels within Chats, dense split panes whose list and detail scroll independently, and a composer that shows the sender and send path. Mockups made before 29 November 2026 showed an earlier five-tab navigation (Chats / Nodes / Map / Tools / Settings); that is [superseded](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026) and is history only.
- **Map starts with live packet observations** at real observer locations and truthful RF metadata. Never infer a transmitter location or draw a packet route from hearing alone. Show empty and unavailable states.
- The native app's GUI lives in [mecon-app](https://github.com/hoejriis/mecon-app) and is not claimed to be identical to, or approved as the same as, the web Reader's.
- Web Reader stays React/TypeScript under Apache-2.0; do not copy GPLv3 MeshCore One app source or protected assets. [MeshCore One](https://github.com/Avi0n/MeshCoreOne) is a design inspiration only.

## Related

- [Reader interaction specification](READER_UX.md)
- [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md)
- [Live observation API contract](LIVE_OBSERVATION_API_CONTRACT.md)
- [Architecture Decision Register](ARCHITECTURE_DECISIONS.md)

**Source of truth:** the normative documents override any illustrative detail.
