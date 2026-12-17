"""The app test endpoint (mecon_reader_backend.app_test): its sign-in rules, its operator commands and control socket,
its world, and the replay of its guarantees (scripts/app_test_replay.py) against it over HTTP."""
from __future__ import annotations

import asyncio
import contextlib
import copy
import io
import json
import logging
import os
import pathlib
import stat
import sys
import tempfile
import threading
from datetime import timedelta

import pytest

from mecon_reader_backend.app_test import ConfigError, Endpoint, SignInRules, WORLD_FILE, load_world
from mecon_reader_backend.app_test import control, endpoint as endpoint_mod
from mecon_reader_backend.fakes.world import now
from mecon_reader_backend.http_lookup import REVOCATION_REASONS
from mecon_reader_backend.ports import CoreError, Denied, Revocation

ROOT = pathlib.Path(__file__).resolve().parents[1]
ORIGIN = "https://app-test.example.org"
CLIENT = "192.0.2.1"


def run(coro):
    return asyncio.run(coro)


def make(**kw) -> Endpoint:
    opts = {"origin": ORIGIN, "approve_after_s": 0.05, "expire_after_s": 1.0, "login_lifetime_s": 60.0} | kw
    return Endpoint.build(load_world(None), **opts)


async def start(ep: Endpoint, email: str, origin: str = ORIGIN) -> str:
    return (await ep.core.start_login(email, origin=origin, sec_fetch_site=None, client_address=CLIENT))["request_id"]


async def poll(ep: Endpoint, rid: str):
    return await ep.core.poll_login(rid, client_address=CLIENT)


async def poll_until(ep: Endpoint, rid: str, state: str, bound_s: float = 3.0) -> list[str]:
    seen = []
    loop = asyncio.get_running_loop()
    deadline = loop.time() + bound_s
    while loop.time() < deadline:
        p = await poll(ep, rid)
        seen.append(p.state)
        if p.state == state:
            return seen
        await asyncio.sleep(0.05)
    raise AssertionError(f"never {state}: {seen[-3:]}")


# ---- the world ----

def test_world_is_synthetic_and_has_what_the_issue_lists():
    desc = load_world(None)
    users = desc["users"]
    assert all(u["email"].endswith("@example.org") for u in users.values())
    fleets = {u["fleet"] for u in users.values() if u["devices"]}
    assert fleets == {"north", "south"}  # one account in each of two fleets
    # one account none of whose identities a Companion carries: Dora reads the channels her Companion carries, never sends
    assert [n for n, u in users.items() if all(desc["identities"][i]["device"] is None for i in u["identities"])] == ["dora"]
    for name, u in users.items():
        msgs = [m for m in desc["messages"] if m["identity"] in u["identities"]]
        assert any("peer" in m for m in msgs) and any("channel" in m for m in msgs), name
        assert any(not m.get("read") for m in msgs), name
    private = [m for m in desc["messages"] if "only_reader" in m]
    assert len(private) == 1
    s = desc["sign_in"]
    assert s["expire"].endswith("@example.org") and s["delivered"]["address"].endswith("@example.org")
    assert set(s["auto_approve"]) == set(users)


def test_the_world_serves_the_writes_and_every_account_keeps_its_channels():
    """Issue #474: the session reports the writes available, one add-contact and one join-channel succeed, and the
    channels each account reads are those it read before the world served the writes."""
    async def go():
        ep = make()
        w = ep.world
        assert w.writes_on
        seen = {n: sorted(w.visible_channels(u)) for n, u in w.users.items()}
        assert seen == {"alice": ["north_ops", "public"], "carol": ["public", "south_ops"],
                        "dora": ["north_ops", "public"]}
        s = w.mint_session("alice")
        caller = await ep.lookup.resolve(s.credential, "read")
        assert caller.capabilities["contact_channel_writes"] == "available"
        me = w.ids[("identities", "alice_id")]
        fay = w.ids[("contacts", "fay")]
        res = await ep.core.add_contact(caller, "idk_app_test_474_a",
                                        {"identity_id": me, "source": {"kind": "contact", "contact_id": fay}})
        assert res.created and res.answer["contact"]["display_name"] == "Fay (synthetic)"
        social = w.ids[("channels", "north_social")]
        res = await ep.core.add_channel(caller, "idk_app_test_474_b",
                                        {"identity_id": me, "source": {"kind": "catalogue", "channel_id": social}})
        assert res.created and res.answer["channel"]["name"] == "Social (synthetic)"
        assert "north_social" in w.visible_channels(w.users["alice"])
    run(go())


