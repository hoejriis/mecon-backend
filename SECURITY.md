# Security policy

## Reporting a vulnerability

Please report security problems privately. Do not open a public issue or pull request for them.

Use GitHub's private reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Include what is affected (component, version or commit), how to reproduce it, and what an attacker could gain. A proof of concept helps, but please do not test against systems you do not own.

You will get an acknowledgement on the report. The fix is discussed there, and once it is released the advisory is published. Reporters are credited unless they ask not to be.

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
