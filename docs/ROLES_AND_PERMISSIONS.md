# Roles, capabilities and GUI boundaries

**Full product target; MVP1 implements Device User Reader GUI only.**

Roles are **composable capabilities**, not three separate account types. A Fleet Owner may also be a Device User; an Admin may also own fleets. Screens follow actual permissions, not a single exclusive persona switch.

| Feature | Admin | Fleet Owner | Device User |
|---|---|---|---|
| Accounts, Backend/broker, public sources | Yes | No | No |
| Fleet ownership, device assignment/configuration | Only through separate Fleet Owner grant | Owned fleets | No |
| Raw observation diagnostics | Authorized operational metadata | Owned fleet and reciprocal sources | No |
| Public channel messages | As authorized participant | As authorized participant | Yes, if available |
| Private channel messages | Only with authorized key/membership | Only with authorized key/membership | Only with authorized key/membership |
| Direct private messages | Own assigned identities only | Own assigned identities only | Own assigned identities only |
| BLE Companion messaging | As assigned Device User | As assigned Device User | Assigned device |

## Assignment

A fleet has one or more co-owners. Each Companion belongs to exactly one fleet, is never shared between users, and has at most one active assigned user; default assignment is a fleet owner. Up to five devices per user. Assignment is not ownership and ownership is not a private-message grant. The primary Companion may later receive for up to four additional identities with explicitly delegated receive/decrypt/ACK only, never unrestricted send-as. On reassignment revoke Backend rights, handle key/delegation lifecycle and explain limitations for offline radios.

## GUI

The web Reader's bottom bar is Chats / Map / Fleet / Settings ([revised 29 November 2026](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026)). A tab or section that shows is never a grant: the Backend authorizes every request.

- **Device User:** Chats (with Channels inside), Map and Settings (User, App and Device Settings); contacts and Companion selection within those; sees messages, not the raw observation stream. No Fleet tab.
- **Fleet Owner** (the Reader's Fleet tab, web only, and the Fleet Settings and User Admin sections of Settings): Fleet overview, Devices, Assignments, Diagnostics/Map, Sharing, Fleet Settings, plus User features only for assigned identities.
- **Admin** (the Reader's Fleet tab for the Deployment's infrastructure, without fleet-device rights, and the User Admin and System Settings sections of Settings; web only): Deployment, Accounts, Infrastructure, Public Sources, Health, Security/Audit, plus other features only when separately authorized. An account that is both Admin and Fleet Owner sees both scopes in Fleet; neither role implies the other.

**Security boundary:** no Fleet Owner/Admin private-message bypass, even when they administer the radio or Backend. See [security](SECURITY_AND_PRIVACY.md) and persona documents.
