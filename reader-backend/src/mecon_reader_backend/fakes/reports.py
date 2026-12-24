"""Reports of the fake core (contracts/reader-core/v1, draft 19), as a mixin of `FakeReaderCore`.

The model follows the Reader API's cases: a report is of one message or one contact the caller can read, one per user and
target; a repeat answers the first report as it was made, and what the caller cannot read is the same 404 as what does not
exist. The fake stores a report in `World.abuse_reports` and nothing else: it moderates, forwards and notifies no one. The facade
decides none of it.
"""
from __future__ import annotations

import secrets
from typing import Any

from ..ports import Caller, CoreError, ReportResult
from .world import iso, now


class ReportsMixin:
    async def create_report(self, caller: Caller, request: dict[str, Any]) -> ReportResult:
        u = self._user(caller)
        w = self.world
        if not w.reports_on:
            raise CoreError("not_found")
        conv = w.conversation_for(u, request["conversation_id"])
        if conv is None:
            raise CoreError("not_found")
        if request["target"] == "message":
            target_id = request["message_id"]
            if not any(m.id == target_id and m.conv_key == conv.key for m in w.messages):
                raise CoreError("not_found")
        else:
            target_id = request["contact_id"]
            name = w.name_of("contacts", target_id)
            if name is None or name not in w.visible_contacts(u):
                raise CoreError("not_found")
        key = (u.name, request["target"], target_id)
        if key in w.abuse_reports:
            return ReportResult(answer=dict(w.abuse_reports[key]["answer"]), created=False)
        answer = {"report_id": "rpt_" + secrets.token_hex(8), "target": request["target"],
                  "conversation_id": request["conversation_id"], "reason": request["reason"],
                  "created_at": iso(now()), request["target"] + "_id": target_id}
        w.abuse_reports[key] = {"answer": answer, "note": request.get("note")}
        return ReportResult(answer=dict(answer), created=True)
