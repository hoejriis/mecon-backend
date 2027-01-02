"""A fake SessionLookup over the in-memory world."""
from __future__ import annotations

import asyncio
import hmac
from typing import AsyncIterator, Union

from ..ports import Caller, Denied, Revocation, Subscribed
from .world import World, now


class FakeSessionLookup:
    def __init__(self, world: World):
        self.world = world
        self.unavailable = False  # tests flip this to model a lookup that cannot answer

    def capabilities(self, user) -> dict[str, str]:
        w = self.world
        return {"devices": "available", "messaging": "available",
                "send": "available" if w.switches.get("sending") == "on" else "unavailable",
                "events": "available",
                # a withheld grant is forbidden whether or not the world serves observations (session lookup draft 8)
                "observations": "forbidden" if user.observations == "forbidden"
                else user.observations if w.observes else "unavailable",
                # the session roles, only where the world says who holds them (a core that omits them is valid)
                **({"fleet": "available" if user.owns else "unavailable",
                    "admin": "available" if user.role == "instance_admin" else "unavailable"} if w.reports_roles else {}),
                # the chat send extensions, only where the world has region scopes (a core that omits it is valid)
                **({"send_extensions": "available"} if w.extensions else {}),
                # the contact and channel writes, only where the world serves them and the switch is on
                **({"contact_channel_writes": "available" if w.switches.get("contact_channel_writes", "on") == "on"
                    else "unavailable"} if w.writes else {}),
                # Web Push, only where the world serves it
                **({"web_push": "available" if w.switches.get("web_push", "on") == "on" else "unavailable"}
                   if w.push else {}),
                # native coverage credentials, only where the world serves them and the switch is on
                **({"coverage_sources": "available" if w.switches.get("coverage_sources", "on") == "on"
                    else "unavailable"} if w.coverage else {}),
                # native push tokens, only where the world serves them and the switch is on
                **({"push_native": "available" if w.switches.get("push_native", "on") == "on"
                    else "unavailable"} if w.native_push else {}),
                # reports, only where the world serves them and the switch is on
                **({"reports": "available" if w.switches.get("reports", "on") == "on"
                    else "unavailable"} if w.reporting else {}),
                # device assignment offers, only where the world serves them and the switch is on
                **({"assignment_offers": "available" if w.offers_on else "unavailable"} if w.offering else {})}

    async def resolve(self, credential: str, purpose: str, *, csrf_token: str | None = None,
                      origin: str | None = None, sec_fetch_site: str | None = None,
                      credential_kind: str = "cookie") -> Union[Caller, Denied]:
        if self.unavailable:
            return Denied("core_unavailable")
        if credential_kind == "agent_token":
            return self.resolve_agent_token(credential, purpose)
        if credential_kind != "cookie":
            return Denied("unknown")
        s = self.world.sessions.get(credential)
        if s is None:
            return Denied("unknown")
        if s.revoked:
            return Denied("revoked")
        if s.expires_at <= now():
            return Denied("expired")
        expected = self.world.csrf_for(s)
        if purpose == "write":
            # The core's rule: an allow-listed Origin (trailing "/" stripped) or Sec-Fetch-Site "same-origin".
            listed = origin is not None and origin.rstrip("/") in self.world.reader_origins
            if not (listed or sec_fetch_site == "same-origin"):
                return Denied("origin_rejected")
            if csrf_token is None or not hmac.compare_digest(csrf_token.encode(), expected.encode()):
                return Denied("csrf_failed")
            if s.exchanged and self.world.switches.get("endpoint_stale") == "on":
                return Denied("authorization_stale")  # session lookup draft 11: after the Origin and CSRF checks
        u = self.world.users[s.user]
        return Caller(session_ref=self.world.session_ref(s), user_id=u.id, display_name=u.display_name,
                      role="instance_admin" if u.role == "instance_admin" else "user", break_glass=False,
                      capabilities=self.capabilities(u), expires_at=s.expires_at,
                      csrf_token=expected if purpose == "session" else None, exchanged=s.exchanged)

    def resolve_agent_token(self, credential: str, purpose: str) -> Union[Caller, Denied]:
        """Session lookup draft 9: an agent token. Unknown, expired and revoked are one answer; no Origin, no CSRF."""
        t = self.world.agent_tokens.get(credential)
        if t is None or t.revoked or t.expires_at <= now():
            return Denied("unknown")
        if purpose == "write" and t.access != "write":
            return Denied("out_of_scope")
        u = self.world.users[t.user]
        caps = {name: (state if name in t.areas else "forbidden") for name, state in self.capabilities(u).items()}
        for name in ("devices", "messaging", "send", "events", "observations"):
            caps.setdefault(name, "forbidden")
        if "reports" in caps:  # a report is a person's own act (session lookup draft 12)
            caps["reports"] = "forbidden"
        if "push_native" in caps:  # a push token is bound to a session, which a token does not have (draft 13)
            caps["push_native"] = "forbidden"
        if "coverage_sources" in caps:  # the sources are read through the `observations` area (session lookup draft 10)
            caps["coverage_sources"] = self.capabilities(u)["coverage_sources"] if "observations" in t.areas else "forbidden"
        return Caller(session_ref=t.id, user_id=u.id, display_name=u.display_name,
                      role="instance_admin" if u.role == "instance_admin" else "user", break_glass=False,
                      capabilities=caps, expires_at=t.expires_at, credential="agent_token")

    async def revocations(self) -> AsyncIterator[Union[Subscribed, Revocation]]:
        q: asyncio.Queue = asyncio.Queue()
        self.world.revocation_queues.append(q)
        try:
            yield Subscribed()
            while True:
                yield await q.get()
        finally:
            self.world.revocation_queues.remove(q)
