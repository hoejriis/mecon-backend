"""The REST and event isolation suite on the core (Issue #12), in the two-fleet world of isolation_world.py: an
Instance Admin, both Fleet Owners, a member who holds nothing, the device users and a stranger.

- cross-fleet and cross-user: each caller lists only the devices assigned to them, and a device's status reaches
  only its assignee;
- the same 404 for a missing device and for one the caller has a relation to but no permission on, for every caller;
- reassignment: the next list and the next event read follow the move, an older list cursor and an older event cursor
  give the former holder nothing of the device, and only the two assignees are told;
- disable: the account's sessions end at once, its devices are unassigned by the system, and no one else gains them.

The same guarantees through the facade, over real HTTP and SSE, are in reader-backend/tests/test_core_isolation.py.
"""
import json

import pytest

from identity_helpers import rig  # noqa: F401
from isolation_world import CALLERS, World
from mecon_core import access

LIST = "/reader/devices/list"
EVENTS = "/reader/events/read"
NOT_FOUND = {"code": "not_found", "retryable": False}
SESSION_ENDED = {"code": "session_ended", "retryable": False}


@pytest.fixture
def w(rig):  # noqa: F811
    world = World(rig)
    yield world
    world.close()


def listed(w, who, **kw) -> list[str]:
    r = w.rig.post(LIST, {"caller": w.ref[who], **kw})
    assert r.status_code == 200, r.text
    return [d["id"] for d in r.json()["items"]]


def keys(w, ids) -> set[str]:
    back = {v: k for k, v in w.dev.items()}
    return {back[i] for i in ids}


def cursor(w, who) -> str:
    r = w.rig.post(EVENTS, {"caller": w.ref[who], "cursor": None, "wait_s": 0})
    assert r.status_code == 200 and r.json()["events"] == [], r.text
    return r.json()["cursor"]


def events(w, who, cur) -> list[tuple]:
    r = w.rig.post(EVENTS, {"caller": w.ref[who], "cursor": cur, "wait_s": 0})
    assert r.status_code == 200, r.text
    back = {v: k for k, v in w.dev.items()}
    return [(e["kind"], back.get(e["resource_id"], e["resource_id"])) for e in r.json()["events"]]


# -- lists --------------------------------------------------------------------------------------------------------------

def test_each_caller_lists_only_the_devices_assigned_to_them(w):
    seen = {who: keys(w, listed(w, who)) for who in CALLERS}
    assert seen == {**{who: set() for who in CALLERS}, "alice": {"a", "b", "r"}, "carol": {"c"}}


def test_with_limit_one_every_page_is_full_and_every_cursor_holds_a_key_the_caller_was_shown(w):
    cursors = access.Cursors.from_file(w.rig.identity.cfg.hmac_key_file)
    with w.rig.core.read() as c:
        alice = access.authorize(c, access.CallerRef(**w.ref["alice"]), "devices.list", now=w.now)
    shown, cur = [], None
    while True:
        r = w.rig.post(LIST, {"caller": w.ref["alice"], "limit": 1, **({"cursor": cur} if cur else {})})
        page = r.json()
        assert r.status_code == 200 and len(page["items"]) == 1, page
        shown.append(page["items"][0]["id"])
        cur = page["next_cursor"]
        if cur is None:
            break
        assert cursors.decode(alice, "listDevices", cur) == shown[-1]
    assert keys(w, shown) == {"a", "b", "r"} and shown == sorted(shown)


def probe(w):
    """A device-scoped core_operation, as a get-by-id route will be (Issues #13, #14, #16): its capability is
    ``events.device_status`` (served, device resource, assignee only)."""
    def request(b):
        if not isinstance(b, dict) or set(b) != {"caller", "device_id"}:
            raise access.Malformed()
        return b

    async def answer(allowed, body):
        return 200, {"device_id": allowed.resource_id}
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, "/reader/test-device", "testDevice", capability="events.device_status", request=request,
        answer=answer, resource=lambda b: b["device_id"]))


