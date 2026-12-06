# Reader UX — familiar to MeshCore users, distinctly MECON

> **Normative baseline (17 November 2026):** [MVP1 implementation design](MVP1_IMPLEMENTATION_DESIGN.md) governs milestone order, navigation, privacy, map, restricted deployment and acceptance. Real hardware and Backend API conformance still require verification.

**Status:** Design specification, not a completed UI.

## Navigation

> **Revised 29 November 2026** ([decision](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026)). This supersedes the earlier five-tab Chats / Nodes / Map / Tools / Settings navigation and the separate management GUI. It is target UX: the deployed Reader still shows the five-tab shell.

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
  - Device Settings: one list of the user's own devices, with the connected USB or BLE device marked and Device Management detail on the same entry where that API is served.
  - Fleet Settings, shown only when the session's fleet capability is available: a link into the Fleet workspace, with no controls of its own.
  - User Admin and System Settings, shown only when the session's admin capability is available. Both say plainly that this Backend does not offer them yet; they have no controls. (An Instance Admin and a Fleet Owner will have distinct rights in User Admin.)
  - An ordinary Device User sees only the first three.

Tools is removed without a replacement. Server-side authorization stays authoritative: a tab or a section that shows is never a grant, and private-message isolation from Fleet Owners and Instance Admins is unchanged.

