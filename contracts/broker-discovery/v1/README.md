# Broker discovery and failover contract v1 (draft)

The versioned interface for how a device (ESP32 Wi-Fi builds; nRF52 builds and USB or BLE Companions reach a broker only through a Connector), or a transparent Connector bridging one device, discovers the brokers it may use, decides to trust one, chooses the one it holds a session with, and moves between them; and what a Backend sees when it does. Version `1.0.0-draft.1`.

**Draft, interface only; target, not built.** No implementation of discovery, trust or this failover exists in this repository, and nothing here changes a firmware wire contract. The firmware is described as its owner reports it, in [Firmware status](#firmware-status): what exists, what exists in a different shape, and what is missing. The cases are synthetic and run against a fake selector, fake brokers, a fake device and a fake Backend, never a real one. Every name, address, certificate and Deployment hint in the fixtures is made up.

It builds on the [broker contract](../../broker/v1/README.md) and adds nothing to it: one active connection per device; a device closes deliberately with a plain DISCONNECT and no will, a Connector publishes offline and then disconnects, a dropped link ends in the will after 1.5 keepalive intervals; a Backend infers presence from live status. The cases replay those rules through a switch, using the same fake broker, device and Backend as the broker contract. The Proxy of the [Proxy contract](../../proxy/v1/README.md) is the usual host of the secondary broker; nothing here uses its HTTPS tunnel.

| File | What it is |
| --- | --- |
| `profile.json` | The contract: the firmware facts it rests on, discovery records, trust, choice, switching parameters, what the Connector does today, firmware dependencies, the numbered rules the cases exercise, and the open items. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `fixtures/world.json` | The made-up world: two clients, three brokers, certificates described by issuer, names and validity, and the endpoints a LAN address leads to, including rogue ones. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/discovery.json` | 5 cases: the advertisement filter, the name that is not trusted, expiry and goodbye, a flood. |
| `cases/trust.json` | 13 cases: refused certificates with their controls, no trust on first use, signed anchor updates, CA rotation (ordered, misordered, missed, full set), the Internet brokers, a clock never set. |
| `cases/selection.json` | 5 cases: no LAN profile, LAN first, secondary, nothing reachable, equal candidates. |
| `cases/switching.json` | 10 cases: failover and recovery, hold-down, a failed probe, break before make, flapping, restarts (failing over, retrying in place), stability. |
| `cases/safety.json` | 3 cases: identity kept, no resend, no radio transmission. |
| `cases/backend-view.json` | 5 cases: what a Backend attached to every broker sees of a switch. |

41 cases in all.

## What a client does

1. **Discovery.** Only a client with a provisioned LAN profile browses. It reads DNS-SD records of the service type `_secure-mqtt._tcp`, which already means TLS, on its link; `_mqtt._tcp` is never contacted. A candidate needs the SRV port, an address and the TXT key `site`, the 16 hex digit Deployment id. An optional `v` is checked when present. Anything else is ignored with a reason: another service type, another version, another site, a bad port, an address that is not IPv4 private (10/8, 172.16/12, 192.168/16), IPv6 unique local (fc00::/7) or IPv6 link-local (fe80::/10). Loopback, unspecified, multicast and carrier-grade NAT (100.64/10, an open item) addresses are ignored. The instance name and SRV host name carry no meaning. `site` is a filter and grants nothing. A candidate lives for its TTL, a goodbye removes it, and neither that nor a responder vanishing from a browse closes a working connection. At most six candidates are kept. Discovery gives an address and a port and nothing else: no credential, anchor, topic root or role.
2. **Trust.** The LAN profile is a set of discovery profiles of one site, one anchor of the home Deployment's certificate authority each (at most six), with the broker name to verify and a login. The certificate must chain to an anchor (a self-signed certificate that is not an anchor has no chain), must carry the provisioned name among its subject alternative names (not the advertised name; the home broker certificate always carries that name), and must be in date, except that a client whose clock was never set skips only the date check. A refusal ends the attempt before any credential is sent, never falls back to plain or unverified TLS, and cools the candidate down. There is no trust on first use. The Internet brokers are verified the same way against their own anchors and names.
3. **Choice.** The active broker is the first that is reachable and verified in the order: verified LAN candidate, configured primary, configured secondary (the last two from the signed broker roles). One session at any instant. The client id is the login name; a device's login is provisioned as `mecon-<node8>`, the firmware's own client id.
4. **Switching.** Failover has no hysteresis: a lost or failed broker is replaced at once by the next in order whose cool-down has passed. Failback has: a better broker is tried only after a hold-down since the current connection began, either by a probe (reachability and certificate, no credential, no MQTT session) or by break before make (close cleanly, try the better broker, and on failure it cools down and the next connects: one interruption per hold-down). The interval between failbacks to a repeatedly failing broker grows, bounded, whichever timer grows. A client cannot tell a broker restart from a link drop: both are a loss, and failing over at once or retrying in place first are both conforming. Among equal LAN candidates the client stays on the one it uses.
5. **Safety.** A switch keeps the device id, topic root, signing identity, epoch and sequence numbers. A publish not acknowledged at the switch is counted uncertain and never published again. A switch causes no radio transmission, and a request that was executed is not executed again.

## Anchors and rotation

The anchors of a site are its discovery profiles, one anchor each, held on the client (up to six). They change only by a signed management update: a valid signature of the Deployment's management authority and a counter higher than the last accepted; a bad signature or a replayed update is refused and changes nothing. The signature authorises the change, the connection that carries it does not, and nothing on the LAN changes it. An update never changes the profile in use (the firmware lets only the cable do that), and never leaves the site with none. A rotation adds the new profile as a second profile of the same site, moves the broker certificate, and removes the old profile last; the selector orders the two. With all six held, one signed update replaces the anchor of one profile atomically. A client that missed the new profile refuses the LAN broker, stays on its primary or secondary, receives the profile there and returns to the LAN broker after the hold-down. A rotation in the wrong order, the old profile removed before the new one is added, is safe the same way. No client's reachability or management depends on its LAN anchors. How the Internet brokers' own anchors rotate, without the LAN broker, is an open item.

## What a Backend sees

Exactly the broker contract's view, which the cases check through a switch with a Backend attached to the LAN broker and both Internet brokers: online on the broker with the latest live status; after a device's deliberate close the old broker keeps a retained `online:true` and the Backend infers it offline; a Connector's explicit offline is read at once; after a link drop the old broker publishes the will 30 s later; an envelope seen on both brokers counts once and the same sequence number under a new epoch is new; a request goes to one broker, is never published again by the Backend itself, and an explicit retry with the same id goes to the one broker chosen again. The Backend never needs to know why the client moved.

## The Connector today

Read from this repository's Connector (`connector/README.md` and `connector/src/mecon_connector`); the full list is `connector_today` in `profile.json`.

- **Already as the contract has it:** a configured, ordered list of one to six brokers; TLS with host name verification against the configured host and a per-broker CA file, never plain; failover to the next broker on the first lost or failed attempt; backoff 1 s to 60 s with jitter and a 60 s to 1 h cool-down after a refused login or certificate; a 30 s stability time; a 60 s hold-down before a return; the explicit offline and disconnect at a switch; an unacknowledged publish counted uncertain and never resent; downlink never replayed after a reconnect.
- **Client id:** the Connector's client id is its configured `mqtt.client_id`, provisioned from its broker login and never generated, so it already equals its login, as the broker contract requires.
- **Lacks:** discovery (a LAN broker is a fixed entry in the list); a provisioned trust-set update (a rotation is an operator's file change, and whether its CA file accepts two anchors is to verify); the growth of the failback hold-down (its network backoff is capped at 60 s, so a flapping better broker draws a switch about every hold-down plus 60 s, without decay).
- **Conflicts:** the Connector probes a better broker with a full MQTT connection under the client id `<client_id>-probe`. The broker contract refuses any client id that is not the login name, so a broker that follows it refuses every probe and the Connector never fails back. A probe is optional in the contract; where a Connector probes it must be a TLS handshake with verification and nothing more.

## Firmware status

Scope: ESP32 Wi-Fi builds. nRF52 builds and USB or BLE Companions reach a broker only through a Connector. This is the firmware as its owner reports it, read against the public firmware's sources and documentation. Each row says what exists, what exists in a different shape, and what is missing. The missing items are P4 firmware work, for the firmware owner to file once the contract settles; none is filed or assumed built here. The full text is `firmware_dependencies` in `profile.json`.

| Topic | Exists | Exists in a different shape | Missing |
| --- | --- | --- | --- |
| `fw-browse` Browse | DNS-SD browse of _secure-mqtt._tcp (plus _mqtt._tcp, recorded and never contacted) with TXT site (1 to 23 characters) matched to the profile's site; up to 6 candidates; browses while not on the best profile, at link-up and then every 60 s, abandoned after 10 s. Verified only in the simulator, never run on a real ESP32. | The contract carries the 16 hex digit Deployment id in site and checks an optional v=1 when present; the firmware matches any site string. | The IPv4 private, IPv6 unique-local and link-local address filter. |
| `fw-vanish` Responder vanishes | The session ends when its responder vanishes from a browse. | none | Keep the session when its responder vanishes (the contract's disc-ttl rule). The firmware owner prefers this. |
| `fw-lan-profile` LAN profile and trust set | Discovery profiles: one anchor (one DER certificate of at most 1,440 bytes) per profile, six profiles, per-profile user and password. | The contract's trust set is the set of discovery profiles of one site, one anchor each; rotation uses two profiles of the same site, ordered by the selector; full means six profiles. | none |
| `fw-verify-name` Name verification | A discovery profile checks the chain only and sends no server name. | none | A provisioned name, sent as the server name and checked against the certificate's subject alternative names (feasible and small). |
| `fw-anchor-update` Anchor update | mqtt.profile.anchor: a whole CA, or ca_begin, ca_add and ca_end, or a fingerprint; signed on an enrolled device; only the cable may change the profile in use. | The contract's atomic replace is the overwrite of the anchor of a profile that is not in use. | Never zero profiles for the site (a clear is allowed today); a read of the anchor identity (SHA-256). To confirm: whether the signed envelope's replay protection gives replayed_update. |
| `fw-time` Time | A device whose clock was never set skips only the date check; chain, signatures and name are still checked. The contract adopts this as its rule. | none | none |
| `fw-selector` Selector | Order local, then primary, then secondary, from the signed broker_roles. Failover is immediate. Cool-downs: connect 15 s doubling to 5 min, login 2 min to 1 h, certificate 5 min to 1 h. Stable 30 s, drop retry 5 s, hold-down 60 s, at most one return per hold-down. Growth shows as a profile cool-down that doubles when a session dies young. | The contract states bounds and growth, not these timers, so the firmware and the Connector both conform. | none |
| `fw-probe` Probe | None: a concurrent TLS probe is not feasible (the largest free heap block is 22 to 31 KB under TLS). | Break before make is conforming: after the hold-down close cleanly, try the better broker, and on failure it cools down and the next available connects. | none |
| `fw-no-resend` No resend | True by construction: QoS 0 and no outbound queue, so nothing is resent and every device publish is uncertain. | none | To verify in a simulator case, not asserted: the request id cache lives in the device interface and should survive a switch. |
| `fw-broker-login` Login per broker | Per-profile user and password, one device id and one signing identity. The client id is mecon-<node8>. | The broker contract requires client id equal to login name; devices are provisioned with the login name mecon-<node8>. | none |
| `fw-restart` Broker restart | Retries the same profile in place after 5 s when the session was at least 30 s old. | The Connector fails over at once; the rule allows either. | none |
| `fw-flood` Candidate flood | Keeps the first 6 candidates per browse; a candidate whose certificate is refused cools down on its own. | none | none |
| `fw-equal-candidates` Equal LAN candidates | Does not switch between equal candidates. | none | none |

The client id is the one place the broker contract was adjusted rather than the firmware: the firmware's client id is `mecon-<node8>`, and device logins are provisioned with that login name so that client id equals login. No firmware wire change.

## Cases and the fake harness

`broker-discovery-reference.mjs` is a fake selector (the advertisement filter, the certificate check, the order, delays, hold-down and failback), driving the fake device and fake brokers of `broker-reference.mjs`. `validate-broker-discovery.mjs` replays every case against it, one second per tick, with no jitter. A future implementation replays the same case files through its own adapter: the verbs a case uses are `advertise`, `withdraw`, `net` (an endpoint becomes unreachable or reachable), `flap`, `swap_cert`, `advance`, `broker_restart`, `backend_attach`, `device_emit`, `device_ack`, `backend_send`, `provision_trust` and `check`, and the keys an expectation reads are defined by what the fake does; the expectations are the contract.

An expectation lists only what it asserts; arrays and scalars must match exactly and an empty object means empty.

The validator refuses a case that could pass without proving anything: a step that asserts nothing; a case that does not end on an assertion; a certificate refusal that does not also assert that no credential was sent; a refusal of a real broker with no later step that shows the same endpoint active once its certificate is right (a control); a case citing no rule or a rule that does not exist. Every rule must be cited by a case and every ignore reason, certificate refusal, management refusal and switch kind of the profile must be asserted.

The mutation check (`scripts/mutation-broker-discovery.mjs`) breaks each rule of the fake once, and each check of the validator once, and requires a test to fail for every one.

## Open items

Left for a decision, listed in `profile.json`:

- The firmware's TXT matching accepts any `site` string of 1 to 23 characters; the contract fixes 16 hex digits. Whether to keep the optional `v` key is open.
- The numeric parameters: backoff and cool-down bounds, stability time, hold-down, the failback growth bound, the jitter range. The reference values equal the Connector's where it has one; the firmware's own timers conform to the bounds-and-growth rules.
- The name form of the LAN broker and how a home Deployment's certificate authority issues it.
- Candidates under a flood: the firmware keeps the first six per browse and a candidate whose certificate is refused cools down on its own, which satisfies that a flood never costs a client its Internet brokers. Whether a legitimate candidate arriving after six others is kept out is not decided.
- How a Backend learns that every client holds the new profile before the old one is removed.
- How the Internet brokers' own anchors rotate without depending on the LAN broker.
- Whether a home Deployment's broker certificate may come from a public authority.
- Whether 100.64.0.0/10 (carrier-grade NAT) is an acceptable address for a LAN candidate.
- To verify, and asserted by no case: the behaviour of any multicast DNS library, the TLS stack points under `trust.to_verify` (including an anchor presented as the broker's own certificate), whether the signed envelope's replay protection gives the counter rule, the time a client takes to notice a dropped link, and that the request id cache survives a switch.
