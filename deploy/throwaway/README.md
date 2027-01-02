# The throwaway stack

A whole Deployment on one host for tests and journeys: core, Reader API facade, Reader, coverage service, MQTT broker
over TLS and one simulated device, built from this checkout, with made-up accounts. Never put a real person's data, a
real device or a public address on it.

## Bring it up, take it down

You need Docker with the compose plugin, `make` and bash.

```sh
make throwaway-up      # build, start, seed; writes deploy/throwaway/out/
make throwaway-down    # delete the containers, volumes, network, built images and deploy/throwaway/out/
```

`THROWAWAY_PORT=9443 make throwaway-up` uses another port than 8443. The port is part of the origin, so take the stack
down before changing it, and set the variable for every later command on that stack.

The images name the checkout: `GET /version` of the core, the facade and coverage (inside the stack) answers the commit,
the build time and `git describe` as the version, which ends in `-dirty` when a file differed from that commit. The
Reader's `/version.json` and the facade's health answer give the commit.

`throwaway-down` leaves what Docker keeps for any build: its build cache, and the public base images it pulled.

## What a test gets

`deploy/throwaway/out/.env` (mode 600, ignored by git) has one `NAME=value` a line:

| Name | What it is |
|---|---|
| `THROWAWAY_ORIGIN` | The Reader and its APIs, `https://localhost:8443` |
| `THROWAWAY_CA_FILE` | The CA to trust for that origin (`out/ca.pem`), made for this stack, valid 30 days |
| `THROWAWAY_SESSION_COOKIE` | The test user's session, as `name=value` for a `Cookie` header |
| `THROWAWAY_USER`, `THROWAWAY_USER_ID` | The test user: an owner of the fleet, and the holder of the device |
| `THROWAWAY_AGENT_TOKEN` | An agent token of the Instance Admin: read access to every area but `send` |
| `THROWAWAY_ADMIN`, `THROWAWAY_ADMIN_LINK` | The Instance Admin, the fleet's other owner, and its sign-in link |
| `THROWAWAY_FLEET_ID`, `THROWAWAY_DEVICE_ID`, `THROWAWAY_DEVICE_UID` | The fleet, and the device's id in the core and on the broker |

```sh
set -a; . deploy/throwaway/out/.env; set +a
curl --cacert "$THROWAWAY_CA_FILE" -b "$THROWAWAY_SESSION_COOKIE" "$THROWAWAY_ORIGIN/api/reader/v1/devices"
```

That list holds the devices assigned to the caller. The device is assigned to the test user, so the same request with
the agent token, or as the Instance Admin, answers 200 with no items: owning the fleet does not add its devices.

**In a browser**, open `THROWAWAY_ADMIN_LINK` within 15 minutes of the seed and confirm; it works once. The browser
warns about the certificate until it trusts `out/ca.pem`, and without that trust the Reader's service worker (offline
use) does not start. A new link, at any time:

```sh
docker compose -f deploy/throwaway/compose.yml exec core \
  python -m mecon_core recover admin@example.org --address admin@example.org --confirm admin@example.org
```

**The device** can be sent a job, stopped and started:

```sh
compose="docker compose -f deploy/throwaway/compose.yml"
$compose exec core python /throwaway/job.py "$THROWAWAY_DEVICE_ID" status.get
$compose stop device      # the core sees it offline
$compose start device
```

**Another agent token**: `$compose exec core python -m mecon_core token mint --account admin@example.org --area fleet
--access write`. The command is refused by any core that does not run with `MECON_TEST_STACK=1`, which only this stack
sets.

## How it is made

- `scripts/init.py` runs once, before anything else: a CA and the certificates, the broker's logins and rights, the
  core's keys and Deployment, every config file, the device's key. Each service mounts only its own directory.
- `scripts/seed.py` (from `scripts/seed_throwaway.sh` at the repository root) makes the accounts and the fleet with the
  core's commands, enrols the device through the core's routes, waits until the core sees it online, sends it a first
  job and mints the agent token. It fails if any of that does.
- `scripts/device.py` is the simulated device. It keeps the firmware's wire forms: it signs its enrolment and its
  answers with its own key, and answers only a request a manager of its Deployment signed for it, once.
- `core/tests/test_throwaway_stack.py` runs the same scripts against a real core and a real broker, without Docker.

## What it cannot show

- **No radio.** The simulated device refuses `message.send` and `packet.transmit`. Nothing here shows range, airtime,
  acknowledgements over the air or a repeater.
- **No real device.** It has no settings, contacts, storage or reboot: it answers `applied` to those jobs and changes
  nothing. The USB cable step of an enrolment is a file. It repeats its status every 10 seconds, firmware every 300.
- **No phone and no Bluetooth**, no installed app and no push notification.
- **No mail.** Sign-in is by printed link; the emailed link and code are not exercised.
- **No route creates a job for the device**, apart from its enrolment: this core runs without `[device_jobs]`. So
  `job.py` writes one to the core's job store.
- **The core has no broker administration here** (`[broker_admin]`): the device's broker login is made with the stack,
  not at its enrolment.
- **Coverage has no data.** The service runs on the core's Deployment and refuses what no registered source sent.
- **One host, one process of each, no public name**: nothing about scale, a reverse proxy, backups or upgrades.
