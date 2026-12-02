# Broker discovery and failover contract v1 (draft)

The versioned interface for how a device, or a transparent Connector bridging one device, discovers the brokers it may use, decides to trust one, chooses the one it holds a session with, and moves between them; and what a Backend sees when it does. Version `1.0.0-draft.1`.

**Draft, interface only; target, not built.** No implementation of discovery, trust or this failover exists in this repository, and nothing here changes a firmware wire contract. Where the protocol needs something the firmware does not have today, it is named under [Firmware dependencies](#firmware-dependencies) and not assumed. The cases are synthetic and run against a fake selector, fake brokers, a fake device and a fake Backend, never a real one. Every name, address, certificate and Deployment hint in the fixtures is made up.

It builds on the [broker contract](../../broker/v1/README.md) and adds nothing to it: one active connection per device; a device closes deliberately with a plain DISCONNECT and no will, a Connector publishes offline and then disconnects, a dropped link ends in the will after 1.5 keepalive intervals; a Backend infers presence from live status. The cases replay those rules through a switch, using the same fake broker, device and Backend as the broker contract. The Proxy of the [Proxy contract](../../proxy/v1/README.md) is the usual host of the secondary broker; nothing here uses its HTTPS tunnel.

| File | What it is |
| --- | --- |
| `profile.json` | The contract: the firmware facts it rests on, discovery records, trust, choice, switching parameters, what the Connector does today, firmware dependencies, the numbered rules the cases exercise, and the open items. |
| `profile.schema.json` | JSON Schema for `profile.json`. |
| `fixtures/world.json` | The made-up world: two clients, three brokers, certificates described by issuer, names and validity, and the endpoints a LAN address leads to, including rogue ones. |
| `cases/cases.schema.json` | JSON Schema for the case files. |
| `cases/discovery.json` | 5 cases: the advertisement filter, the name that is not trusted, expiry and goodbye, a flood. |
| `cases/trust.json` | 10 cases: refused certificates with their controls, no trust on first use, anchor changes, CA rotation with and without a lockout, the Internet brokers. |
| `cases/selection.json` | 4 cases: no LAN profile, LAN first, secondary, nothing reachable. |
| `cases/switching.json` | 8 cases: failover and recovery, hold-down, a failed probe, flapping, restarts, stability. |
| `cases/safety.json` | 3 cases: identity kept, no resend, no radio transmission. |
| `cases/backend-view.json` | 5 cases: what a Backend attached to every broker sees of a switch. |

35 cases in all.

## What a client does

1. **Discovery.** Only a client with a provisioned LAN profile browses. It reads DNS-SD records of the service type `_mecon-broker._tcp` (a draft value) on its link. A candidate needs the SRV port, an address, and the TXT keys `v` (`1`), `dep` (a 16 hex digit Deployment hint) and `tls` (`1`). Anything else is ignored with a reason: another service, another version, no TLS, another Deployment, a bad port, an address that is not link-local or private. The instance name and SRV host name carry no meaning. `dep` is a filter and grants nothing. A candidate lives for its TTL, a goodbye removes it, and its expiry never closes a connection. At most four candidates are kept. Discovery gives an address and a port and nothing else: no credential, anchor, topic root or role.
2. **Trust.** The LAN profile is provisioned with one or two anchors of the home Deployment's certificate authority, the broker name to verify and a login. The certificate must chain to an anchor, must not be self-signed, must carry the provisioned name (not the advertised one), and must be in date where the client has a time it trusts. A refusal ends the attempt before any credential is sent, never falls back to plain or unverified TLS, and cools the candidate down for a time that grows. There is no trust on first use. The Internet brokers are verified the same way against their own anchors and names.
3. **Choice.** The active broker is the first that is reachable and verified in the order: verified LAN candidate, configured primary, configured secondary. One session at any instant.
4. **Switching.** Failover has no hysteresis: a lost or failed broker is replaced at once by the next in order whose cool-down has passed. Failback has: a better broker is tried only after a hold-down since the current connection began, by a probe (reachability and certificate, no credential, no MQTT session). A connection that ended before it was stable doubles the hold-down before the next failback to that broker, so a flapping broker draws failbacks that are never closer than the hold-down and grow further apart. A restart of the active broker is a loss.
5. **Safety.** A switch keeps the device id, topic root, signing identity, epoch and sequence numbers. A publish not acknowledged at the switch is counted uncertain and never published again. A switch causes no radio transmission, and a request that was executed is not executed again.

## Anchors and rotation

Anchors change only through the signed management path, over a connection the client already trusts; nothing on the LAN changes them. A client holds at most two, and an anchor change that would leave none is refused. A rotation adds the new anchor, moves the broker certificate, and removes the old anchor last. A client that missed the new anchor refuses the LAN broker, stays on its primary or secondary, receives the anchor there and returns to the LAN broker after the hold-down: no client's reachability depends on its LAN anchors.

## What a Backend sees

Exactly the broker contract's view, which the cases check through a switch with a Backend attached to the LAN broker and both Internet brokers: online on the broker with the latest live status; after a device's deliberate close the old broker keeps a retained `online:true` and the Backend infers it offline; a Connector's explicit offline is read at once; after a link drop the old broker publishes the will 30 s later; an envelope seen on both brokers counts once and the same sequence number under a new epoch is new; a request goes to one broker, is never published again by the Backend itself, and an explicit retry with the same id goes to the one broker chosen again. The Backend never needs to know why the client moved.

## The Connector today

Read from this repository's Connector (`connector/README.md` and `connector/src/mecon_connector`); the full list is `connector_today` in `profile.json`.

- **Already as the contract has it:** a configured, ordered list of one to six brokers; TLS with host name verification against the configured host and a per-broker CA file, never plain; failover to the next broker on the first lost or failed attempt; backoff 1 s to 60 s with jitter and a 60 s to 1 h cool-down after a refused login or certificate; a 30 s stability time; a 60 s hold-down before a return; the explicit offline and disconnect at a switch; an unacknowledged publish counted uncertain and never resent; downlink never replayed after a reconnect.
- **Lacks:** discovery (a LAN broker is a fixed entry in the list); a provisioned trust-set update (a rotation is an operator's file change, and whether its CA file accepts two anchors is to verify); the growth of the failback hold-down (its network backoff is capped at 60 s, so a flapping better broker draws a switch about every hold-down plus 60 s, without decay).
- **Conflicts:** the Connector probes a better broker with a full MQTT connection under the client id `<client_id>-probe`. The broker contract refuses any client id that is not the login name, so a broker that follows it refuses every probe and the Connector never fails back. The contract's probe is a TLS handshake with verification and nothing more.

## Firmware dependencies

Nothing here is assumed to exist in the firmware. Each is named for the firmware owner; the exact need and status are in `firmware_dependencies` of `profile.json`.

- `fw-browse`: DNS-SD browse with the record filter and a bounded candidate list.
- `fw-lan-profile`: a provisioned LAN profile with one or two anchors, the broker name to verify, the Deployment hint and a login.
- `fw-verify-name`: connect to an address while verifying a different provisioned name, and send it as the server name (to verify in the TLS stack).
- `fw-anchor-update`: a signed operation to add or remove an anchor under the rules above, and a signed read of the anchor set.
- `fw-time`: a time the device trusts for validity, and a stated behaviour without it.
- `fw-selector`: the order, failover, delays, hold-down, stability and failback growth, with values chosen by the firmware owner.
- `fw-probe`: a TLS-only probe, or a stated break-before-make fallback.
- `fw-no-resend`: unacknowledged publishes dropped at a switch, and the request id cache kept across a switch.
- `fw-broker-login`: a separate login per broker, with one device id and one signing identity.

## Cases and the fake harness

`broker-discovery-reference.mjs` is a fake selector (the advertisement filter, the certificate check, the order, delays, hold-down and failback), driving the fake device and fake brokers of `broker-reference.mjs`. `validate-broker-discovery.mjs` replays every case against it, one second per tick, with no jitter. A future implementation replays the same case files through its own adapter: the verbs a case uses are `advertise`, `withdraw`, `net` (an endpoint becomes unreachable or reachable), `flap`, `swap_cert`, `advance`, `broker_restart`, `backend_attach`, `device_emit`, `device_ack`, `backend_send`, `provision_trust` and `check`, and the keys an expectation reads are defined by what the fake does; the expectations are the contract.

An expectation lists only what it asserts; arrays and scalars must match exactly and an empty object means empty.

The validator refuses a case that could pass without proving anything: a step that asserts nothing; a case that does not end on an assertion; a certificate refusal that does not also assert that no credential was sent; a refusal of a real broker with no later step that shows the same endpoint active once its certificate is right (a control); a case citing no rule or a rule that does not exist. Every rule must be cited by a case and every ignore reason, certificate refusal, management refusal and switch kind of the profile must be asserted.

The mutation check (`scripts/mutation-broker-discovery.mjs`) breaks each rule of the fake once, and each check of the validator once, and requires a test to fail for every one.

## Open items

Left for a decision, listed in `profile.json`:

- The service type, the TXT keys and the length of `dep` are draft values, to agree with the firmware owner.
- The numeric parameters: backoff and cool-down bounds, stability time, hold-down, the failback cap, the candidate limit, the jitter range. The reference values equal the Connector's where it has one.
- The name form of the LAN broker and how a home Deployment's certificate authority issues it.
- Which of several verified LAN candidates a client prefers, and whether it prefers the one it is on.
- How candidates are kept under a flood. The reference ignores advertisements beyond the limit, so a flood can keep a legitimate candidate out; it never costs a client its Internet brokers.
- Certificate validity where the client has no trusted time.
- Whether a device that cannot probe may close its session and return to it on failure.
- Whether a restart of the active broker should first be retried in place; the Connector fails over at once and the rules follow it.
- How a Backend learns that every client holds the new anchor before the old one is removed.
- Whether a home Deployment's broker certificate may come from a public authority.
- To verify, and asserted by no case: the behaviour of any multicast DNS library, the TLS stack points under `trust.to_verify`, the time a client takes to notice a dropped link, and that the firmware publishes nothing extra on a switch.
