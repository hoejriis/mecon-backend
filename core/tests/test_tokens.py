"""The tokens module (contracts/access-tokens/v1) in the core: mint, list and revoke in the contract's order of checks,
each class's default and cap, the secret stored as its hash only, the session lookup of an agent token (session lookup
draft 9), the live check of every use, the areas, the fleet bound, the rate limit and the last use of an agent token,
the audit, the revocation feed, the cascades, and the bridge and connector verify functions."""
import asyncio
import json
import re

import pytest

from devices_helpers import assign, device, member, tx
from identity_helpers import rig  # noqa: F401
from mecon_core import access
from mecon_core.devices import store as dstore
from mecon_core.identity import store as istore
from mecon_core.tokens import api as tokens_api
from tokens_world import TokenWorld, sha

DAY = 24 * 3600
LIFE = {"agent": (30 * DAY, 365 * DAY), "bridge": (DAY, 7 * DAY), "connector": (90 * DAY, 365 * DAY)}


@pytest.fixture
def w(rig):  # noqa: F811
    world = TokenWorld(rig)
    yield world
    world.close()


def body_of(w, cls, **kw):
    if cls == "agent":
        return {"class": "agent", "label": "x", "binding": {"areas": ["devices"], "access": "read"}, **kw}
    return {"class": cls, "label": "x", "binding": {"device_id": w.dev["a"]}, **kw}


def code(r):
    return r.status_code, r.json().get("code")


# -- the secret, the record, the audit of a mint ------------------------------------------------------------------

def test_an_agent_mint_answers_the_secret_once_and_stores_only_its_hash(w):
    r = w.mint("root", {"class": "agent", "label": "ops", "binding": {"areas": ["devices", "events"],
                                                                       "access": "read"}})
    assert r.status_code == 201 and r.headers["cache-control"] == "no-store"
    out = r.json()
    secret, tok = out["secret"], out["token"]
    assert re.fullmatch(r"mtk_[0-9a-f]{64}", secret)
    assert tok == {"id": "tok-1", "class": "agent", "label": "ops", "binding": {"areas": ["devices", "events"],
                                                                                "access": "read"},
                   "fleet_id": None, "minted_by": w.id["root"], "created_at": w.now, "expires_at": w.now + 30 * DAY,
                   "last_used_at": None, "revoked_at": None, "revoked_reason": None, "rate_limit_per_min": 120}
    stored = w.c.execute("SELECT secret_hash FROM tokens_tokens").fetchall()
    assert stored == [(sha(secret),)]
    # The secret is in no table, and its hash in none but the token's own row.
    dump = "\n".join(w.c.iterdump())
    assert secret not in dump and secret[4:] not in dump and dump.count(sha(secret)) == 1
    listed = w.list("root").text
    assert secret not in listed and sha(secret) not in listed
    assert w.audit() == [(w.id["root"], "token_minted", "tok-1", None, None)]
    assert secret not in json.dumps(tokens_api.audit_entries(w.c))


def test_two_mints_never_share_a_secret(w):
    a, b = w.agent(), w.agent()
    assert a["secret"] != b["secret"] and a["token"]["id"] == "tok-1" and b["token"]["id"] == "tok-2"


# -- each class's default and cap: refused, never clamped ---------------------------------------------------------

@pytest.mark.parametrize("cls", ["agent", "bridge", "connector"])
def test_each_class_has_its_default_and_its_cap_and_is_refused_never_clamped(w, cls):
    default, cap = LIFE[cls]
    who = "root"
    r = w.mint(who, body_of(w, cls))
    assert r.status_code == 201 and r.json()["token"]["expires_at"] - w.now == default
    r = w.mint(who, body_of(w, cls, expires_in_s=cap))
    assert r.status_code == 201 and r.json()["token"]["expires_at"] - w.now == cap
    r = w.mint(who, body_of(w, cls, expires_in_s=60))
    assert r.status_code == 201 and r.json()["token"]["expires_at"] - w.now == 60
    for bad in (cap + 1, 59, 0, -1, None, 3600.5, "3600", True, [60]):
        assert code(w.mint(who, body_of(w, cls, expires_in_s=bad))) == (422, "invalid_expiry"), bad
    assert w.c.execute("SELECT count(*) FROM tokens_tokens").fetchone()[0] == 3


def test_the_database_refuses_a_lifetime_outside_the_class_bounds(w):
    for cls, life in (("agent", 365 * DAY + 1), ("bridge", 7 * DAY + 1), ("connector", 59)):
        with pytest.raises(Exception, match="CHECK"):
            w.c.execute("INSERT INTO tokens_tokens (class, label, secret_hash, binding, access, device_id, minted_by, "
                        "created_at, expires_at, rate_limit_per_min) VALUES (?, 'x', ?, '{}', ?, ?, ?, 0, ?, ?)",
                        (cls, "0" * 64, "read" if cls == "agent" else None, None if cls == "agent" else w.dev["a"],
                         w.id["root"], life, 120 if cls == "agent" else None))



def test_the_database_refuses_a_rate_limit_or_a_stored_secret_outside_their_shape(w):
    def insert(secret_hash, rate):
        w.c.execute("INSERT INTO tokens_tokens (class, label, secret_hash, binding, access, minted_by, created_at, "
                    "expires_at, rate_limit_per_min) VALUES ('agent', 'x', ?, '{}', 'read', ?, 0, 3600, ?)",
                    (secret_hash, w.id["root"], rate))
    for rate in (0, 601):
        with pytest.raises(Exception, match="CHECK"):
            insert("1" * 64, rate)
    # a secret itself, or anything but 64 lowercase hex digits, is not a stored hash
    for value in ("mtk_" + "a" * 64, "A" * 64, "a" * 63, "g" * 64):
        with pytest.raises(Exception, match="CHECK"):
            insert(value, 120)
    insert("2" * 64, 600)  # the bounds themselves are good

