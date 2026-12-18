"""The custody route, served when the app is given a ``Custody`` (``[custody]`` in the config):

    POST /custody/status/read      {caller, device_id}                           200 the status view

**readStatus** is a caller-scoped ``core_operation`` (capability ``custody.status``: the device's assigned user, a
Fleet Owner of its fleet, an Instance Admin). It answers the status view of the device's newest custody, which has no
field that can carry key material, or 404 ``not_found`` when the device has none. An agent token never reaches it.
"""
from __future__ import annotations

from starlette.routing import Route

from .. import access
from .service import Custody

STATUS_PATH = "/custody/status/read"
def routes(identity, custody: Custody) -> list[Route]:
    def status_request(b: object) -> dict:
        if (not isinstance(b, dict) or "caller" not in b or set(b) != {"caller", "device_id"}
                or not isinstance(b["device_id"], str) or not 1 <= len(b["device_id"]) <= 64):
            raise access.Malformed()
        return b

    async def status(allowed: access.Allowed, body: dict) -> tuple[int, dict]:
        out = await identity.read(lambda c: custody.status(c, body["device_id"]))
        if out is None:
            return 404, {"code": "not_found", "retryable": False}
        return 200, out.view

    return [access.core_operation(identity, STATUS_PATH, "readCustodyStatus", capability="custody.status",
                                  request=status_request, answer=status, resource=lambda b: b["device_id"])]
