"""The identity-custody contract's ``use`` and ``end`` cases (contracts/identity-custody/v1/cases), read in place and
replayed against this core's custody, over the adapter of ``test_custody_cases.py``. The other steps map as follows:

- ``use``: the port's ``decrypt`` (of a packet a made-up peer sealed to the identity) or ``encrypt``, with the identity
  of the device's last assignment; ``send`` and ``transmit``: an attempt that keeps that identity, built by the port at
  its transmission (the core has no send attempts yet).
- ``end``: the capability resolver decides whether ``by`` may (``device.change``), then the assignment ends through the
  core's own code (``custody_use_helpers.end``). ``status`` with an ``actor`` asks the resolver too.

Where the core differs from the reference model, each difference is named here:

- There is no federation: ``sync`` does nothing, ``copy_sealed`` and ``custodian_count`` above 1 are left out, and a
  step on ``peer-b`` runs on this peer, the only one. Use-04's ``peer-b``, which loses its KEK, is this peer too: its
  KEK file is put back for the next step on ``peer-a``.
- ``end-03``'s revocation is by an Instance Admin; the core's device management gives it to a Fleet Owner only, so the
  fleet's owner makes it.
- A removed device is in no answer of the core's device management, so the status view after ``end-02``'s removal is
  read from custody itself, not through the resolver.
"""
from __future__ import annotations

import json
import pathlib

import pytest

import schema_check as sc
from custody_export_helpers import make_export_world
from custody_helpers import T0, session_for
from custody_use_helpers import Peer, end
from devices_helpers import account, member, tx
from mecon_core import access
from mecon_core.custody import api as custody_api
from mecon_core.custody.keys import unb64u
from mecon_core.devices import api as devices_api
from test_custody_cases import Replay, contains, trim

CASES = [c for group in ("use", "end")
         for c in json.loads((pathlib.Path(sc.DIR) / f"cases/{group}.json").read_text("utf-8"))["cases"]]
DAY_ONE = 1_767_225_600  # 2026-01-01T00:00:00Z, the reference's first day


class UseReplay(Replay):
    def __init__(self, w):
        super().__init__(w)
        self.port, self.peer, self.now = custody_api.UsePort(w.custody), Peer(), DAY_ONE
        self.identity: dict[str, str] = {}
        self.attempts: dict[str, tuple] = {}
        self.lost_kek: bytes | None = None

    def user(self, name):
        if name == "usr_admin" and name not in self.users:
            self.users[name] = account(self.w.conn, name, admin=True)
            member(self.w.conn, self.w.fleet, self.users[name])
        return super().user(name)

    def assign(self, s):
        if not s.get("may_send", True):
            job = self.w.job
            self.w.job = lambda c: job(c, may_send=False)
        out = super().assign(s)
        self.identity[s["device"]] = out["identity_id"]
        return out

    def allowed(self, who, capability, device_id):
        s = session_for(self.w.conn, who)
        try:
            access.authorize(self.w.conn, access.CallerRef(s["user_id"], s["session_ref"]), capability, device_id,
                             now=T0)
        except access.Refused as e:
            return e.reason
        return None

    def _call(self, identity_id, use, user):
        public = unb64u(self.w.custody.record(self.w.conn, identity_id)["identity_public_key"])
        if use == "decrypt":
            sealed = self.peer.seal(public, b"a message")
            out = tx(self.w.conn, self.port.decrypt, identity_id, user, self.peer.public, sealed, self.now)
            if isinstance(out, custody_api.Plaintext):
                assert out.data.startswith(b"a message")
        else:
            out = tx(self.w.conn, self.port.encrypt, identity_id, user, self.peer.public, b"a reply", self.now)
            if isinstance(out, custody_api.Sealed):
                assert self.peer.open(public, out.data).startswith(b"a reply")
        if isinstance(out, custody_api.UseRefused):
            assert sc.valid({"kind": "custody_refusal", "code": out.code}, sc.load("custody.schema.json"))
            return {"refused": out.code}
        assert out is not None
        return {"ok": True}

    def use(self, s):
        return self._call(self.identity[s["device"]], s["use"], self.user(s["user"]))

    def counts(self, s):
        return self.w.custody.use_counts(self.w.conn, self.identity[s["device"]])

    def tick(self, s):
        self.now += s["seconds"]
        return {}

    def sync(self, s):
        return {}

    def send(self, s):
        attempt = f"att-{len(self.attempts) + 1}"
        self.attempts[attempt] = (self.identity[s["device"]], self.user(s["user"]))
        return {"attempt_id": attempt, "state": "queued"}

    def transmit(self, s):
        identity_id, user = self.attempts[self.real(s["attempt"])]
        out = self._call(identity_id, "send", user)
        return {**out, "sent": "ok" in out}

    def status(self, s):
        c = self.device(s["device"])
        if "actor" in s and devices_api.device_record(self.w.conn, c.device_id) is not None:
            why = self.allowed(self.user(s["actor"]), "custody.status", c.device_id)
            if why is not None:
                return {"refused": why}
        return super().status(s)

    def end(self, s):
        c, how, by = self.device(s["device"]), s["how"], s["by"]
        if how == "revoke" and by == "usr_admin":
            by = "usr_owner"
        if by != "system":
            why = self.allowed(self.user(by), "device.change", c.device_id)
            if why is not None:
                return {"refused": why}
        end(self.w.conn, how, c.device_id, self.w.owner)
        view = self.w.custody.status(self.w.conn, c.device_id).view
        return {"state": view["state"], "identity_id": view["identity_id"]}

    def kek_lost(self, s):
        self.lost_kek = (pathlib.Path(self.w.kek_dir) / "kek-1.key").read_bytes()
        return super().kek_lost(s)

    def kek_back(self):
        path = pathlib.Path(self.w.kek_dir) / "kek-1.key"
        path.touch(mode=0o600)
        path.write_bytes(self.lost_kek)
        self.lost_kek = None


@pytest.mark.parametrize("case", CASES, ids=[c["id"] for c in CASES])
def test_the_use_and_end_cases_pass_against_the_core(case, tmp_path):
    w = make_export_world(tmp_path)
    r = UseReplay(w)
    try:
        for raw in case["steps"]:
            step = trim(raw)
            do = step["do"]
            if r.lost_kek is not None and step.get("peer") == "peer-a":
                r.kek_back()
            answer = getattr(r, do)(step)
            if "as" in step:
                r.vars[step["as"]] = answer
            if do == "audit":
                for inc in step["includes"]:
                    want = r.real(inc)
                    assert any(contains(e, want) for e in answer["entries"]), (case["id"], want)
            elif "expect" in step:
                assert contains(answer, r.real(step["expect"])), (case["id"], do, answer, step["expect"])
    finally:
        w.conn.close()


def test_every_use_and_end_case_is_replayed():
    assert [c["id"] for c in CASES] == [f"use-0{n}" for n in range(1, 5)] + [f"end-0{n}" for n in range(1, 9)]