# -- the order of checks ------------------------------------------------------------------------------------------

def test_a_presented_bearer_is_refused_before_anything_else(w):
    minted = w.agent()
    for bearer_caller in (None, "root"):
        caller = w.ref(bearer_caller)
        # even a mint that would be refused for its body, a list and a revoke of a token that exists
        assert code(w.mint(None, {"class": "master"}, bearer=True, caller=caller)) == (403, "token_cannot_mint")
        assert code(w.list(None, bearer=True, caller=caller)) == (403, "token_cannot_mint")
        assert code(w.revoke(None, "tok-1", bearer=True, caller=caller)) == (403, "token_cannot_mint")
    # a caller that is an agent token (its id as the session_ref) is refused the same way
    as_token = w.as_token(minted)
    assert code(w.mint(None, body_of(w, "agent"), caller=as_token)) == (403, "token_cannot_mint")
    assert code(w.list(None, caller=as_token)) == (403, "token_cannot_mint")
    assert code(w.revoke(None, "tok-1", caller=as_token)) == (403, "token_cannot_mint")
    assert w.row("tok-1")[0] is None and len(w.audit()) == 1


def test_minting_listing_and_revoking_take_a_live_session_of_an_enabled_account(w):
    w.agent()
    assert code(w.mint(None, body_of(w, "agent"))) == (401, "unauthenticated")
    assert code(w.list(None)) == (401, "unauthenticated")
    assert code(w.revoke(None, "tok-1")) == (401, "unauthenticated")
    ended = w.ref("root")
    tx(w.c, istore.logout, ended["user_id"], ended["session_ref"], w.now)
    assert code(w.mint(None, body_of(w, "agent"), caller=ended)) == (401, "unauthenticated")
    tx(w.c, istore.disable, w.id["rho"], w.now)
    assert code(w.mint("rho", body_of(w, "agent"))) == (401, "unauthenticated")
    assert code(w.list("rho")) == (401, "unauthenticated")
    assert w.row("tok-1")[0] is None


def test_only_an_instance_admin_mints_an_agent_token(w):
    for who in ("nora", "alice", "stella", "sam"):
        assert code(w.mint(who, body_of(w, "agent"))) == (403, "forbidden"), who
    assert w.mint("rho", body_of(w, "agent")).status_code == 201


def test_who_mints_a_bridge_token(w):
    for who in ("alice", "nora", "olga", "root"):
        assert w.mint(who, body_of(w, "bridge")).status_code == 201, who
    # no relation: another fleet's owner, a member who does not hold it, a stranger: the answer of no device
    for who in ("sam", "dora", "carol", "stella"):
        assert code(w.mint(who, body_of(w, "bridge"))) == (404, "not_found"), who
    assert code(w.mint("root", {**body_of(w, "bridge"), "binding": {"device_id": "dev_missing"}})) == \
        (404, "not_found")
    w.c.execute("UPDATE devices_devices SET lifecycle = 'revoked' WHERE device_id = ?", (w.dev["n"],))
    assert code(w.mint("root", {**body_of(w, "bridge"), "binding": {"device_id": w.dev["n"]}})) == (404, "not_found")


def test_who_mints_a_connector_token(w):
    for who in ("nora", "olga", "root"):
        assert w.mint(who, body_of(w, "connector")).status_code == 201, who
    assert code(w.mint("alice", body_of(w, "connector"))) == (403, "forbidden")  # related, may not mint it
    for who in ("sam", "dora", "stella"):
        assert code(w.mint(who, body_of(w, "connector"))) == (404, "not_found"), who


@pytest.mark.parametrize("token", [
    {"class": "master", "label": "x", "binding": {"areas": ["devices"], "access": "read"}},
    {"class": "agent", "label": "x", "binding": {"areas": [], "access": "read"}},
    {"class": "agent", "label": "x", "binding": {"areas": ["devices", "devices"], "access": "read"}},
    {"class": "agent", "label": "x", "binding": {"areas": ["radio"], "access": "read"}},
    {"class": "agent", "label": "x", "binding": {"areas": [["devices"]], "access": "read"}},
    {"class": "agent", "label": "x", "binding": {"areas": ["devices"], "access": "admin"}},
    {"class": "agent", "label": "x", "binding": {"areas": ["devices"], "access": "read", "device_id": "d"}},
    {"class": "agent", "label": "x", "binding": "devices"},
    {"class": "agent", "label": "", "binding": {"areas": ["devices"], "access": "read"}},
    {"class": "agent", "label": "x" * 65, "binding": {"areas": ["devices"], "access": "read"}},
    {"class": "agent", "label": 7, "binding": {"areas": ["devices"], "access": "read"}},
    {"class": "agent", "label": "x", "binding": {"areas": ["devices"], "access": "read"}, "scope": "all"},
    "agent",
])
def test_a_binding_class_or_label_outside_the_shape_is_invalid_value(w, token):
    assert code(w.mint("root", token)) == (422, "invalid_value")
    assert w.c.execute("SELECT count(*) FROM tokens_tokens").fetchone()[0] == 0


def test_a_device_binding_names_one_device_and_nothing_else(w):
    r = w.mint("root", {"class": "bridge", "label": "x", "binding": {"device_id": w.dev["a"], "areas": ["devices"]}})
    assert code(r) == (422, "invalid_value")
    assert w.mint("root", {"class": "bridge", "label": "x" * 64, "binding": {"device_id": w.dev["a"]}}).status_code \
        == 201


