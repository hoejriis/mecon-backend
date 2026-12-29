# mecon-core

The public Backend core: a Starlette and uvicorn process (Python 3.11 or later) made of ten modules, each with one public
interface. [The core's modules](docs/modules.md) says what each one holds and which contracts the core serves today.

**Status.** Implemented and tested in this repository's CI. It serves no production user and has not run a job on a real device; go-live is stated in the [repository README](../README.md#what-is-in-production-what-is-rehearsed-and-what-go-live-means). A rehearsal instance (test devices only, no host port or public route, no identity or broker-admin section, no device rows in its database, no job sent) runs on the production host; the deployment record has the evidence.

## Documents

A change to a module goes in that module's document, so two features in different modules do not touch the same file. Code comments
that name a section of this README mean the section listed here.

| Document | Sections |
|---|---|
| [The core's modules](docs/modules.md) | [Modules](docs/modules.md#modules) |
| [Storage and files](docs/storage.md) | [Storage](docs/storage.md#storage), [Migrations](docs/storage.md#migrations), [Integrity](docs/storage.md#integrity), [Backup](docs/storage.md#backup), [File modes](docs/storage.md#file-modes) |
| [Config, health and commands](docs/service.md) | [Config](docs/service.md#config), [Health](docs/service.md#health), [Commands](docs/service.md#commands) |
| [The identity module](docs/identity.md) | [Identity](docs/identity.md#identity), [Config](docs/identity.md#config), [Sign-in](docs/identity.md#sign-in), [Sessions and revocation](docs/identity.md#sessions-and-revocation), [Accounts](docs/identity.md#accounts), [Limits](docs/identity.md#limits), [Operator commands](docs/identity.md#operator-commands), [Native push tokens](docs/identity.md#native-push-tokens) |
| [Devices and access](docs/devices.md) | [Devices and access](docs/devices.md#devices-and-access), [Enrolment](docs/devices.md#enrolment), [Device reads](docs/devices.md#device-reads), [Broker administration](docs/devices.md#broker-administration), [The reader-core operations](docs/devices.md#the-reader-core-operations), [Operator commands](docs/devices.md#operator-commands) |
| [Capabilities and isolation](docs/access.md) | [The capability resolver](docs/access.md#the-capability-resolver), [Isolation and the route walker](docs/access.md#isolation-and-the-route-walker) |
| [Fleet reads](docs/fleets.md) | [Fleet reads](docs/fleets.md#fleet-reads) |
| [Access tokens](docs/tokens.md) | [Access tokens](docs/tokens.md#access-tokens) |
| [Coverage sources](docs/coverage-sources.md) | [Coverage sources](docs/coverage-sources.md#coverage-sources) |
| [Jobs](docs/jobs.md) | [Jobs](docs/jobs.md#jobs), [The ports from the devices module](docs/jobs.md#the-ports-from-the-devices-module), [The broker transport](docs/jobs.md#the-broker-transport), [The device-request signer](docs/jobs.md#the-device-request-signer), [Device dispatch](docs/jobs.md#device-dispatch) |
| [The federation module](docs/federation.md) | [The Deployment authority](docs/federation.md#the-deployment-authority), [Endpoint discovery](docs/federation.md#endpoint-discovery) |
| [Importing the Backend export](docs/backend-import.md) | [Importing the Backend export](docs/backend-import.md#importing-the-backend-export), [Mapping choices](docs/backend-import.md#mapping-choices) |
| [Identity custody](docs/custody.md) | [Identity custody](docs/custody.md#identity-custody), [The record, the copy and the key-encryption key](docs/custody.md#the-record-the-copy-and-the-key-encryption-key), [Accepting an export](docs/custody.md#accepting-an-export), [Importing identity secrets sealed to this core](docs/custody.md#importing-identity-secrets-sealed-to-this-core) |
| [Tests](docs/tests.md) | [Tests](docs/tests.md#tests) |

## Running it

A release `vX.Y.Z` publishes the image as `<forge registry>/hoejriis/mecon-core:X.Y.Z`, and each change on `main`
that touches the core's image publishes `mecon-core:main-<12-char commit>`. The `core-image` workflow builds it with
kaniko, without a Docker daemon, and prints the digest in its run summary. Pin the image by digest. To build it
yourself, run from the repository root:
`docker build -f core/Dockerfile --target runtime -t mecon-core .`

It needs a config file at `/etc/mecon-core/config.toml`, mounted read-only. Without one it refuses to start. It runs
as an unprivileged user, with the database files on a volume at `/data`, and works with a read-only root filesystem.
Its health check calls `/healthz` on port 8080. Publish the port with `-p <private-ip>:8080:8080`.
