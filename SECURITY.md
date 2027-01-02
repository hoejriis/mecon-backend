# Security policy

## Reporting a vulnerability

Report a vulnerability privately through GitHub private vulnerability reporting: <https://github.com/hoejriis/mecon-backend/security/advisories/new>. Please do not open a public issue or pull request for a security problem, and do not publish one before the maintainers can act. No acknowledgement, fix time or credit is promised.

A report should say what is affected (component, version or commit), how to reproduce it, and what an attacker could gain. A proof of concept helps, but please do not test against systems you do not own.

## Scope

In scope: the code in this repository. That covers the Reader, its API facade and the core, the Connector, the capture, processing and coverage components, the published contracts, and the deployment files in `deploy/`.

Out of scope:

- vulnerabilities in third-party dependencies with no demonstrated impact on this project (please report those upstream);
- device firmware, which has its own repository;
- findings that need physical access to an unlocked device, or social engineering;
- denial of service by volume alone.

## Supported versions

Fixes go into the latest release. Older releases are not patched.

The project's security design is described in [docs/SECURITY_AND_PRIVACY.md](docs/SECURITY_AND_PRIVACY.md).