def test_a_missing_device_and_another_users_device_are_the_same_404_for_every_caller(w):
    probe(w)
    missing = "dev_" + "0" * 32

    def ask(who, device_id):
        r = w.rig.post("/reader/test-device", {"caller": w.ref[who], "device_id": device_id},
                       headers={"X-Request-Id": "123e4567-e89b-42d3-a456-426614174000"})  # else each answer has its own
        return r.status_code, r.content, {k: v for k, v in r.headers.items() if k not in ("date",)}
    reference = ask("stella", missing)
    assert reference[0] == 404 and json.loads(reference[1]) == NOT_FOUND
    for who in CALLERS:
        assert ask(who, missing) == reference, who
        for key, device_id in w.dev.items():
            got = ask(who, device_id)
            if w.holder(key) == who:
                assert got[0] == 200 and json.loads(got[1]) == {"device_id": device_id}, (who, key)
            else:
                # An owner of the device's fleet, a member of it and the Instance Admin have a relation (forbidden);
                # everyone else has none (not found). Both are the same answer, byte for byte.
                assert got == reference, (who, key)


# -- events -------------------------------------------------------------------------------------------------------------

def test_a_device_status_reaches_its_assignee_and_nobody_else(w):
    cur = {who: cursor(w, who) for who in CALLERS}
    for key in w.dev:
        w.status(key)
    got = {who: events(w, who, cur[who]) for who in CALLERS}
    assert got == {**{who: [] for who in CALLERS},
                   "alice": [("device_status", "a"), ("device_status", "b"), ("device_status", "r")],
                   "carol": [("device_status", "c")]}


# -- reassignment -------------------------------------------------------------------------------------------------------

def test_a_reassignment_moves_the_list_on_the_next_call_and_an_older_cursor_shows_none_of_it(w):
    first = w.rig.post(LIST, {"caller": w.ref["alice"], "limit": 1}).json()
    old = first["next_cursor"]  # alice was shown her first device
    w.reassign("r", "dora")
    assert keys(w, listed(w, "alice")) == {"a", "b"}
    assert keys(w, listed(w, "dora")) == {"r"}
    rest = keys(w, listed(w, "alice", cursor=old))
    assert "r" not in rest and rest == {"a", "b"} - keys(w, [first["items"][0]["id"]])
    for who in set(CALLERS) - {"alice", "dora"}:
        assert "r" not in keys(w, listed(w, who)), who


def test_a_reassignment_tells_both_assignees_only_and_an_older_cursor_replays_nothing_of_the_device(w):
    cur = {who: cursor(w, who) for who in CALLERS}
    w.status("r")  # while alice holds it
    w.reassign("r", "dora")
    w.status("r")  # now dora's
    got = {who: events(w, who, cur[who]) for who in CALLERS}
    assert got == {**{who: [] for who in CALLERS}, "alice": [("authorization_changed", None)],
                   "dora": [("authorization_changed", None), ("device_status", "r")]}
    # Read again from alice's cursor of before the move, as a reconnect would: still nothing of the device.
    assert events(w, "alice", cur["alice"]) == [("authorization_changed", None)]


def test_a_status_recorded_under_the_former_holder_never_reaches_the_new_holder(w):
    """A device_status reaches an account that held the device when it was recorded and holds it when it is read: a
    status of alice's period, read by dora after the move from a cursor below it, gives dora nothing of it."""
    dora_old = cursor(w, "dora")
    w.status("r")  # alice holds it
    w.reassign("r", "dora")
    assert events(w, "dora", dora_old) == [("authorization_changed", None)]
    w.status("r")  # dora's period
    assert events(w, "dora", dora_old) == [("authorization_changed", None), ("device_status", "r")]
    # Moved back to alice: what was recorded in dora's period is not alice's, and alice's first-period status is
    # hers again only because she held it when it was recorded and holds it now.
    alice_old = dora_old
    w.reassign("r", "alice")
    got = events(w, "alice", alice_old)
    assert ("device_status", "r") in got
    r = w.rig.post(EVENTS, {"caller": w.ref["alice"], "cursor": alice_old, "wait_s": 0}).json()
    seqs = [int(e["event_id"][4:]) for e in r["events"] if e["kind"] == "device_status"]
    with w.rig.core.read() as c:
        holders = dict(c.execute("SELECT seq, holder_id FROM messaging_events WHERE kind = 'device_status'"))
    assert [holders[s] for s in seqs] == [w.id["alice"]]
    assert events(w, "dora", dora_old) == [("authorization_changed", None)]