def test_the_fleet_must_exist_and_hold_the_device(w):
    assert code(w.mint("root", body_of(w, "agent", fleet_id="flt_missing"))) == (404, "not_found")
    assert code(w.mint("root", body_of(w, "agent", fleet_id=None))) == (404, "not_found")
    assert code(w.mint("root", body_of(w, "bridge", fleet_id=w.south))) == (422, "fleet_mismatch")
    r = w.mint("root", body_of(w, "bridge", fleet_id=w.north))
    assert r.status_code == 201 and r.json()["token"]["fleet_id"] == w.north


def test_the_rate_limit_is_120_by_default_600_at_most_and_only_for_an_agent_token(w):
    assert w.mint("root", body_of(w, "agent")).json()["token"]["rate_limit_per_min"] == 120
    assert w.mint("root", body_of(w, "agent", rate_limit_per_min=600)).json()["token"]["rate_limit_per_min"] == 600
    assert w.mint("root", body_of(w, "agent", rate_limit_per_min=1)).json()["token"]["rate_limit_per_min"] == 1
    for bad in (601, 0, -5, 2.5, "10", True):
        assert code(w.mint("root", body_of(w, "agent", rate_limit_per_min=bad))) == (422, "invalid_value"), bad
    assert code(w.mint("root", body_of(w, "bridge", rate_limit_per_min=10))) == (422, "invalid_value")
    assert "rate_limit_per_min" not in w.mint("root", body_of(w, "bridge")).json()["token"]


def test_the_checks_come_in_the_contracts_order(w):
    # class before authority, authority before binding, binding before label, label before fleet, fleet before rate,
    # rate before expiry
    assert code(w.mint("alice", {"class": "master", "binding": 1})) == (422, "invalid_value")
    assert code(w.mint("alice", {"class": "agent", "binding": 1, "label": ""})) == (403, "forbidden")
    assert code(w.mint("stella", {"class": "connector", "binding": {"device_id": w.dev["a"], "x": 1}})) == \
        (404, "not_found")
    assert code(w.mint("root", {"class": "agent", "label": "", "binding": {"areas": [], "access": "read"},
                                "fleet_id": "nope"})) == (422, "invalid_value")
    assert code(w.mint("root", body_of(w, "agent", fleet_id="nope", rate_limit_per_min=0))) == (404, "not_found")
    assert code(w.mint("root", body_of(w, "agent", rate_limit_per_min=0, expires_in_s=1))) == (422, "invalid_value")
    assert code(w.mint("root", body_of(w, "bridge", fleet_id=w.south, expires_in_s=1))) == (422, "fleet_mismatch")


# -- list and revoke ----------------------------------------------------------------------------------------------

def test_the_list_and_the_revoke_by_id_are_the_minters_only_and_never_show_a_secret(w):
    agent = w.agent()                                         # tok-1, root's
    bridge = w.device_token("alice", "bridge", "a")           # tok-2, alice's, north
    conn_c = w.device_token("sam", "connector", "c")          # tok-3, sam's, south
    conn_a = w.device_token("root", "connector", "a")         # tok-4, root's, north
    ids = lambda who: [t["id"] for t in w.list(who).json()["tokens"]]  # noqa: E731
    assert ids("root") == ["tok-1", "tok-4"]                  # an Instance Admin: its own only
    assert ids("rho") == []
    assert ids("alice") == ["tok-2"]
    assert ids("nora") == ids("olga") == []                   # an owner: not the assignee's or the admin's
    assert ids("sam") == ["tok-3"] and ids("carol") == []
    assert ids("dora") == ids("stella") == []
    text = w.list("root").text + w.list("alice").text + w.list("sam").text
    for s in (agent["secret"], bridge["secret"], conn_c["secret"], conn_a["secret"]):
        assert s not in text and sha(s) not in text
    assert w.dev["a"] not in w.list("nora").text
    # anyone else's token id is the answer of one that does not exist, an Instance Admin's and an owner's call
    # included, and the token is untouched
    for who, tid in (("rho", "tok-1"), ("root", "tok-2"), ("nora", "tok-2"), ("olga", "tok-4"), ("nora", "tok-1"),
                     ("alice", "tok-3"), ("stella", "tok-2"), ("root", "tok-3"), ("root", "tok-9"),
                     ("root", "tok-01"), ("root", "tok-x")):
        assert code(w.revoke(who, tid)) == (404, "not_found"), (who, tid)
    assert all(w.row(t)[0] is None for t in ("tok-1", "tok-2", "tok-3", "tok-4"))
    assert [a[1] for a in w.audit()] == ["token_minted"] * 4 and w.feed() == []


def test_a_revoke_takes_effect_at_once_once_with_its_audit_and_its_feed_row(w):
    agent = w.agent()
    bridge = w.device_token("alice", "bridge", "a")
    assert w.lookup(agent["secret"]).status_code == 200
    assert code(w.revoke("rho", "tok-1")) == (404, "not_found")   # another Instance Admin
    r = w.revoke("root", "tok-1")
    assert r.status_code == 200 and r.json()["revoked_at"] == w.now and r.json()["revoked_reason"] == "revoked"
    assert w.lookup(agent["secret"]).json() == {"reason": "unknown", "retryable": False}
    assert w.feed() == [("tok-1", "revoked")]
    again = w.revoke("root", "tok-1")
    assert again.status_code == 200 and again.json() == r.json()
    assert code(w.revoke("olga", "tok-2")) == (404, "not_found")  # an owner of the device's fleet
    assert w.revoke("alice", "tok-2").json()["revoked_reason"] == "revoked"
    with w.rig.core.read() as c:
        assert tokens_api.verify_device_token(c, bridge["secret"], "hold", w.dev["a"], w.now) is None
    assert w.feed() == [("tok-1", "revoked")]                 # a device token's signal is its socket's, not the feed
    assert w.audit()[2:] == [(w.id["root"], "token_revoked", "tok-1", "revoked", None),
                             (w.id["alice"], "token_revoked", "tok-2", "revoked", None)]


