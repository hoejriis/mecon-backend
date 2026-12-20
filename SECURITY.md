# Security policy

## Reporting a vulnerability

There is no public reporting channel for now. The project's forge (git.deimos.dk) is closed to outside accounts, so there is no private report form, advisory feature or public issue tracker a reporter can use, and no mailbox is published here. Please do not open a public issue or pull request for a security problem, and do not publish one before the maintainers can act. A channel will be named in this file when one exists; until then no acknowledgement, fix time or credit is promised.

A report should say what is affected (component, version or commit), how to reproduce it, and what an attacker could gain. A proof of concept helps, but please do not test against systems you do not own.

## Scope

In scope: the code in this repository. That covers the Reader and its backend, the Connector, the capture and processing components, the published contracts, and the deployment files in `deploy/`.

Out of scope:

- vulnerabilities in third-party dependencies with no demonstrated impact on this project (please report those upstream);
- device firmware, which has its own repository;
- findings that need physical access to an unlocked device, or social engineering;
- denial of service by volume alone.

## Supported versions

Fixes go into the latest release. Older releases are not patched.

The project's security design is described in [docs/SECURITY_AND_PRIVACY.md](docs/SECURITY_AND_PRIVACY.md).
