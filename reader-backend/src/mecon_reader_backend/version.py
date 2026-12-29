"""Which build answers: ``GET /version`` (Issue #445). The image build sets ``MECON_BUILD_VERSION``,
``MECON_BUILD_COMMIT`` and ``MECON_BUILD_AT`` (UTC); the values are read once, at start. The names are prefixed so that a
deployment's own ``VERSION`` does not replace them. A run from source has none of them and says so with ``null``."""
from __future__ import annotations

import os
from collections.abc import Mapping

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

SERVICE = "mecon-reader-facade"


def build_info(env: Mapping[str, str] | None = None) -> dict[str, str | None]:
    """``{service, version, commit, built_at}``: the only members, and nothing else of the environment."""
    env = os.environ if env is None else env

    def known(name: str, absent: str) -> str | None:
        value = env.get(name, "").strip()
        return None if value in ("", absent) else value

    return {"service": SERVICE, "version": known("MECON_BUILD_VERSION", "dev"),
            "commit": known("MECON_BUILD_COMMIT", "unknown"), "built_at": known("MECON_BUILD_AT", "unknown")}


def version_route(info: dict[str, str | None]) -> Route:
    """Unauthenticated: it names the build and nothing of the deployment."""
    async def version(request: Request) -> JSONResponse:
        return JSONResponse(info, headers={"Cache-Control": "no-store"})

    return Route("/version", version, methods=["GET"])