def test_a_revocation_is_final_in_the_database(w):
    w.agent()
    w.revoke("root", "tok-1")
    with pytest.raises(Exception, match="token_revoked"):
        w.c.execute("UPDATE tokens_tokens SET revoked_at = NULL, revoked_reason = NULL WHERE seq = 1")


# -- the session lookup of an agent token (draft 9) ---------------------------------------------------------------

def test_an_agent_token_looks_up_as_its_minter_with_every_other_area_forbidden(w):
    t = w.agent(areas=("devices", "events"))
    for purpose in ("read", "stream", "session"):
        r = w.lookup(t["secret"], purpose)
        assert r.status_code == 200, r.text
        c = r.json()
        assert c == {"user_id": w.id["root"], "session_ref": "tok-1", "role": "instance_admin", "break_glass": False,
                     "display_name": "Root", "expires_at": c["expires_at"], "credential": "agent_token",
                     "capabilities": {"devices": "available", "events": "available", "messaging": "forbidden",
                                      "send": "forbidden", "observations": "forbidden", "fleet": "forbidden",
                                      "admin": "forbidden"}}
        assert "csrf_token" not in c and t["secret"] not in r.text
    # an area inside the token that this core does not serve stays unavailable, never available
    t2 = w.agent(areas=("devices", "admin"))
    assert w.lookup(t2["secret"]).json()["capabilities"]["admin"] == "unavailable"


def test_a_write_lookup_with_a_read_token_is_out_of_scope_and_a_write_token_needs_no_origin_or_csrf(w):
    read, write = w.agent(access="read"), w.agent(access="write")
    assert w.lookup(read["secret"], "write").json() == {"reason": "out_of_scope", "retryable": False}
    for origin, site in ((None, None), ("https://elsewhere.example.test", "cross-site")):
        r = w.lookup(write["secret"], "write", origin=origin, sec_fetch_site=site)
        assert r.status_code == 200 and r.json()["credential"] == "agent_token"
    assert w.lookup(read["secret"], "read", origin="https://elsewhere.example.test",
                    sec_fetch_site="cross-site").status_code == 200


def test_every_unusable_token_and_every_crossed_kind_is_unknown(w):
    expired = w.agent(expires_in_s=60)
    revoked = w.agent()
    w.revoke("root", revoked["token"]["id"])
    bridge = w.device_token("alice", "bridge", "a")
    unadmin = w.agent(who="rho")
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["rho"],))
    w.rig.clock.advance(60)
    unknown = "mtk_" + "e" * 64
    live = w.agent()
    session = tx(w.c, istore.create_session, w.id["root"], int(w.rig.clock())).credential
    for cred, kind in ((expired["secret"], "agent_token"), (revoked["secret"], "agent_token"),
                       (bridge["secret"], "agent_token"), (unadmin["secret"], "agent_token"),
                       (unknown, "agent_token"), ("not-a-token", "agent_token"), (session, "agent_token"),
                       (live["secret"], "cookie"), (live["secret"], None)):
        assert w.lookup(cred, kind=kind).json() == {"reason": "unknown", "retryable": False}, (cred[:8], kind)
    assert w.lookup(live["secret"]).status_code == 200
    assert w.rig.post("/lookup", {"credential": live["secret"], "credential_kind": "bearer", "purpose": "read",
                                  "origin": None, "sec_fetch_site": None}).status_code == 422


def test_the_lookup_checks_the_token_live_each_time_with_no_cache(w):
    t = w.agent()
    assert w.lookup(t["secret"]).status_code == 200
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["root"],))
    assert w.lookup(t["secret"]).json()["reason"] == "unknown"
    w.c.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (w.id["root"],))
    assert w.lookup(t["secret"]).status_code == 200
    w.rig.clock.advance(30 * DAY - 1)
    assert w.lookup(t["secret"]).status_code == 200
    w.rig.clock.advance(1)
    assert w.lookup(t["secret"]).json()["reason"] == "unknown"


# -- later core operations carrying the token's session_ref --------------------------------------------------------

def list_devices(w, caller):
    return w.rig.post("/reader/devices/list", {"caller": caller})


def read_events(w, caller):
    return w.rig.post("/reader/events/read", {"caller": caller, "cursor": None, "wait_s": 0})


def rho_holds_devices(w):
    """rho, an Instance Admin, joins both fleets and is assigned dev_n (north) and a new dev_s (south)."""
    member(w.c, w.north, w.id["rho"], now=w.now)
    member(w.c, w.south, w.id["rho"], now=w.now)
    w.dev["s"] = device(w.c, w.south, label="s", now=w.now)
    assign(w.c, w.dev["n"], w.id["rho"], w.now)
    assign(w.c, w.dev["s"], w.id["rho"], w.now)


def test_a_core_operation_with_the_token_ref_is_scoped_by_the_token_on_every_call(w):
    rho_holds_devices(w)
    both = w.agent(who="rho", areas=("devices", "events"))
    events_only = w.agent(who="rho", areas=("events",))
    caller = w.as_token(both)
    r = list_devices(w, caller)
    assert r.status_code == 200 and {d["id"] for d in r.json()["items"]} == {w.dev["n"], w.dev["s"]}
    assert read_events(w, caller).status_code == 200
    # outside the token's areas: the same 404 as any refusal
    assert list_devices(w, w.as_token(events_only)).json() == {"code": "not_found", "retryable": False}
    assert read_events(w, w.as_token(events_only)).status_code == 200
    # another account's id beside the token's ref is no caller
    assert list_devices(w, {**caller, "user_id": w.id["root"]}).json()["code"] == "session_ended"
    # revoked, then the next call is refused
    w.revoke("rho", both["token"]["id"])
    assert list_devices(w, caller).json()["code"] == "session_ended"


