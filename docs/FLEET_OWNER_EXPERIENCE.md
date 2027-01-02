# Fleet Owner — target product experience

**Target experience, partly built.** The web Reader's Fleet workspace implements a read-only device inventory, device reads (health, diagnostics, log, jobs, audit), changes by preview, confirmation and one apply, fleet-wide actions and an Add Device flow. A Device User for whom a Fleet Owner opened an enrolment completes it from their own Reader's Device Settings, over the USB cable, with the enrolment's code that the contract gives only to them while it is open. It was built against the draft [device management contract](../contracts/device-management/v1/README.md) and a mock Backend. The public core serves part of that contract (its [route table](../core/README.md#routes)) and the Reader API facade four of its reads; neither is deployed for users, and none of it has run against a real device, and the Fleet tab shows only when the session reports a Fleet Owner or Instance Admin capability. Everything below the workspace summary is target.

A Fleet Owner operates one or more fleets, assigns Companions to people and maintains devices without automatically gaining access to anyone's private conversations. The same account may also be a Device User.

## Fleet workspace

The workspace is the web Reader's **Fleet** tab, shown to Fleet Owners and Instance Admins, with Fleet Settings as a deep link into Settings ([revised 29 November 2026](ARCHITECTURE_DECISIONS.md#reader-navigation-connectivity-header-and-compact-gui--29-november-2026); detailed in the Fleet workspace design). It is not a separate GUI.

- Fleet overview: devices, roles, availability, firmware, battery, last-heard and honest telemetry freshness.
- Device inventory, enrollment and assignment: one assigned user per device, including owner; maximum five assigned devices per user. Assignment, enrollment and management authority are distinct operations.
- Configuration, diagnostics, supported updates and managed actions through the firmware's capability-advertised interfaces, with signed authorization, audit and safe failure handling.
- Fleet map and observation analytics for the fleet's authorized operational data; distinguish an observer's location from a transmitter's location and do not invent RF coverage.
- Fleet settings: reciprocal observation sharing, anonymity and access management.

## Reciprocal observation sharing

The **fleet owner** controls one setting for the **whole fleet**, not per device or group. New fleets start **not sharing**. An owner may explicitly opt into sharing with other participating fleets, optionally anonymously. An owner who does **not** share cannot consume other owners' shared fleet observations, but can still consume administrator-added public observation sources. Withdrawal stops **new** contributions; previously shared historical observations remain available to currently participating fleets subject to retention. Anonymous sharing conceals owner attribution in ordinary views but retains protected provenance for dedup/abuse controls.

Opting in also covers the **public map**: a sharing fleet's observations may be shown there, under the public live-feed rules. A non-sharing fleet's observations never are.

Sharing is strongly recommended in the community, but it is not mandatory. It stays opt-in because the observation flow can reveal where an observer is, by triangulation. Location is opt-in as a general rule. Most owners announce their approximate location anyway. The setting should say this, so an owner knows what turning it on discloses.

This sharing is about raw reception evidence and operational metadata; it **never grants decrypted private messages or private keys**.

## Security and user experience

Fleet ownership is not message-read authority. The owner may read messages for identities assigned **to themselves**, never another user's private messages. Device reassignment must revoke Backend authorization, handle delegated-key lifecycle and explain physical/offline limitations. Clear separation between Fleet and Messages navigation; no silent operator override.

## Later acceptance

Multi-fleet administration without enterprise complexity; role-safe device assignment and transfer; clear audit, telemetry provenance, privacy and consent; hardware-verified management on supported roles.