def test_a_status_of_a_device_no_one_held_reaches_no_one_even_after_it_is_assigned(w):
    cur = {who: cursor(w, who) for who in CALLERS}
    w.status("n")  # the spare
    w.assign("n", "bram")
    got = {who: events(w, who, cur[who]) for who in CALLERS}
    assert got == {**{who: [] for who in CALLERS}, "bram": [("authorization_changed", None)]}


def test_a_device_moved_across_owners_view_is_never_the_owners(w):
    """The owner of north sees no device of north in their own list or feed, before or after a move inside it."""
    cur = cursor(w, "nora")
    w.reassign("a", "bram")
    w.status("a")
    assert listed(w, "nora") == [] and events(w, "nora", cur) == []
    assert keys(w, listed(w, "bram")) == {"a"} and events(w, "bram", cursor(w, "bram")) == []


# -- disable ------------------------------------------------------------------------------------------------------------

def test_a_disabled_account_is_session_ended_its_devices_unassigned_by_the_system_and_no_one_gains_them(w):
    cur = {who: cursor(w, who) for who in CALLERS}
    w.disable("alice")
    for path, body in ((LIST, {}), (EVENTS, {"cursor": cur["alice"], "wait_s": 0})):
        r = w.rig.post(path, {"caller": w.ref["alice"], **body})
        assert r.status_code == 403 and r.json() == SESSION_ENDED, path
    assert [w.holder(k) for k in ("a", "b", "r")] == [None, None, None]
    audit = w.c.execute("SELECT actor, action, device_id, account_id FROM devices_audit WHERE action = "
                        "'device_unassigned'").fetchall()
    assert sorted(audit) == sorted(("system", "device_unassigned", w.dev[k], w.id["alice"]) for k in ("a", "b", "r"))
    for key in ("a", "b", "r"):
        w.status(key)
    for who in set(CALLERS) - {"alice"}:
        assert not {"a", "b", "r"} & keys(w, listed(w, who)), who
        assert events(w, who, cur[who]) == [], who


# -- an agent token (contracts/access-tokens/v1) is its Instance Admin, narrowed, and never more ----------------------

def test_an_agent_token_sees_what_its_instance_admin_sees_and_nothing_of_anyone_else(w):
    """root's agent token, unbound and bound to north, through listDevices and readEvents: the Instance Admin holds no
    device, so the token lists none and reads no device's status, whatever its fleet; no canary of anyone else."""
    for key in w.dev:
        w.status(key)
    tokens = []
    for extra in ({}, {"fleet_id": w.north}):
        r = w.rig.post("/tokens/mint", {"caller": w.ref["root"], "token": {
            "class": "agent", "label": "isolation", "binding": {"areas": ["devices", "events"], "access": "read"},
            **extra}})
        assert r.status_code == 201, r.text
        tokens.append({"user_id": w.id["root"], "session_ref": r.json()["token"]["id"]})
    forbidden = w.forbidden("root")
    from isolation_world import leaked
    for ref in tokens:
        r = w.rig.post(LIST, {"caller": ref})
        assert r.status_code == 200 and r.json()["items"] == []
        e = w.rig.post(EVENTS, {"caller": ref, "cursor": "evc_0", "wait_s": 0})
        assert e.status_code == 200 and not [x for x in e.json()["events"] if x["kind"] == "device_status"]
        assert not leaked(r.text + e.text, forbidden)