def test_the_minter_losing_the_admin_flag_stops_the_token_at_the_next_call(w):
    rho_holds_devices(w)
    t = w.agent(who="rho")
    assert list_devices(w, w.as_token(t)).status_code == 200
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0, updated_at = ? WHERE account_id = ?",
                (w.now, w.id["rho"]))
    assert list_devices(w, w.as_token(t)).json()["code"] == "session_ended"
    w.c.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (w.id["rho"],))
    assert list_devices(w, w.as_token(t)).status_code == 200
    w.rig.clock.advance(30 * DAY)
    assert list_devices(w, w.as_token(t)).json()["code"] == "session_ended"


def test_a_fleet_bound_agent_token_sees_only_that_fleets_devices(w):
    rho_holds_devices(w)
    north = w.agent(who="rho", fleet_id=w.north)
    r = list_devices(w, w.as_token(north))
    assert [d["id"] for d in r.json()["items"]] == [w.dev["n"]]
    with w.rig.core.read() as c:
        allowed = access.authorize(c, access.CallerRef(**w.as_token(north)), "events.device_status", w.dev["n"],
                                   now=w.now)
        assert allowed.token.fleet_id == w.north
        with pytest.raises(access.Refused) as e:
            access.authorize(c, access.CallerRef(**w.as_token(north)), "events.device_status", w.dev["s"], now=w.now)
        assert e.value.reason == "not_found"
        s = access.scope(c, allowed)
        assert {r[0] for r in c.execute(s.sql, s.params)} == {w.dev["n"]}
    # its device_status events reach it for the fleet's devices only
    for key in ("n", "s"):
        tx(w.c, __import__("mecon_core.devices.api", fromlist=["x"]).record_device_status, w.dev[key], w.now)
    start = w.rig.post("/reader/events/read", {"caller": w.as_token(north), "cursor": "evc_0", "wait_s": 0}).json()
    seen = {e["resource_id"] for e in start["events"] if e["kind"] == "device_status"}
    assert seen == {w.dev["n"]}


def test_an_agent_tokens_rate_limit_counts_by_clock_minute(w):
    rho_holds_devices(w)
    w.rig.clock.t = (int(w.rig.clock()) // 60 + 1) * 60  # the start of a minute
    t = w.agent(who="rho", rate_limit_per_min=2)
    caller = w.as_token(t)
    assert list_devices(w, caller).status_code == 200
    w.rig.clock.advance(20)
    assert list_devices(w, caller).status_code == 200
    w.rig.clock.advance(10)
    r = list_devices(w, caller)
    assert r.status_code == 429 and r.json() == {"code": "rate_limited", "retryable": True, "retry_after_s": 30}
    assert r.headers["retry-after"] == "30"
    w.rig.clock.advance(30)
    assert list_devices(w, caller).status_code == 200
    other = w.agent(who="rho")                                 # the limit is the token's, not the account's
    assert list_devices(w, w.as_token(other)).status_code == 200


def test_last_used_moves_at_most_once_a_minute(w):
    rho_holds_devices(w)
    t = w.agent(who="rho")
    tid = t["token"]["id"]
    assert w.row(tid)[2] is None
    t0 = int(w.rig.clock())
    assert w.lookup(t["secret"]).status_code == 200
    assert w.row(tid)[2] == t0
    w.rig.clock.advance(59)
    assert list_devices(w, w.as_token(t)).status_code == 200
    assert w.lookup(t["secret"]).status_code == 200
    assert w.row(tid)[2] == t0
    w.rig.clock.advance(1)
    assert list_devices(w, w.as_token(t)).status_code == 200
    assert w.row(tid)[2] == t0 + 60
    assert w.list("rho").json()["tokens"][0]["last_used_at"] == t0 + 60


def write_route(w, monkeypatch, area="devices"):
    """A write operation (no core route writes yet): a served capability in ``area`` that changes something."""
    cap = access.Capability("test.write", "account", frozenset({"self"}), content=False, served=True, source="core",
                            area=area, write=True)
    monkeypatch.setitem(access.CAPABILITIES, "test.write", cap)

    async def answer(allowed, body):
        return 200, {"ok": True}
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, "/test/write", "testWrite", capability="test.write", request=lambda b: b, answer=answer))


def test_a_write_with_an_agent_token_is_audited_with_the_token_and_the_area(w, monkeypatch):
    write_route(w, monkeypatch)
    wt, rt = w.agent(access="write", areas=("devices",)), w.agent(access="read", areas=("devices",))
    other = w.agent(access="write", areas=("events",))
    assert w.rig.post("/test/write", {"caller": w.as_token(wt)}).status_code == 200
    assert w.rig.post("/test/write", {"caller": w.as_token(rt)}).json()["code"] == "not_found"
    assert w.rig.post("/test/write", {"caller": w.as_token(other)}).json()["code"] == "not_found"
    assert w.rig.post("/test/write", {"caller": w.ref("root")}).status_code == 200  # a session: no token entry
    writes = [a for a in w.audit() if a[1] == "token_write"]
    assert writes == [(w.id["root"], "token_write", "tok-1", None, "devices")]
    entry = tokens_api.audit_entries(w.c)[-1]
    assert entry["action"] == "token_write" and entry["token_id"] == "tok-1" and entry["area"] == "devices"


# -- cascades: in the transaction of the change, one audit entry each ---------------------------------------------

def test_disabling_an_account_revokes_every_token_it_minted_with_the_disablers_audit(w):
    a = w.agent(who="rho")
    b = w.device_token("rho", "connector", "a")
    keep = w.agent(who="root")
    tx(w.c, istore.disable, w.id["rho"], w.now, w.id["root"])
    assert w.row(a["token"]["id"])[:2] == (w.now, "account_disabled")
    assert w.row(b["token"]["id"])[:2] == (w.now, "account_disabled")
    assert w.row(keep["token"]["id"])[0] is None
    assert w.audit()[3:] == [(w.id["root"], "token_revoked", "tok-1", "account_disabled", None),
                             (w.id["root"], "token_revoked", "tok-2", "account_disabled", None)]
    assert w.feed() == [("tok-1", "revoked")]


