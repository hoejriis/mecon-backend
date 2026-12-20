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

As of 2026-12-08, from `reader/src/` at the v0.9.20 tag (the release the restricted Reader served on 2026-12-08). "Implemented" means code and automated tests, not a live or hardware check; the evidence status of each row is in the [acceptance matrix](MVP1_ACCEPTANCE.md) (UX-20 to UX-30).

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

Added after release v0.9.20, in the source and released by v0.9.43 (2026-12-19 read of the git history, not re-verified screen by screen): the Device Settings list marks the device connected over USB or Bluetooth (v0.9.21); a direct message can be started from Contacts and a contact's conversation is titled like the contact (v0.9.41 and v0.9.43); when the Reader holds a verified endpoint catalogue that lists its own origin it mounts the endpoint choice and a handoff notice for moving between endpoint origins, and mounts nothing otherwise (v0.9.43). Not released or not verified: a real-phone keyboard check, real-device contrast and the stock-user familiarity review are not run. The native app is a separate design in [mecon-app](https://git.deimos.dk/hoejriis/mecon-app) and is not claimed to look or behave identically.

## Moving between Backends

A Deployment can be served from more than one web address (a cloud address and a proxy address). The Reader works on the address it was opened from; when it finds that another one is the better choice, or that the one in use is gone, it moves there. This applies only to a Reader that was set up with the Deployment's endpoint list; a Reader without one never moves and behaves as before.

- **What you see.** A notice at the bottom says that the Reader is moving and to which address. It stays until you dismiss it, except while the move is going on.
- **How it moves.** The Reader opens the other address in a new window and hands over, in a message between the two windows, your unsent drafts and the state of your sends. Nothing is put in a link, in storage or sent to any other address. Many browsers open a window only after a tap; then the notice has a button, "Open <address>", and nothing moves until you press it.
- **What comes with you.** The text of your drafts, shown at the top of the new window with Copy and Remove (a draft is not put back in a conversation for you), and the record of every send, with the Backend it was first sent to. A sign-in, a session or the position in the live feed does not come along.
- **Sign in again.** Each address has its own sign-in. At an address you have not signed in at, the Reader shows its sign-in screen; your drafts wait in the notice meanwhile and nothing is sent.
- **A send with no outcome yet is never sent again on its own.** A send that was in flight, or had no answer, when the Backend was lost stays uncertain. It is tied to the Backend it was first sent to: the new window says "no outcome yet; nothing was sent again here" and does not post it. It is sent again only if you choose Send again, which makes a new send. While the Backend it was sent to stays the one in use, the Reader repeats an unanswered send on its own at most twice, after 2 and 4 seconds, with the same send key.
- **If the hand-over fails.** The notice says so and offers Try again. Your drafts are still in the old window and nothing was sent.
- **Not covered.** Whether a browser keeps the new address inside an installed app window, or opens it in a browser view or another window, depends on the browser and the device. The Reader never moves to a local Backend: a browser reaches the Local Backend only through the Proxy.
