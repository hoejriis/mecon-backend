# Reader UX — familiar to MeshCore users, distinctly MECON

> **Normative baseline (17 November 2026):** [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md) governs milestone order, navigation, privacy, map, restricted deployment and acceptance. Real hardware and Backend API conformance still require verification.

**Status:** design specification. Parts are implemented in the Reader and contained in release v0.9.20 (see [what the Reader implements](#what-the-reader-source-implements-release-v0920)); none of it is accepted on real hardware, and the screens that need Backend routes no Backend serves yet (Fleet, User Admin, System Settings) have run against a mock Backend only.

## Navigation

> **Revised 29 November 2026** ([decision](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026)). This supersedes the earlier five-tab Chats / Nodes / Map / Tools / Settings navigation and the separate management GUI. The five-tab shell (Chats / Nodes / Map / Tools / Settings) is history: it shipped in the first restricted deployment and is not the current shell.

**Web Reader:** [MeshCore One](https://github.com/Avi0n/MeshCoreOne) stays the primary GUI inspiration. The Reader uses original React/TypeScript components and official MECON branding under Apache-2.0, and copies no GPLv3 application source or protected assets.

**Bottom bar.** The tabs are **Chats / Map / Fleet / Settings**, in that order, on every viewport. Channels live within Chats.

**Top bar.**
- It keeps the branding and shows connectivity: the Backend, and the carried device over USB or BLE, with the controls to connect it.
- It shows a transport that is unavailable, a browser that does not support it, and a device that is not connected as distinct states from the actual connection.
- Showing a connection never changes a send path.

**Layout.**
- The layout is compact: less whitespace and padding, and dense single-line rows where they fit, without losing accessibility.
- On tablet and desktop, a list and its detail scroll independently, under a fixed header and navigation and above a fixed composer.
- On a phone, the same list and detail use equivalent list-to-detail navigation.

The tabs:
- **Chats:** DMs, channels, unread states, a compact composer, the sender identity and the actual send path, and truthful send outcomes. The workspace is specified in the Chat workspace design.
- **Map:**
  - Authorized live packet observations, at known receiving-observer locations only.
  - No invented transmitter locations or RF paths.
  - Its function and appearance are unchanged apart from the shared shell. A redesign is deferred to a later design.
- **Fleet:** Fleet replaces Nodes and shows only to Fleet Owners and Instance Admins.
  - An owner sees the devices of the fleets they own.
  - An administrator sees the Deployment's infrastructure, without any right over fleet devices.
  - An account with both roles sees both.
  - Fleet Settings is a deep link into Settings.
  - The workspace is specified in the Fleet workspace and Settings designs.
- **Settings:** a role-aware left menu, each section at its own route (`/settings/user`, `/settings/app`, `/settings/devices`, `/settings/fleet`, `/settings/users`, `/settings/system`). Beside the menu on a wide screen, and a drill-down with a Back link on a phone. `/settings` shows the menu with User Settings open. An unknown section, or one the session's role does not show, goes back to `/settings`.
  - User Settings: who is signed in, Sign out, the session's capabilities (useful for support) and the build.
  - App Settings for this browser: offline access, Notifications, and the Bluetooth and USB diagnostics.
  - Device Settings: one list of the user's own devices, with the connected USB or BLE device marked (target, not yet built) and Device Management detail on the same entry where that API is served.
    - Device offers, at the top of Device Settings: shown only when the session advertises the `assignment_offers` capability and at least one offer to the account is open. Each offer names the device, who offered it and when it expires, with Decline and Accept (Accept asks to confirm). A refusal is shown as a plain sentence; when the sender can no longer assign the device, or the device is held by another account, only Decline remains. After an accept the device list is read again.
  - Fleet Settings, shown only when the session's fleet capability is available: a link into the Fleet workspace, with no controls of its own.
  - User Admin and System Settings, shown only when the session's admin capability is available. Both say plainly that this Backend does not offer them yet; they have no controls. (An Instance Admin and a Fleet Owner will have distinct rights in User Admin.)
  - An ordinary Device User sees only the first three.

Tools is removed without a replacement. Server-side authorization stays authoritative: a tab or a section that shows is never a grant, and private-message isolation from Fleet Owners and Instance Admins is unchanged.

## What the Reader source implements (release v0.9.20)

As of 2026-12-08, from `reader/src/` at the v0.9.20 tag (the release the restricted Reader serves). "Implemented" means code and automated tests, not a live or hardware check; the evidence status of each row is in the [acceptance matrix](MVP1_ACCEPTANCE.md) (UX-20 to UX-30).

| Target | In the source |
|---|---|
| Bottom bar Chats / Map / Fleet / Settings | Implemented (`tabs.ts`). Nodes and Tools are gone: `/nodes` goes to Settings (the account's devices), `/tools` to Chats. |
| Fleet only for Fleet Owners and Instance Admins | Implemented: the tab shows only when the session's `fleet` or `admin` capability is `available`, so an ordinary user has none and a Backend that sends neither shows it to nobody. Advisory only; the Backend authorizes every request. |
| Connectivity header | Implemented: the brand lockup with the Backend's state and the carried device's USB or BLE state, each shown as unavailable, unsupported browser or not connected where that is the case. It changes no send path. The header does not show a signed-in identity; that is in User Settings. |
| Dense split panes, independent scroll | Implemented for Chats (list and conversation scroll on their own, the thread opens at the newest message) and for the Fleet workspace; on a phone the same pattern is a list-to-detail drill-down. In the Fleet workspace the phone list has an "Add device and fleet actions" entry (once one fleet is chosen) that opens the overview, with Add device and Fleet actions, as a drill-down with Back; beside the list the entry is hidden. Compact single-line rows in the conversation list and Settings lists. |
| Composer | Implemented: a compact composer with a UTF-8 byte budget (over-budget text is refused, never cut), the sender and the actual send path shown, the sender's own connected device preferred over the Backend path, and location sharing shown as not available. |
| Settings, role-aware | Implemented: User, App and Device Settings for every account; Fleet Settings, User Admin and System Settings by role. User Admin and System Settings say they are not offered yet. |
| Fleet workspace | Implemented against the draft device management and Admin API contracts and a mock Backend (see [Fleet Owner](FLEET_OWNER_EXPERIENCE.md) and [Admin](ADMIN_EXPERIENCE.md)); not run against a real Backend. |
| Map | Real observer locations only, no inferred transmitter position or route. |

Not released or not verified: the Device Settings list marks the device connected over USB or Bluetooth (merged after release v0.9.20, not yet released); a real-phone keyboard check, real-device contrast and the stock-user familiarity review are not run. The native app is a separate design in [mecon-app](https://github.com/hoejriis/mecon-app) and is not claimed to look or behave identically.