def test_the_disable_and_its_revocations_are_one_transaction(w):
    w.agent(who="rho")
    w.c.execute("CREATE TRIGGER t_refuse BEFORE INSERT ON tokens_audit WHEN NEW.action = 'token_revoked' "
                "BEGIN SELECT RAISE(ABORT, 'test: refuse'); END")
    with pytest.raises(Exception, match="test: refuse"):
        tx(w.c, istore.disable, w.id["rho"], w.now)
    assert w.c.execute("SELECT state FROM identity_accounts WHERE account_id = ?", (w.id["rho"],)).fetchone() == \
        ("active",)
    assert w.row("tok-1")[0] is None


def test_an_owner_removed_loses_the_device_tokens_minted_for_that_fleet_only(w):
    member(w.c, w.south, w.id["nora"], "owner", now=w.now)
    t1 = w.device_token("nora", "connector", "a")       # north, nora's
    t2 = w.device_token("nora", "bridge", "n")          # north, nora's
    t3 = w.device_token("olga", "connector", "a")       # north, the other owner's
    t4 = w.device_token("nora", "connector", "c")       # south, nora's
    w.agent(who="root")                                  # tok-5, untouched
    tx(w.c, dstore.remove_role, w.north, w.id["nora"], w.now, w.id["olga"])
    assert [w.row(t["token"]["id"])[1] for t in (t1, t2, t3, t4)] == ["minter_lost_role", "minter_lost_role",
                                                                       None, None]
    lost = [a for a in w.audit() if a[1] == "token_revoked"]
    assert lost == [(w.id["olga"], "token_revoked", "tok-1", "minter_lost_role", None),
                    (w.id["olga"], "token_revoked", "tok-2", "minter_lost_role", None)]
    with w.rig.core.read() as c:
        assert tokens_api.verify_device_token(c, t3["secret"], "hold", w.dev["a"], w.now) is not None
        assert tokens_api.verify_device_token(c, t4["secret"], "hold", w.dev["c"], w.now) is not None


def test_an_owner_demoted_to_member_loses_them_too_and_a_promotion_revokes_nothing(w):
    t1 = w.device_token("olga", "connector", "a")
    tx(w.c, dstore.grant_role, w.north, w.id["dora"], "owner", w.now, w.id["nora"])
    t2 = w.device_token("dora", "connector", "a")
    tx(w.c, dstore.grant_role, w.north, w.id["olga"], "member", w.now, w.id["nora"])
    assert w.row(t1["token"]["id"])[1] == "minter_lost_role" and w.row(t2["token"]["id"])[1] is None


def test_an_ended_assignment_revokes_the_device_tokens_its_assignee_minted_for_that_device(w):
    member(w.c, w.north, w.id["alice"], "owner", now=w.now)             # alice is also an owner now
    assign(w.c, w.dev["n"], w.id["alice"], w.now)
    t1 = w.device_token("alice", "bridge", "a")                         # tok-1
    t2 = w.device_token("alice", "connector", "a")                      # tok-2
    t3 = w.device_token("alice", "bridge", "n")                         # tok-3, another device
    t4 = w.device_token("nora", "connector", "a")                       # tok-4, another minter
    t5 = w.agent(who="root")                                            # tok-5
    tx(w.c, dstore.unassign, w.dev["a"], w.now, w.id["nora"])
    assert [w.row(t["token"]["id"])[1] for t in (t1, t2, t3, t4, t5)] == ["minter_lost_role"] * 2 + [None] * 3
    assert [a for a in w.audit() if a[1] == "token_revoked"] == [
        (w.id["nora"], "token_revoked", f"tok-{i}", "minter_lost_role", None) for i in (1, 2)]
    assert w.feed() == []                                               # device tokens: their sockets' signal
    assert verify(w, t1["secret"], "hold", "a") is None and verify(w, t4["secret"], "hold", "a") is not None
    # a reassignment (an end, then a new assignment) does the same to the former assignee, for that device only
    t6 = w.device_token("alice", "bridge", "n")                         # tok-6
    tx(w.c, dstore.unassign, w.dev["n"], w.now, w.id["nora"])
    tx(w.c, dstore.assign, w.dev["n"], w.id["dora"], w.now, w.id["nora"])
    assert w.row(t3["token"]["id"])[1] == w.row(t6["token"]["id"])[1] == "minter_lost_role"
    t7 = w.device_token("dora", "bridge", "n")
    tx(w.c, dstore.unassign, w.dev["n"], w.now, w.id["nora"])
    assert w.row(t7["token"]["id"])[1] == "minter_lost_role" and w.row(t5["token"]["id"])[0] is None


def test_an_assignment_and_its_revocations_are_one_transaction(w):
    t = w.device_token("alice", "bridge", "a")
    with pytest.raises(Exception):
        def job(c):
            dstore.unassign(c, w.dev["a"], w.now, w.id["nora"])
            raise RuntimeError("the change fails after its revocations")
        tx(w.c, job)
    assert w.row(t["token"]["id"])[0] is None and verify(w, t["secret"], "hold", "a") is not None


def test_a_disable_ends_its_assignments_and_revokes_their_tokens_as_account_disabled(w):
    t = w.device_token("alice", "bridge", "a")
    tx(w.c, istore.disable, w.id["alice"], w.now, w.id["root"])
    assert w.row(t["token"]["id"])[1] == "account_disabled"
    assert [a for a in w.audit() if a[1] == "token_revoked"] == [
        (w.id["root"], "token_revoked", "tok-1", "account_disabled", None)]