def test_only_one_account_reads_the_private_message():
    async def go():
        ep = make()
        w = ep.world
        private = next(m for m in load_world(None)["messages"] if "only_reader" in m)
        readers = []
        for name in w.users:
            s = w.mint_session(name)
            caller = (await ep.lookup.resolve(s.credential, "read"))
            texts = []
            for conv in (await ep.core.list_conversations(caller, None, 50)).items:
                texts += [m["content"]["text"] for m in (await ep.core.list_messages(caller, conv["id"], None, 50)).items]
            if private["text"] in texts:
                readers.append(name)
        assert readers == [private["only_reader"]]
    run(go())


def test_carol_gets_send_options_to_erin_with_a_default_and_a_wider_scope():
    """The world serves the chat send extensions: two region scopes, one each fleet's default, the other wider."""
    async def go():
        ep = make()
        w = ep.world
        assert w.extensions
        s = w.mint_session("carol")
        caller = await ep.lookup.resolve(s.credential, "read")
        ident = w.ids[("identities", "carol_id")]
        erin = w.ids[("contacts", "erin")]
        opts = await ep.core.get_send_options(caller, ident, {"kind": "contact", "id": erin}, None)
        text = json.dumps(opts)
        assert "Local (synthetic)" in text and "Regional (synthetic)" in text
        assert "wider_than_default" in text
        assert opts["paths"]["direct"]["state"] != "not_permitted"
    run(go())


@pytest.mark.parametrize("mutate, message", [
    (lambda d: d.pop("sign_in"), "no sign_in"),
    (lambda d: d["sign_in"].update(auto_approve=["nobody"]), "auto_approve"),
    (lambda d: d["sign_in"].update(expire="alice@example.org"), "sign_in.expire"),
    (lambda d: d["sign_in"].update(expire="not-an-address"), "sign_in.expire"),
    (lambda d: d["sign_in"]["delivered"].update(address="carol@example.org"), "delivered.address"),
    (lambda d: d["sign_in"]["delivered"].update(address=d["sign_in"]["expire"]), "delivered.address"),
    (lambda d: d["sign_in"]["delivered"].update(account="nobody"), "delivered.account"),
])
def test_a_bad_sign_in_section_is_refused(mutate, message):
    desc = copy.deepcopy(load_world(None))
    mutate(desc)
    with pytest.raises(ConfigError, match=message):
        Endpoint.build(desc, origin=ORIGIN)


def test_bad_timings_are_refused():
    with pytest.raises(ConfigError):
        make(approve_after_s=-1)
    with pytest.raises(ConfigError):
        make(expire_after_s=0)
    with pytest.raises(ConfigError):
        make(login_lifetime_s=0)


# ---- sign-in rules ----

def test_a_world_account_is_approved_after_the_delay_then_delivered():
    async def go():
        ep = make(approve_after_s=0.3)
        rid = await start(ep, "Carol@Example.org")  # an address is matched without case
        assert (await poll(ep, rid)).state == "pending"
        await asyncio.sleep(0.1)
        assert (await poll(ep, rid)).state == "pending"  # not before the delay
        seen = await poll_until(ep, rid, "approved")
        assert "approved" not in seen[:-1]
        approved = ep.world.logins[rid]
        assert approved.user == "carol"
        assert (await poll(ep, rid)).state == "approved"  # no session until the code is typed in
        (code,) = ep.codes("carol@example.org")["codes"]
        assert ep.codes(rid) == {"codes": [code]}
        done = await ep.core.confirm_login(rid, code.lower(), client_address=CLIENT)
        assert ep.world.sessions[done.credential].user == "carol"
        assert (await poll(ep, rid)).state == "delivered"
        assert ep.codes("carol@example.org") == {"codes": []}  # a confirmed request has no code to read
    run(go())


def test_auto_approve_with_no_delay_approves_at_once():
    async def go():
        ep = make(approve_after_s=0)
        rid = await start(ep, "dora@example.org")
        p = await poll(ep, rid)
        assert p.state == "approved" and not p.credential
        (code,) = ep.codes(rid)["codes"]
        assert len(code) == 8
        done = await ep.core.confirm_login(rid, code, client_address=CLIENT)
        assert ep.world.sessions[done.credential].user == "dora"
    run(go())


def test_an_account_left_out_of_auto_approve_waits_for_the_operator():
    async def go():
        desc = load_world(None)
        desc["sign_in"]["auto_approve"] = ["alice"]
        ep = Endpoint.build(desc, origin=ORIGIN, approve_after_s=0.05)
        rid = await start(ep, "carol@example.org")
        await asyncio.sleep(0.2)
        assert (await poll(ep, rid)).state == "pending"
        answer = ep.approve("carol@example.org")
        assert answer == {"approved": 1, "codes": [ep.world.logins[rid].code]} and len(answer["codes"][0]) == 8
        assert (await poll(ep, rid)).state == "approved"
        done = await ep.core.confirm_login(rid, answer["codes"][0], client_address=CLIENT)
        assert ep.world.sessions[done.credential].user == "carol"
    run(go())


