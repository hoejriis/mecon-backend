# Broker contract v1 (draft)

The versioned interface of the MQTT broker: its topic and ACL tables per role, its transport and TLS requirements, the one-active-connection rules, and what a Backend that is attached to more than one broker sees when a device changes broker. Version `1.0.0-draft.3`. Draft 2 added the device's own `probe` topic, an upstream liveness echo that only the device itself can use. Draft 3 records that a device publishes `resp` and `ev` at QoS 0, as the public firmware does; a Connector publishes them at QoS 1 by default.

**Draft, interface only.** No broker implementation exists in this repository. The device role restates the topic mapping the [USB Connector contract](../../connector/v1/README.md) already uses, so the existing firmware and Connector stay wire compatible and nothing in a firmware or Connector contract changes. The Backend role's ACL is derived from it and has not been checked against a running Backend or a running Mosquitto. The cases are synthetic and run against a fake broker, device and Backend, never a real one.

| File | What it is |
| --- | --- |
| `profile.json` | The contract: topics, role ACLs, ACL semantics, transports, TLS, connection and limit rules, restart behaviour, Backend attachment, configuration profiles, the numbered rules the cases exercise, and the open items. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `fixtures/world.json` | The made-up world the cases run in: three devices, their logins, three Backend logins and one harness-only `tap` login. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/acl.json` | What each role may publish and subscribe, and what a denial delivers. |
| `cases/connection.json` | Transport, TLS, login, client id, takeover, wills, payload limit, restart. |
| `cases/backend-attach.json` | A Backend on two brokers, a device that changes broker, duplicates, presence, commands. |

How many cases each file holds is in the [case counts](../../README.md#case-counts). They run in a world of 3 devices, 3 Backend logins and 3 brokers (`b` for the single-broker cases, `cloud` and `proxy` for the attached ones). Every id, login and credential handle is made up; a credential handle names a credential the fake knows and is not a secret.

## Wire compatibility

Standard MQTT 3.1.1 and standard Mosquitto ACL semantics, unchanged. The broker never parses, signs, rewrites or decrypts a MECON payload and owns no identity. The interface frames are signed MECON envelopes, one per message, exactly as sent: `resp` and `ev/<ev>` carry the device's own `usig` signature and `req` is the Backend's signed envelope. The `status` payload and the will are plain unsigned JSON, authenticated by nothing beyond the login that published them.

## Topics and ACLs

`<device_id>` is the device's own 16-byte id as 32 lowercase hex digits. A login's ACL is exactly the lines below and nothing else.

| Topic | Published by | Subscribed by | QoS | Retained |
| --- | --- | --- | --- | --- |
| `mecon/<device_id>/resp` | device | Backend | 0 from a device, 1 from a Connector (configurable) | no |
| `mecon/<device_id>/ev/<ev>` | device | Backend | 0 from a device, 1 from a Connector (configurable) | no |
| `mecon/<device_id>/status` | device or Connector (and its last will) | Backend | 0 (will: 1 for a device, 0 for a Connector) | yes, see below |
| `mecon/<device_id>/req` | Backend | device | 0 | never published retained |
| `mecon/<device_id>/probe` | device | the same device login only | 0 | no |

| Role | Publish | Subscribe |
| --- | --- | --- |
| Device, or a transparent Connector bridging one device (client id equal to the login; a device's login is `mecon-<node8>`, see below) | own `resp`, own `status`, own `probe`, own `ev/+` | own `req`, own `probe` |
| Backend (one login per instance and broker) | `req` of the devices of its Deployment | `resp`, `status` and `ev/+` of those devices |

- **Delivery of `resp` and `ev` (draft 3).** A device publishes them at QoS 0, as the public firmware does: its MQTT client has no QoS 1 publish. A lost or dropped message is not redelivered by the broker. A lost answer is recovered by retrying the request with the same request id, which returns the stored result, and a lost event shows as a gap in `(epoch, seq)`. A Connector publishes them at QoS 1 by default (configurable 0 or 1), so a Backend may receive one twice, and it de-duplicates as below. The will stays QoS 1, retained.
- **The probe topic (draft 2).** A device that uses an upstream watchdog publishes a nonce on its own `probe` topic, QoS 0 and not retained, every 300 s. It is subscribed to that topic itself, so the broker echoes the nonce back to it. A session that is up but stops echoing is dropped, and the device fails over. The device arms the watchdog only after its first echo, so a broker without this grant never trips it. No Backend and no other device can publish on a probe topic or subscribe to one, and no Backend reads it.
- A Backend's ACL is expanded to the device ids of its own Deployment. A broker that serves two Deployments carries no wildcard device level in either Backend's ACL, so neither can reach the other's devices.
- A denied publish is delivered to nobody. Whether the broker acknowledges a denied QoS 1 publish is to be verified against a running broker; a client never treats an acknowledgement as evidence of delivery. A denied subscribe is refused and nothing, retained or live, reaches it. A subscription filter is allowed only when every topic it could match is inside an ACL pattern.
- No role may reach `$SYS`, a wildcard device level, or another device.
- **The status payload differs by sender.** A device (the firmware) sends `{"online":true,"profile":N,"tls":"plain|verified|unverified"}` on connect and again every 300 s, keepalive 20 s, with the will `{"online":false}` (retained, QoS 1) set at connect; a build without the device interface uses `mecon/<node_id>/status`. A Connector (read from this repository's Connector) sends `{"online":true}`, or `{"online":false}` while its serial port is not open, on every connect and change, with no 300 s republish, keepalive 30 s by default, and the will `{"online":false}` (retained, QoS 0). A Backend reads the `online` member only.
- The `ev` name rule (`^[A-Za-z0-9_-]{1,32}$`) is kept by the sender and the receiving Backend: a level pattern cannot express it.

## Transports and TLS

| Transport | TLS | Where |
| --- | --- | --- |
| MQTT over TCP | required, port 8883 by default | every profile |
| MQTT over secure WebSocket (subprotocol `mqtt`) | required, port 443 by default | every profile |
| Plain TCP, plain WebSocket | none | only the closed test LAN profile (loopback or a closed test network) |

Secure WebSocket is application-equivalent to TLS over TCP: the same logins, topics, ACLs and limits. TLS 1.2 is the minimum. The broker refuses a lower version, and plain where the profile does not allow it, before it reads a credential. A client verifies the certificate and the host name and fails closed: no downgrade to plain, no unverified TLS.

## One active connection

- **Per login.** A second connection with the same client id takes over, standard MQTT: the broker closes the first. Whether the first's will is published, and in which order against the new session, is to be verified against a running broker and is not a rule here. A client id other than the login name is refused. A device that speaks MQTT itself is provisioned with the login name `mecon-<node8>` (the first 4 bytes of the node key as 8 lowercase hex digits), which is the client id the firmware already sends, so the rule holds with no firmware wire change; a Connector's configured client id equals the login it is provisioned with.
- **Per device.** A device holds at most one broker connection at a time. Where it has two brokers it closes one before it uses the other.
- **Closing, which differs.** A device closing on purpose (a broker switch, a profile edit, MQTT turned off) sends a plain DISCONNECT: it publishes nothing first and no will follows, so its retained `online:true` stays on the old broker. A Connector releases explicitly: it publishes `{"online":false}` and then disconnects. A link that is lost (Wi-Fi or TCP) sends no DISCONNECT: the broker closes the connection after 1.5 keepalive intervals (30 s for a device, 45 s for a Connector at its default) and publishes the will.
- Devices connect with a clean session; the broker keeps no queue for an absent device. A will topic is checked against the login's publish ACL at connect; a will outside it is expected to refuse the connection, which is to be verified against a running broker and is asserted by no case.
- Which broker a device uses and when it moves (discovery, trust, ordering, hysteresis, failback) is not decided here. That is the [broker discovery and failover contract](../../archive/broker-discovery/v1/README.md). This contract states only what a Backend sees.

## A Backend on more than one broker

A Backend attaches to every Internet broker configured for it at once, with its own login and subscriptions on each. A refused attachment to one broker leaves the other working. Neither the broker nor the Backend copies a message from one broker to another.

During a device's switch a Backend sees:

1. **Online on both, briefly or for long.** After a deliberate device close the old broker keeps the retained `online:true` indefinitely; after a link drop it keeps it until the will, 30 s later. The Backend counts the device online on the one broker with the latest live status and infers it offline on the other. A late `online:false` from the old broker never overrides the new `online:true`.
   **Three states.** A device is online, unknown or offline. Unknown is a device seen only through a retained `online:true` (after a Backend restart or a fresh subscription): it shows as unknown, not offline, for at most 2 x 300 s from the Backend's receipt of the retained copy, long enough for a connected device's next live republish, and then offline. A device with no status at all is offline. A Backend that subscribes and receives no retained status for a device treats it as offline at once, without waiting the 300 s: a device publishes its retained status on every connect, so no status means it has not connected since the broker started. A request is published only to an online device; offline and unknown are both refused, with different reasons (`no_online_broker`, `presence_unknown`).
   **Offline is inferred, not read from age.** A retained copy carries no age, so the Backend times staleness from its own receipt of the last live republish on a continuous subscription. A device is offline when the Backend received `{"online":false}`, when it has had no live status for more than 2 x 300 s (the republish period with a margin for a slow loop pass or a reconnect), or when it is confirmed online on another broker later. A retained `online:true` handed over on (re)subscribe is never a fresh sighting: the device is not counted online, and no request goes to it, until a live status arrives (at most 300 s for a connected device). A Connector's explicit offline is read at once.
2. **Duplicates.** The same envelope may arrive on both brokers, or twice on one (a QoS 1 redelivery from a Connector, or a retry). The Backend counts an envelope once, by (device, stream, epoch, seq) for an event and (device, request id) for an answer, whichever broker delivered it. A new epoch with the same seq is a new envelope.
3. **Commands.** A request goes to exactly one broker: where the device is online; when it is online on both, the one whose online status arrived last; when on neither, nowhere. The Backend never publishes the same request again by itself, on either broker. A request published to a broker the device had just left is uncertain, and only a person or a caller's explicit retry sends it again, with the same request id, to the one broker chosen again by the same rule.
4. **No radio side effect.** A switch never causes a transmission. A request is a signed command to the device, which reports one result for one execution.

A broker restart closes every connection without publishing wills and drops retained messages and subscriptions. Clients reconnect and resubscribe; a device republishes its retained status on every connect, so the broker needs no stored state.

## Cases and the fake harness

`broker-reference.mjs` is a fake broker, a fake device and a fake Backend, in memory and deterministic. `validate-broker.mjs` replays every case against it. A future implementation replays the same case files through its own adapter: the verbs a case uses (`connect`, `subscribe`, `publish`, `disconnect`, `expire`, `restart`, `sessions` for one broker; `backend_attach`, `device_connect`, `device_vanish`, `device_disconnect`, `device_emit`, `device_respond`, `broker_expire`, `broker_restart`, `tap_attach`, `backend_send`, `check` for two brokers) and the keys an expectation reads are defined by what the fake does, and the expectations are the contract.

An expectation lists only what it asserts; arrays and scalars must match exactly and an empty object means empty. `inbox` lists, per client, the topics delivered to that client during the step. The `tap` login subscribes to everything so that a denied publish can be shown to have reached nobody; it is part of the harness, not a role.

The validator refuses a case that could pass without proving anything: a step that asserts nothing; a denied publish with no connected, subscribed witness that would have received it; a case citing no rule or a rule that does not exist. Every rule must be cited by a case, and every ACL entry of both roles must be shown allowed by a delivery or a grant.

## Open items

Left for a decision, listed in `profile.json`:

- The Backend role's ACL is derived; confirm it against the Backend that will run it.
- The values of the per-client limits (connections, subscriptions, message rate). The payload floor of 1600 bytes is the device's whole MQTT packet buffer (header, topic and payload); the largest payload it sends is 1536 bytes (resp) and the largest packet it receives on req is 1600 bytes. The Connector's serial console-line limit is unrelated.
- The WebSocket path, and whether the secure WebSocket listener shares a host name and port with the Proxy's HTTPS routes.
- How a deployment obtains the broker certificate.
- The opt-in public profile, with its abuse, size and connection limits, is not specified.
- To verify against a running broker, and not asserted by any case: that a will outside the login's ACL refuses the connection (rule `will-acl`), that an oversized publish closes the connection (rule `payload-limit`), whether a denied QoS 1 publish is acknowledged, and the order of the old connection's will against the new session on a takeover. No broker was available to run them here.
- A Backend that subscribes waits up to 300 s for a connected device's next live status before it counts it online.