def test_a_device_token_whose_minter_lost_access_shows_no_device_id_and_the_row_and_audit_keep_it(w):
    lost = w.device_token("alice", "bridge", "a")                       # tok-1: minter_lost_role
    moved = w.device_token("nora", "connector", "n")                    # tok-2: fleet_transferred
    plain = w.device_token("alice", "bridge", "a")                      # tok-3: a plain revoke, first
    retired = w.device_token("nora", "connector", "a")                  # tok-4: device_retired
    assert w.revoke("alice", "tok-3").json()["binding"] == {"device_id": w.dev["a"]}
    tx(w.c, dstore.unassign, w.dev["a"], w.now, w.id["nora"])
    tx(w.c, tokens_api.end_for_device, w.dev["a"], "device_retired", w.id["nora"], w.now)
    tx(w.c, tokens_api.end_for_fleet_transfer, w.north, w.id["nora"], w.now)
    mine = {t["id"]: t for t in w.list("alice").json()["tokens"] + w.list("nora").json()["tokens"]}
    assert (mine["tok-1"]["revoked_reason"], mine["tok-1"]["binding"]) == ("minter_lost_role", {"device_id": None})
    assert (mine["tok-2"]["revoked_reason"], mine["tok-2"]["binding"]) == ("fleet_transferred", {"device_id": None})
    assert mine["tok-3"]["binding"] == {"device_id": w.dev["a"]} and mine["tok-3"]["revoked_reason"] == "revoked"
    assert mine["tok-4"]["binding"] == {"device_id": w.dev["a"]} and mine["tok-4"]["revoked_reason"] == "device_retired"
    # the rest of the record is kept
    for t, cls in (("tok-1", "bridge"), ("tok-2", "connector")):
        assert mine[t]["class"] == cls and mine[t]["label"] and mine[t]["revoked_at"] == w.now
    assert w.revoke("alice", "tok-1").json()["binding"] == {"device_id": None}   # the revoke's answer too
    # the stored row and the audit keep the id
    stored = dict(w.c.execute("SELECT seq, device_id FROM tokens_tokens").fetchall())
    assert stored[1] == w.dev["a"] and stored[2] == w.dev["n"]
    assert json.loads(w.c.execute("SELECT binding FROM tokens_tokens WHERE seq = 1").fetchone()[0]) == {
        "device_id": w.dev["a"]}
    revoked = [e for e in tokens_api.audit_entries(w.c) if e["action"] == "token_revoked"]
    assert {e["token_id"]: e["binding"]["device_id"] for e in revoked} == {
        "tok-1": w.dev["a"], "tok-2": w.dev["n"], "tok-3": w.dev["a"], "tok-4": w.dev["a"]}
    assert lost and moved and plain and retired

def test_the_live_check_alone_stops_a_connector_whose_minter_lost_the_role_without_a_cascade(w):
    t = w.device_token("olga", "connector", "a")
    w.c.execute("UPDATE devices_fleet_roles SET role = 'member' WHERE fleet_id = ? AND account_id = ?",
                (w.north, w.id["olga"]))  # below the store: no audit entry, so no cascade
    assert w.row(t["token"]["id"])[0] is None
    with w.rig.core.read() as c:
        assert tokens_api.verify_device_token(c, t["secret"], "hold", w.dev["a"], w.now) is None
        assert tokens_api.verify_device_token(c, t["secret"], "dfu", w.dev["a"], w.now) is None


def test_a_fleet_transfer_ends_every_device_token_of_its_devices_whoever_minted_it(w):
    t1 = w.device_token("root", "connector", "a")
    t2 = w.device_token("alice", "bridge", "a")
    t3 = w.device_token("olga", "connector", "n")
    t4 = w.device_token("sam", "connector", "c")
    t5 = w.agent(who="root", fleet_id=w.north)
    ended = tx(w.c, tokens_api.end_for_fleet_transfer, w.north, w.id["nora"], w.now)
    assert ended == ["tok-1", "tok-2", "tok-3"]
    assert [w.row(t["token"]["id"])[1] for t in (t1, t2, t3, t4, t5)] == ["fleet_transferred"] * 3 + [None, None]
    assert [a for a in w.audit() if a[1] == "token_revoked"] == [
        (w.id["nora"], "token_revoked", f"tok-{i}", "fleet_transferred", None) for i in (1, 2, 3)]
    assert w.feed() == []


@pytest.mark.parametrize("reason", ["enrolment_revoked", "device_retired"])
def test_a_device_change_ends_every_token_bound_to_the_device(w, reason):
    t1 = w.device_token("alice", "bridge", "a")
    t2 = w.device_token("nora", "connector", "a")
    t3 = w.device_token("nora", "connector", "n")
    assert tx(w.c, tokens_api.end_for_device, w.dev["a"], reason, w.id["nora"], w.now) == ["tok-1", "tok-2"]
    assert [w.row(t["token"]["id"])[1] for t in (t1, t2, t3)] == [reason, reason, None]
    with pytest.raises(ValueError):
        tx(w.c, tokens_api.end_for_device, w.dev["a"], "revoked", w.id["nora"], w.now)


# -- the bridge and connector verify functions --------------------------------------------------------------------

def verify(w, secret, purpose, key):
    with w.rig.core.read() as c:
        return tokens_api.verify_device_token(c, secret, purpose, w.dev[key], int(w.rig.clock()))