def test_the_expire_address_is_never_approved_and_expires_after_its_own_lifetime():
    async def go():
        ep = make(expire_after_s=0.6, login_lifetime_s=600)
        started = await ep.core.start_login("expire@example.org", origin=ORIGIN, sec_fetch_site=None,
                                            client_address=CLIENT)
        rid = started["request_id"]
        assert ep.world.logins[rid].user is None
        assert ep.world.logins[rid].expires_at <= now() + timedelta(seconds=2)
        assert started["expires_at"] == endpoint_mod.iso(ep.world.logins[rid].expires_at)
        with pytest.raises(ValueError, match="no account"):
            ep.approve(rid)
        seen = await poll_until(ep, rid, "expired")
        assert set(seen[:-1]) <= {"pending"}
    run(go())


def test_the_delivered_address_is_approved_at_once_as_its_account():
    async def go():
        ep = make(approve_after_s=10)
        rid = await start(ep, "delivered@example.org")
        assert ep.world.logins[rid].user == ep.rules.delivered_account
        for _ in range(2):
            p = await poll(ep, rid)
            assert p.state == "delivered" and not p.credential  # its code was typed in elsewhere
        with pytest.raises(CoreError) as e:
            await ep.core.confirm_login(rid, ep.world.logins[rid].code, client_address=CLIENT)
        assert e.value.code == "not_found"
        assert not ep.world.sessions
        with pytest.raises(ValueError):
            ep.codes(rid)
    run(go())


def test_an_unknown_address_reads_pending_then_expired():
    async def go():
        ep = make(login_lifetime_s=2.0, approve_after_s=0)
        rid = await start(ep, "nobody@example.org")
        assert (await poll(ep, rid)).state == "pending"
        with pytest.raises(ValueError):
            ep.approve("nobody@example.org")
        seen = await poll_until(ep, rid, "expired", bound_s=4.0)
        assert set(seen[:-1]) <= {"pending"}
    run(go())


def test_the_login_origin_rule_still_holds():
    async def go():
        ep = make()
        with pytest.raises(CoreError) as e:
            await start(ep, "alice@example.org", origin="https://foreign.example.org")
        assert e.value.code == "origin_rejected"
        assert not ep.core.timers
    run(go())


def test_expired_requests_are_pruned_and_held_requests_are_bounded(monkeypatch):
    async def go():
        ep = make(login_lifetime_s=1.0, approve_after_s=10)
        await start(ep, "nobody@example.org")
        await asyncio.sleep(1.1)
        await start(ep, "nobody@example.org")
        assert len(ep.world.logins) == 1
        monkeypatch.setattr(endpoint_mod, "MAX_LOGINS", 3)
        ep2 = make(approve_after_s=10)
        started = [await start(ep2, "nobody@example.org") for _ in range(5)]
        assert len(ep2.world.logins) == 3
        dropped = [rid for rid in started if rid not in ep2.world.logins]
        assert len(dropped) == 2
        for rid in dropped:  # a dropped request reads expired, never pending again
            assert (await poll(ep2, rid)).state == "expired"
        ep.core.cancel_timers()
        ep2.core.cancel_timers()
    run(go())


# ---- operator commands ----

def test_approve_by_request_id_and_refusals():
    async def go():
        ep = make(approve_after_s=10)
        rid = await start(ep, "alice@example.org")
        code = ep.world.logins[rid].code
        assert control.execute(ep, "approve", [rid]) == {"ok": True, "approved": 1, "codes": [code]}
        assert control.execute(ep, "code", [rid]) == {"ok": True, "codes": [code]}
        assert control.execute(ep, "code", ["alice@example.org"]) == {"ok": True, "codes": [code]}
        assert control.execute(ep, "code", ["carol@example.org"]) == {"ok": True, "codes": []}
        assert control.execute(ep, "code", ["x" * 24])["ok"] is False
        assert (await poll(ep, rid)).state == "approved"
        assert control.execute(ep, "approve", [rid])["ok"] is False  # no longer pending
        assert control.execute(ep, "approve", ["x" * 24])["ok"] is False
        assert control.execute(ep, "approve", ["nobody@example.org"]) == {"ok": False,
                                                                          "error": "no account has that address"}
        ep.core.cancel_timers()
    run(go())


