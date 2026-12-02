# Broker contract v1 (draft)

The versioned interface of the MQTT broker: its topic and ACL tables per role, its transport and TLS requirements, the one-active-connection rules, and what a Backend that is attached to more than one broker sees when a device changes broker. Version `1.0.0-draft.1`.

**Draft, interface only.** No broker implementation exists in this repository. The device role restates the topic mapping the [USB Connector contract](../../connector/v1/README.md) already uses, so the existing firmware and Connector stay wire compatible and nothing in a firmware or Connector contract changes. The Backend role's ACL is derived from it and has not been checked against a running Backend or a running Mosquitto. The cases are synthetic and run against a fake broker, device and Backend, never a real one.

| File | What it is |
| --- | --- |
| `profile.json` | The contract: topics, role ACLs, ACL semantics, transports, TLS, connection and limit rules, restart behaviour, Backend attachment, configuration profiles, the numbered rules the cases exercise, and the open items. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `fixtures/world.json` | The made-up world the cases run in: three devices, their logins, three Backend logins and one harness-only `tap` login. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/acl.json` | 8 cases: what each role may publish and subscribe, and what a denial delivers. |
| `cases/connection.json` | 13 cases: transport, TLS, login, client id, takeover, wills, payload limit, restart. |
| `cases/backend-attach.json` | 10 cases: a Backend on two brokers, a device that changes broker, duplicates, presence, commands. |

31 cases in all, in a world of 3 devices, 3 Backend logins and 3 brokers (`b` for the single-broker cases, `cloud` and `proxy` for the attached ones). Every id, login and credential handle is made up; a credential handle names a credential the fake knows and is not a secret.

## Wire compatibility

Standard MQTT 3.1.1 and standard Mosquitto ACL semantics, unchanged. The broker never parses, signs, rewrites or decrypts a MECON payload and owns no identity. A payload is one signed envelope, as the device sent it or the Backend signed it.

## Topics and ACLs

`<device_id>` is the device's own 16-byte id as 32 lowercase hex digits. A login's ACL is exactly the lines below and nothing else.

| Topic | Published by | Subscribed by | QoS | Retained |
| --- | --- | --- | --- | --- |
| `mecon/<device_id>/resp` | device | Backend | 1 | no |
| `mecon/<device_id>/ev/<ev>` | device | Backend | 1 | no |
| `mecon/<device_id>/status` | device (and its last will) | Backend | 0 | yes, `{"online":true}` or `{"online":false}` |
| `mecon/<device_id>/req` | Backend | device | 0 | never published retained |

| Role | Publish | Subscribe |
| --- | --- | --- |
| Device, or a transparent Connector bridging one device (login `dev-<gateway_id>-g<generation>`, client id equal to the login) | own `resp`, own `status`, own `ev/+` | own `req` |
| Backend (one login per instance and broker) | `req` of the devices of its Deployment | `resp`, `status` and `ev/+` of those devices |

- A Backend's ACL is expanded to the device ids of its own Deployment. A broker that serves two Deployments carries no wildcard device level in either Backend's ACL, so neither can reach the other's devices.
- A denied publish is delivered to nobody. The broker may still acknowledge a QoS 1 publish, so an acknowledgement is never evidence of delivery. A denied subscribe is refused and nothing, retained or live, reaches it. A subscription filter is allowed only when every topic it could match is inside an ACL pattern.
- No role may reach `$SYS`, a wildcard device level, or another device.
- The `ev` name rule (`^[A-Za-z0-9_-]{1,32}$`) is kept by the sender and the receiving Backend: a level pattern cannot express it.

## Transports and TLS

| Transport | TLS | Where |
| --- | --- | --- |
| MQTT over TCP | required, port 8883 by default | every profile |
| MQTT over secure WebSocket (subprotocol `mqtt`) | required, port 443 by default | every profile |
| Plain TCP, plain WebSocket | none | only the closed test LAN profile (loopback or a closed test network) |

Secure WebSocket is application-equivalent to TLS over TCP: the same logins, topics, ACLs and limits. TLS 1.2 is the minimum. The broker refuses a lower version, and plain where the profile does not allow it, before it reads a credential. A client verifies the certificate and the host name and fails closed: no downgrade to plain, no unverified TLS.

## One active connection

- **Per login.** A second connection with the same client id takes over, standard MQTT: the broker closes the first and publishes its last will before it accepts the second. A client id other than the login name is refused.
- **Per device.** A device holds at most one broker connection at a time. Where it has two brokers it closes one before it uses the other. A device that leaves a broker on purpose publishes `{"online":false}` there first and disconnects cleanly, so no will follows. A device that vanishes leaves its session to the broker, which publishes the will when it expires the connection.
- Devices connect with a clean session; the broker keeps no queue for an absent device. A will outside the login's publish ACL refuses the connection.
- Which broker a device uses and when it moves (discovery, trust, ordering, hysteresis, failback) is not decided here. That is a device and Connector broker discovery and failover contract, to be published separately. This contract states only what a Backend sees.

## A Backend on more than one broker

A Backend attaches to every Internet broker configured for it at once, with its own login and subscriptions on each. A refused attachment to one broker leaves the other working. Neither the broker nor the Backend copies a message from one broker to another.

During a device's switch a Backend sees:

1. **Online from both, briefly.** The old broker may still hold the device's session (retained `online:true`) while the new broker reports it online. The device is online when any attached broker says so, and a late `online:false` from the old broker, published when the old session expires, never overrides the new `online:true`.
2. **Duplicates.** The same envelope may arrive on both brokers, or twice on one (QoS 1). The Backend counts an envelope once, by (device, stream, epoch, seq) for an event and (device, request id) for an answer, whichever broker delivered it. A new epoch with the same seq is a new envelope.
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
- The values of the per-client limits (connections, subscriptions, message rate) and the largest Companion message. The payload floor is 1600 bytes, the console-line limit.
- The WebSocket path, and whether the secure WebSocket listener shares a host name and port with the Proxy's HTTPS routes.
- How a deployment obtains the broker certificate.
- The opt-in public profile, with its abuse, size and connection limits, is not specified.
- Verification against a running Mosquitto of the denied-publish acknowledgement and the takeover will ordering stated above.