def test_each_class_opens_its_own_surface_only(w):
    agent = w.agent()
    bridge = w.device_token("alice", "bridge", "a")
    conn_ = w.device_token("nora", "connector", "a")
    assert verify(w, bridge["secret"], "hold", "a").cls == "bridge"
    assert verify(w, conn_["secret"], "hold", "a").cls == "connector"
    assert verify(w, conn_["secret"], "dfu", "a").token_id == conn_["token"]["id"]
    assert verify(w, bridge["secret"], "dfu", "a") is None
    assert verify(w, agent["secret"], "hold", "a") is None and verify(w, agent["secret"], "dfu", "a") is None
    assert verify(w, bridge["secret"], "hold", "n") is None and verify(w, conn_["secret"], "dfu", "n") is None
    assert verify(w, "mtk_" + "e" * 64, "hold", "a") is None
    assert w.lookup(bridge["secret"]).json()["reason"] == "unknown"
    with pytest.raises(ValueError):
        verify(w, bridge["secret"], "api", "a")


def test_a_bridge_token_holds_while_its_minter_holds_the_device(w):
    t = w.device_token("alice", "bridge", "a")
    a = w.device_token("root", "bridge", "a")
    assert verify(w, t["secret"], "hold", "a") is not None
    # an Instance Admin's flag withdrawn without a revocation: the live check alone stops its token
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["root"],))
    assert verify(w, a["secret"], "hold", "a") is None
    w.c.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (w.id["root"],))
    assert verify(w, a["secret"], "hold", "a") is not None
    w.rig.clock.advance(DAY - 1)
    assert verify(w, t["secret"], "hold", "a") is not None
    w.rig.clock.advance(1)
    assert verify(w, t["secret"], "hold", "a") is None


def test_a_connector_token_holds_while_its_minter_is_an_owner_or_an_enabled_instance_admin(w):
    t = w.device_token("root", "connector", "a")
    assert verify(w, t["secret"], "dfu", "a") is not None
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["root"],))
    assert verify(w, t["secret"], "dfu", "a") is None and verify(w, t["secret"], "hold", "a") is None
    w.c.execute("UPDATE identity_accounts SET instance_admin = 1 WHERE account_id = ?", (w.id["root"],))
    assert verify(w, t["secret"], "hold", "a") is not None
    w.c.execute("UPDATE identity_accounts SET state = 'disabled' WHERE account_id = ?", (w.id["root"],))
    assert verify(w, t["secret"], "hold", "a") is None


def test_a_device_that_moves_or_stops_being_active_stops_its_tokens(w):
    bound = w.device_token("root", "bridge", "a", fleet_id=w.north)
    free = w.device_token("root", "bridge", "a")
    w.c.execute("UPDATE devices_devices SET fleet_id = ? WHERE device_id = ?", (w.south, w.dev["a"]))
    assert verify(w, bound["secret"], "hold", "a") is None and verify(w, free["secret"], "hold", "a") is not None
    w.c.execute("UPDATE devices_devices SET lifecycle = 'lost' WHERE device_id = ?", (w.dev["a"],))
    assert verify(w, free["secret"], "hold", "a") is None


# -- the revocation feed of expiry ---------------------------------------------------------------------------------

def test_an_expired_agent_token_goes_on_the_feed_once(w):
    w.agent(expires_in_s=60)
    w.agent()
    revoked = w.agent(expires_in_s=60)
    w.revoke("root", revoked["token"]["id"])
    w.device_token("alice", "bridge", "a", expires_in_s=60)
    w.rig.clock.advance(60)
    now = int(w.rig.clock())
    assert asyncio.run(w.rig.identity.write(lambda c: tokens_api.sweep(c, now))) == 1
    assert asyncio.run(w.rig.identity.write(lambda c: tokens_api.sweep(c, now))) == 0
    assert w.feed() == [("tok-3", "revoked"), ("tok-1", "expired")]


def test_a_revoked_devices_tokens_no_longer_authenticate_and_a_second_revoke_ends_them_again(w):
    from test_broker_admin import FakeDynsec

    from mecon_core import cli
    from mecon_core.devices import broker_admin as BA
    from mecon_core.devices import commands as dcmds
    from mecon_core.devices.api import BrokerLogins

    bridge = w.device_token("alice", "bridge", "a")
    conn = w.device_token("nora", "connector", "a")
    other = w.device_token("sam", "connector", "c")
    logins = BrokerLogins(BA.DynsecAdmin(FakeDynsec(), writer=True))
    with w.rig.core.read() as c:
        assert tokens_api.verify_device_token(c, bridge["secret"], "hold", w.dev["a"], w.now) is not None
    out = dcmds.device_revoke(w.c, logins, w.dev["a"], w.now, also=cli._end_device_tokens(w.dev["a"], False, w.now))
    assert "is revoked" in out.message
    with w.rig.core.read() as c:
        for t in (bridge, conn):
            assert tokens_api.verify_device_token(c, t["secret"], "hold", w.dev["a"], w.now) is None
        assert tokens_api.verify_device_token(c, other["secret"], "hold", w.dev["c"], w.now) is not None
    assert w.row(bridge["token"]["id"])[0] is not None
    # a second revoke changes nothing about the device but runs the token end again (nothing is left to end)
    calls = []
    end = cli._end_device_tokens(w.dev["a"], False, w.now)
    again = dcmds.device_revoke(w.c, logins, w.dev["a"], w.now, also=lambda c: calls.append(end(c)))
    assert "nothing changed" in again.message and calls == [[]]
    assert dstore.device_facts(w.c, w.dev["a"], w.now)["lifecycle"] == "revoked"


def test_a_failed_token_end_rolls_the_revocation_back(w):
    from test_broker_admin import FakeDynsec

    from mecon_core.devices import broker_admin as BA
    from mecon_core.devices import commands as dcmds
    from mecon_core.devices.api import BrokerLogins

    def boom(c):
        raise __import__("sqlite3").OperationalError("disk")
    with pytest.raises(dstore.DevicesRefused):
        dcmds.device_revoke(w.c, BrokerLogins(BA.DynsecAdmin(FakeDynsec(), writer=True)), w.dev["a"], w.now, also=boom)
    assert dstore.device_facts(w.c, w.dev["a"], w.now)["lifecycle"] == "active"