def test_end_sessions_revokes_every_live_session_of_the_account_on_the_feed():
    async def go():
        ep = make()
        w = ep.world
        q: asyncio.Queue = asyncio.Queue()
        w.revocation_queues.append(q)
        a1, a2, c1 = w.mint_session("alice"), w.mint_session("alice"), w.mint_session("carol")
        assert control.execute(ep, "end-sessions", ["alice@example.org"]) == {"ok": True, "ended": 2}
        assert a1.revoked and a2.revoked and not c1.revoked
        items = [q.get_nowait(), q.get_nowait()]
        assert all(isinstance(i, Revocation) and i.reason in REVOCATION_REASONS for i in items)
        assert {i.session_ref for i in items} == {w.session_ref(a1), w.session_ref(a2)}
        assert isinstance(await ep.lookup.resolve(a1.credential, "read"), Denied)
        assert control.execute(ep, "end-sessions", ["alice@example.org"]) == {"ok": True, "ended": 0}
    run(go())


def test_capability_switches():
    async def go():
        ep = make()
        cred = ep.world.mint_session("alice").credential

        async def caps():
            return (await ep.lookup.resolve(cred, "read")).capabilities
        assert (await caps())["messaging"] == "available"
        assert control.execute(ep, "capability", ["messaging", "unavailable"])["ok"]
        assert (await caps())["messaging"] == "unavailable"
        assert control.execute(ep, "capability", ["messaging", "available"])["ok"]
        assert (await caps())["messaging"] == "available"
        # send is the world's sending switch: the core refuses sends too
        assert control.execute(ep, "capability", ["send", "unavailable"])["ok"]
        assert (await caps())["send"] == "unavailable" and ep.world.switches["sending"] == "off"
        assert control.execute(ep, "capability", ["send", "available"])["ok"]
        assert (await caps())["send"] == "available" and ep.world.switches["sending"] == "on"
        assert control.execute(ep, "capability", ["teleport", "unavailable"])["ok"] is False
        assert control.execute(ep, "capability", ["messaging", "forbidden"])["ok"] is False
        assert control.execute(ep, "capability", ["messaging"])["ok"] is False
    run(go())


def test_core_switch():
    async def go():
        ep = make()
        cred = ep.world.mint_session("alice").credential
        assert control.execute(ep, "core", ["down"]) == {"ok": True, "core": "down"}
        assert await ep.lookup.resolve(cred, "read") == Denied("core_unavailable")
        with pytest.raises(CoreError) as e:
            await ep.core.health()
        assert e.value.code == "core_unavailable"
        assert control.execute(ep, "core", ["sideways"])["ok"] is False
        assert control.execute(ep, "core", ["up"]) == {"ok": True, "core": "up"}
        assert (await ep.core.health())["status"] == "ok"
    run(go())


def test_status_never_carries_a_credential_or_request_id():
    async def go():
        ep = make(approve_after_s=10)
        rid = await start(ep, "alice@example.org")
        s = ep.world.mint_session("carol")
        answer = control.execute(ep, "status", [])
        dump = json.dumps(answer)
        assert rid not in dump and s.credential not in dump and ep.world.session_ref(s) not in dump
        assert answer["pending_logins"] == 1 and answer["live_sessions"]["carol@example.org"] == 1
        assert answer["reserved"] == {"expire": "expire@example.org", "delivered": "delivered@example.org",
                                      "delivered_account": "alice@example.org"}
        assert control.execute(ep, "teleport", [])["ok"] is False
        ep.core.cancel_timers()
    run(go())


def test_the_operator_log_never_names_a_request_id(caplog):
    async def go():
        ep = make(approve_after_s=10)
        rid = await start(ep, "alice@example.org")
        with caplog.at_level(logging.INFO, logger="mecon_reader_backend.app_test"):
            control.execute(ep, "approve", [rid])
            control.execute(ep, "code", [rid])
        code = ep.world.logins[rid].code
        assert rid not in caplog.text and caplog.text.count("<request>") == 2
        assert code not in caplog.text  # the operator log never carries a confirmation code
        ep.core.cancel_timers()
    run(go())


def _with_coverage(ep: Endpoint):
    from mecon_reader_backend.fakes.coverage import FakeCoverageCore
    ep.coverage = FakeCoverageCore(ep.world)
    return ep.coverage


def _source(cov, value: str, sid: str) -> None:
    from mecon_reader_backend.fakes.coverage import _digest
    cov.sources[sid] = {"id": sid, "owner": "u", "label": None, "created_at": now(), "state": "active",
                        "consent": {"notice_version": "n1", "scope": "deployment_storage"},
                        "credentials": [{"id": "ccr_x", "hash": _digest(value), "created_at": now(),
                                         "revoked_at": None}]}


def test_coverage_with_no_uploads_says_so_and_without_coverage_is_refused():
    ep = make()
    assert control.execute(ep, "coverage", [])["ok"] is False  # the world serves no coverage sources here
    _with_coverage(ep)
    assert control.execute(ep, "coverage", []) == {"ok": True, "uploads": [], "message": "no coverage uploads"}


def test_coverage_lists_uploads_oldest_first_and_last_limits_them():
    ep = make()
    cov = _with_coverage(ep)
    _source(cov, "mcv_good", "src_1")
    cov.upload("mcv_good")
    cov.upload("mcv_unknown")
    cov.upload("mcv_good")
    assert control.execute(ep, "coverage", []) == {"ok": True, "uploads": [
        {"n": 1, "source": "src_1", "status": 200, "code": None, "stored": 1},
        {"n": 2, "source": None, "status": 401, "code": "unauthenticated", "stored": 0},
        {"n": 3, "source": "src_1", "status": 200, "code": None, "stored": 1}]}
    assert [u["n"] for u in control.execute(ep, "coverage", ["--last", "2"])["uploads"]] == [2, 3]
    assert [u["n"] for u in control.execute(ep, "coverage", ["--last", "9"])["uploads"]] == [1, 2, 3]
    for bad in (["--last"], ["--last", "x"], ["--last", "-1"], ["-n", "1"], ["1", "2"]):
        assert control.execute(ep, "coverage", bad)["ok"] is False


def test_coverage_never_carries_a_credential():
    from mecon_reader_backend.fakes.coverage import _digest
    ep = make()
    cov = _with_coverage(ep)
    _source(cov, "mcv_secretvalue", "src_1")
    cov.upload("mcv_secretvalue")
    cov.upload("mcv_other")
    dump = json.dumps(control.execute(ep, "coverage", []))
    assert "mcv_" not in dump and _digest("mcv_secretvalue") not in dump and "credential" not in dump


# ---- the control socket ----

@contextlib.contextmanager
def short_dir():
    d = tempfile.mkdtemp(prefix="at-")  # a unix socket path is short (about 100 bytes)
    try:
        yield d
    finally:
        import shutil
        shutil.rmtree(d, ignore_errors=True)


def test_control_socket_round_trip_mode_and_refusals():
    async def go(d):
        ep = make()
        path = os.path.join(d, "ctl", "c.sock")
        async with control.serve_control(ep, path):
            assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
            assert stat.S_IMODE(os.stat(os.path.dirname(path)).st_mode) == 0o700
            assert (await control.send_command(path, "core", ["down"])) == {"ok": True, "core": "down"}
            assert ep.core.unavailable
            assert (await control.send_command(path, "core", []))["ok"] is False
            reader, writer = await asyncio.open_unix_connection(path)
            writer.write(b"not json\n")
            await writer.drain()
            assert json.loads(await reader.readline())["ok"] is False
            writer.close()
        assert not os.path.exists(path)
    with short_dir() as d:
        run(go(d))


def test_control_socket_refuses_a_shared_directory_or_a_file_in_its_place():
    async def go(d):
        ep = make()
        loose = os.path.join(d, "loose")
        os.mkdir(loose, 0o755)
        os.chmod(loose, 0o755)
        with pytest.raises(PermissionError):
            async with control.serve_control(ep, os.path.join(loose, "c.sock")):
                pass
        mine = os.path.join(d, "mine")
        os.mkdir(mine, 0o700)
        taken = os.path.join(mine, "c.sock")
        pathlib.Path(taken).write_text("x")
        with pytest.raises(FileExistsError):
            async with control.serve_control(ep, taken):
                pass
    with short_dir() as d:
        run(go(d))


def test_ctl_command_line_prints_the_answer_and_exits_by_it(capsys):
    from mecon_reader_backend.app_test.__main__ import main

    with short_dir() as d:
        path = os.path.join(d, "c.sock")
        assert main(["ctl", "--control-socket", path, "status"]) == 2  # nothing listens
        assert "cannot reach" in capsys.readouterr().err


def test_serve_options():
    from mecon_reader_backend.app_test.__main__ import parse_serve

    with pytest.raises(SystemExit):
        parse_serve([])  # no origin
    with pytest.raises(SystemExit):
        parse_serve(["--origin", "http://app-test.example.org"])
    with pytest.raises(SystemExit):
        parse_serve(["--origin", ORIGIN + "/"])
    a = parse_serve(["--origin", ORIGIN])
    assert (a.host, a.port, a.approve_after_s, a.expire_after_s, a.login_lifetime_s) == ("127.0.0.1", 8787, 3.0,
                                                                                         30.0, 900.0)


# ---- the whole endpoint over HTTP, replayed ----

class Running:
    """The endpoint on loopback, in its own thread and event loop."""

    def __init__(self, ep: Endpoint, socket_path: str, tls: tuple[str, str] | None = None):
        self.ep, self.socket_path, self.tls = ep, socket_path, tls
        self.url: str | None = None
        self.error: BaseException | None = None
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._main, daemon=True)

    def _main(self) -> None:
        async def main():
            self.loop = asyncio.get_running_loop()
            self.stop = asyncio.Event()
            ready = self.loop.create_future()
            ready.add_done_callback(lambda f: (setattr(self, "url", f.result()), self._ready.set()))
            await endpoint_mod.run(self.ep, host="127.0.0.1", port=0, control_socket=self.socket_path,
                                   trusted_proxies=[], stop=self.stop, ready=ready,
                                   tls_cert=self.tls[0] if self.tls else None,
                                   tls_key=self.tls[1] if self.tls else None)
        try:
            asyncio.run(main())
        except BaseException as e:  # noqa: BLE001
            self.error = e
        finally:
            self._ready.set()

    def __enter__(self) -> "Running":
        self._thread.start()
        assert self._ready.wait(20) and self.url, self.error
        return self

    def __exit__(self, *exc) -> None:
        self.loop.call_soon_threadsafe(self.stop.set)
        self._thread.join(20)
        assert not self._thread.is_alive()


@pytest.mark.interop
def test_replay_passes_against_the_running_endpoint_and_nothing_secret_leaks(monkeypatch, capsys, caplog):
    sys.path.insert(0, str(ROOT / "scripts"))
    import app_test_replay

    token = "synthetic-service-token-for-the-leak-check-0123456789"
    monkeypatch.setattr(endpoint_mod, "new_service_token", lambda: token)
    ep = make(approve_after_s=0.2, expire_after_s=1.0, login_lifetime_s=2.0)
    with short_dir() as d, caplog.at_level(logging.INFO):
        path = os.path.join(d, "c.sock")
        made: list[str] = []
        real_mkdtemp = tempfile.mkdtemp
        monkeypatch.setattr(endpoint_mod.tempfile, "mkdtemp",
                            lambda *a, **k: made.append(real_mkdtemp(*a, **k)) or made[-1])
        with Running(ep, path) as running:
            token_files = [os.path.join(made[0], f) for f in os.listdir(made[0])]
            assert [stat.S_IMODE(os.stat(f).st_mode) for f in token_files] == [0o600]
            ctl = f"{sys.executable} -m mecon_reader_backend.app_test ctl --control-socket {path}"
            env_path = os.pathsep.join([str(ROOT / "src"), os.environ.get("PYTHONPATH", "")])
            monkeypatch.setenv("PYTHONPATH", env_path)
            code = app_test_replay.main(["--base-url", running.url, "--origin", ORIGIN, "--ctl", ctl,
                                         "--approve-wait-s", "5", "--expire-wait-s", "10", "--unknown-wait-s", "10"])
            out = capsys.readouterr().out
            assert code == 0, out
            assert "12 passed, 0 failed" in out
            creds = [s.credential for s in ep.world.sessions.values()]
            assert len(creds) >= 6
            codes = [r.code for r in ep.world.logins.values() if r.code]
            assert codes
        assert not os.path.exists(path) and not os.path.exists(made[0])  # socket and token file removed
    text = out + caplog.text
    assert token not in text
    assert not any(c in text for c in creds)
    assert not any(c in text for c in codes)  # a confirmation code is read over the socket, never printed


def _throwaway_cert(d: str) -> tuple[str, str]:
    """A self-signed certificate for 127.0.0.1, made for this test only."""
    import ipaddress
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now() - timedelta(minutes=1))
            .not_valid_after(now() + timedelta(hours=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
                           critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
            .sign(key, hashes.SHA256()))
    cert_file, key_file = os.path.join(d, "cert.pem"), os.path.join(d, "key.pem")
    with open(cert_file, "wb") as f:
        f.write(cert.public_bytes(serialization.Encoding.PEM))
    with open(key_file, "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    return cert_file, key_file


@pytest.mark.interop
def test_with_tls_the_facade_serves_https_and_its_secure_cookie_signs_in():
    """--tls-cert/--tls-key: a local client that keeps a Secure cookie only over https signs in with no proxy."""
    import time

    import httpx

    ep = make(approve_after_s=0.1)
    with short_dir() as d:
        cert, key = _throwaway_cert(d)
        with Running(ep, os.path.join(d, "c.sock"), tls=(cert, key)) as running:
            assert running.url.startswith("https://127.0.0.1:")
            with httpx.Client(base_url=running.url + "/api/reader/v1", verify=cert, headers={"Origin": ORIGIN},
                              timeout=10) as c:
                assert c.get("/health").status_code == 200
                rid = c.post("/login", json={"email": "alice@example.org"}).json()["request_id"]
                for _ in range(100):
                    r = c.get(f"/login/{rid}")
                    if r.json()["state"] == "approved":
                        break
                    time.sleep(0.05)
                assert r.json()["state"] == "approved" and "set-cookie" not in r.headers
                (code,) = ep.codes(rid)["codes"]
                r = c.post(f"/login/{rid}/confirm", json={"code": code})
                assert r.status_code == 204
                cookie = r.headers["set-cookie"]
                assert cookie.startswith("__Host-") and "Secure" in cookie and "HttpOnly" in cookie
                assert c.get("/session").status_code == 200  # the client kept the Secure cookie over https


def test_the_endpoint_serves_native_coverage_credentials_over_http():
    """The world lists `coverage_sources`: a signed-in account creates a source and gets its credential once, a replay
    of the create carries no value, and the source is listed as its own."""
    import time

    import httpx

    ep = make(approve_after_s=0.1)
    with short_dir() as d:
        cert, key = _throwaway_cert(d)  # the session cookie is Secure: the client keeps it only over https
        with Running(ep, os.path.join(d, "c.sock"), tls=(cert, key)) as running:
            with httpx.Client(base_url=running.url + "/api/reader/v1", verify=cert, headers={"Origin": ORIGIN},
                              timeout=10) as c:
                rid = c.post("/login", json={"email": "alice@example.org"}).json()["request_id"]
                for _ in range(100):
                    r = c.get(f"/login/{rid}")
                    if r.json()["state"] == "approved":
                        break
                    time.sleep(0.05)
                (code,) = ep.codes(rid)["codes"]
                assert c.post(f"/login/{rid}/confirm", json={"code": code}).status_code == 204
                s = c.get("/session").json()
                assert s["capabilities"]["coverage_sources"] == "available"
                w = {"X-CSRF-Token": s["csrf_token"], "Idempotency-Key": "app-test-coverage-1"}
                first = c.post("/coverage-sources", json={}, headers=w)
                assert first.status_code == 201, first.text
                body = first.json()
                assert body["credential"]["value"] and body["source_id"].startswith("src_")
                again = c.post("/coverage-sources", json={}, headers=w)
                assert again.status_code == 200 and "value" not in again.json()["credential"]
                listed = c.get("/coverage-sources").json()
                assert body["source_id"] in json.dumps(listed)
                assert body["credential"]["value"] not in json.dumps(listed)


def test_the_endpoint_signs_a_catalogue_for_its_own_origin_with_the_published_key_scheme():
    from mecon_reader_backend.fakes.discovery import key_of, public_text

    ep = make()
    cat = run(ep.core.endpoint_catalogue("public"))
    assert [(e["kind"], e["origin"], e["tls"]) for e in cat["endpoints"]] == [("cloud", ORIGIN, {"mode": "public_ca"})]
    assert cat["version"] == 1 and cat["expires_at"] - cat["issued_at"] == 30 * 86400
    assert cat["genesis_key"] == public_text(key_of("app-test-genesis")) and cat["root_key"] == public_text(key_of("app-test-root"))
    assert cat["endpoints"][0]["instance_key"] == public_text(key_of("app-test-instance"))
    # an http origin (a local run) cannot be in a catalogue: the core then has no endpoint discovery
    local = make(origin="http://127.0.0.1:8787")
    assert local.core.discovery is None
    with pytest.raises(CoreError) as e:
        run(local.core.endpoint_catalogue("public"))
    assert e.value.kind == "not_found"


@pytest.mark.interop
def test_the_endpoint_serves_the_discovery_routes_over_http_and_the_full_form_needs_the_session():
    import base64
    import time

    import httpx

    from mecon_reader_backend.fakes.discovery import jcs
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    ep = make(approve_after_s=0.1)
    with short_dir() as d:
        cert, key = _throwaway_cert(d)
        with Running(ep, os.path.join(d, "c.sock"), tls=(cert, key)) as running:
            with httpx.Client(base_url=running.url, verify=cert, headers={"Origin": ORIGIN}, timeout=10) as c:
                public = c.get("/.well-known/mecon/endpoints/v1/catalogue")
                assert public.status_code == 200 and public.json()["form"] == "public"
                assert public.headers["access-control-allow-origin"] == "*"
                rid = c.post("/api/reader/v1/login", json={"email": "alice@example.org"}).json()["request_id"]
                for _ in range(100):
                    if c.get(f"/api/reader/v1/login/{rid}").json()["state"] == "approved":
                        break
                    time.sleep(0.05)
                (code,) = ep.codes(rid)["codes"]
                assert c.post(f"/api/reader/v1/login/{rid}/confirm", json={"code": code}).status_code == 204
                full = c.get("/.well-known/mecon/endpoints/v1/catalogue")
                assert full.json()["form"] == "full"
                ident = c.get("/.well-known/mecon/endpoints/v1/identity", params={"nonce": "synthetic-nonce-1"})
                assert ident.status_code == 200
                doc = ident.json()
                instance_key = public.json()["endpoints"][0]["instance_key"]
                body = {k: v for k, v in doc.items() if k != "signature"}
                Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(instance_key + "=")).verify(
                    base64.urlsafe_b64decode(doc["signature"] + "=="), jcs(body))
                assert doc["host"] == "127.0.0.1" and doc["nonce"] == "synthetic-nonce-1"


def test_the_endpoint_exchanges_a_grant_for_a_session_and_its_stale_switch_refuses_that_sessions_writes():
    import base64
    import time

    import httpx

    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    from mecon_reader_backend.fakes.discovery import jcs

    def sign_in(c):
        rid = c.post("/api/reader/v1/login", json={"email": "alice@example.org"}).json()["request_id"]
        for _ in range(100):
            if c.get(f"/api/reader/v1/login/{rid}").json()["state"] == "approved":
                break
            time.sleep(0.05)
        (code,) = ep.codes(rid)["codes"]
        assert c.post(f"/api/reader/v1/login/{rid}/confirm", json={"code": code}).status_code == 204

    ep = make(approve_after_s=0.1)
    with pytest.raises(ValueError):
        ep.set_stale("maybe")
    assert ep.status()["stale"] == "off"
    with short_dir() as d:
        cert, key = _throwaway_cert(d)
        with Running(ep, os.path.join(d, "c.sock"), tls=(cert, key)) as running:
            with httpx.Client(base_url=running.url, verify=cert, headers={"Origin": ORIGIN}, timeout=10) as first:
                sign_in(first)
                csrf = {"X-CSRF-Token": first.get("/api/reader/v1/session").json()["csrf_token"]}
                grant = first.post("/api/endpoints/v1/grants", json={"audience_instance_id": "app-test-instance"},
                                   headers=csrf)
                assert grant.status_code == 200, grant.text
                g = grant.json()
                key_text = first.get("/.well-known/mecon/endpoints/v1/catalogue").json()["endpoints"][0]["instance_key"]
                Ed25519PublicKey.from_public_bytes(base64.urlsafe_b64decode(key_text + "=")).verify(
                    base64.urlsafe_b64decode(g["signature"] + "=="),
                    jcs({k: v for k, v in g.items() if k != "signature"}))
                with httpx.Client(base_url=running.url, verify=cert, headers={"Origin": ORIGIN}, timeout=10) as second:
                    r = second.post("/api/endpoints/v1/exchange", json={"grant": g})
                    assert r.status_code == 200 and set(r.json()) == {"expires"}, r.text
                    assert second.get("/api/reader/v1/session").status_code == 200  # the Secure cookie it set
                    assert second.post("/api/endpoints/v1/exchange", json={"grant": g}).status_code == 409
                    csrf2 = {"X-CSRF-Token": second.get("/api/reader/v1/session").json()["csrf_token"]}
                    assert ep.set_stale("on") == {"stale": "on"} and ep.status()["stale"] == "on"
                    denied = second.post("/api/reader/v1/logout", headers=csrf2)
                    assert denied.status_code == 403 and denied.json()["code"] == "authorization_stale"
                    assert second.get("/api/reader/v1/session").status_code == 200  # reads and the cookie stay
                    assert second.post("/api/endpoints/v1/grants", json={"audience_instance_id": "app-test-instance"},
                                       headers=csrf2).status_code == 403
                    ep.set_stale("off")
                    assert second.post("/api/reader/v1/logout", headers=csrf2).status_code == 204
                # the first, ordinary session was never affected by staleness
                ep.set_stale("on")
                assert first.post("/api/reader/v1/logout", headers=csrf).status_code == 204


def test_the_stale_command_is_an_operator_command_and_needs_endpoint_discovery():
    from mecon_reader_backend.app_test.control import COMMANDS, execute

    assert "stale" in COMMANDS
    ep = make()
    assert execute(ep, "stale", ["on"]) == {"ok": True, "stale": "on"}
    assert execute(ep, "stale", ["off"]) == {"ok": True, "stale": "off"}
    assert execute(ep, "stale", ["x"])["ok"] is False and execute(ep, "stale", [])["ok"] is False
    local = make(origin="http://127.0.0.1:8080")  # an http origin cannot be in a catalogue: no discovery
    assert execute(local, "stale", ["on"])["ok"] is False and "stale" not in local.status()
