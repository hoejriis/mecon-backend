"""The route walker (walker.py) over the core app in the two-fleet world: every route, called as the Instance Admin,
both Fleet Owners, a member who holds nothing, the device users and a stranger, holds no canary of anyone else in an
answer or an event. Then the walker's own guarantees: a route it cannot classify fails the walk, and a route that
leaks a label, an account id or a device in an event or a cursor is caught."""
import base64
import json

import pytest
from starlette.routing import Route
from starlette.testclient import TestClient

from boundary import UNSCOPED_ROUTES
from helpers import make_cfg
from identity_helpers import BASE_URL, ORIGIN, Clock, Recorder, Rig, key_file, token_file
from isolation_world import CALLERS, World, leaked
from mecon_core import access
from mecon_core.app import create_app
from mecon_core.config import IdentityConfig
from mecon_core.identity import api as identity_api
from mecon_core.service import Core
from send_world import ports
from walker import UNSCOPED, Walker, classify, describe, prepare


@pytest.fixture
def rig(tmp_path):
    """``identity_helpers.rig`` with the send ports, so the send routes are served and walked."""
    clock = Clock()
    core = Core(make_cfg(tmp_path), clock=clock).open()
    path, token = token_file(tmp_path)
    cfg = IdentityConfig(origins=(ORIGIN,), public_base_url=BASE_URL, token_file=path,
                         hmac_key_file=key_file(tmp_path))
    mailer, send_ports = Recorder(), ports()
    ident = identity_api.Identity(core, cfg, mailer=mailer, clock=clock, sweep_s=3600)
    app = create_app(core, close_on_shutdown=False, identity=ident, sends=send_ports)
    with TestClient(app) as client:
        r = Rig(core, ident, client, token, clock, mailer)
        r.sends = send_ports
        yield r
    core.close()


@pytest.fixture
def w(rig):
    world = World(rig)
    prepare(world)
    yield world
    world.close()


# Every route of the core today and the class the walker gives it. A new route fails the walk until it is classified.
ROUTES = {
    ("/healthz", "GET", "health"), ("/readyz", "GET", "health"), ("/version", "GET", "health"),
    ("/reader/health", "GET", "health"), ("/revocations", "GET", "feed"),
    ("/lookup", "POST", "lookup"), ("/reader/login/start", "POST", "sign_in"), ("/reader/login/poll", "POST", "sign_in"),
    ("/reader/login/approve", "POST", "sign_in"), ("/reader/login/confirm", "POST", "sign_in"),
    ("/reader/devices/list", "POST", "list"), ("/reader/events/read", "POST", "events"),
    ("/reader/logout", "POST", "logout"),
    ("/reader/conversations/list", "POST", "history"), ("/reader/conversations/get", "POST", "history"),
    ("/reader/conversations/mark-read", "POST", "history"), ("/reader/messages/list", "POST", "history"),
    ("/reader/send-attempts/create", "POST", "sends"), ("/reader/send-attempts/get", "POST", "sends"),
    ("/reader/identities/list", "POST", "directory"),
    ("/reader/endpoint-discovery/catalogue", "POST", "discovery"), ("/reader/endpoint-discovery/identity", "POST", "discovery"),
    ("/reader/endpoint-discovery/exchange", "POST", "discovery"), ("/reader/endpoint-discovery/grant", "POST", "grant"),
    ("/tokens/mint", "POST", "tokens"), ("/tokens/list", "POST", "tokens"), ("/tokens/revoke", "POST", "tokens"),
    ("/coverage-sources/list", "POST", "coverage"), ("/coverage-sources/create", "POST", "coverage"),
    ("/coverage-sources/get", "POST", "coverage"), ("/coverage-sources/consent", "POST", "coverage"),
    ("/coverage-sources/withdraw", "POST", "coverage"), ("/coverage-sources/rotate", "POST", "coverage"),
    ("/coverage-sources/revoke", "POST", "coverage"),
    ("/observations/sources/list", "POST", "sources"),
    ("/observations/sources/create", "POST", "sources"),
    ("/observations/sources/action", "POST", "sources"),
    ("/operations/retention", "POST", "retention"), ("/operations/settings/preview", "POST", "retention"),
    ("/operations/settings/apply", "POST", "retention"),
    ("/reader/leases/create", "POST", "leases"), ("/reader/leases/keys", "POST", "leases"),
    ("/push-native/put", "POST", "native_push"), ("/push-native/delete", "POST", "native_push"),
    ("/diagnostics/submit", "POST", "diagnostics"),
    ("/device-management/fleets/list", "POST", "fleet_reads"), ("/device-management/fleets/accounts", "POST", "fleet_reads"),
    ("/device-management/capabilities", "POST", "fleet_reads"),
    ("/device-management/devices/read", "POST", "fleet_reads"), ("/device-management/fleets/devices", "POST", "fleet_reads"),
    ("/device-management/offers/list", "POST", "fleet_reads"),
    ("/reader/assignment-offers/list", "POST", "offers"), ("/reader/assignment-offers/decline", "POST", "offers"),
    ("/device-management/jobs/read", "POST", "job_reads"), ("/device-management/jobs/list", "POST", "job_reads"),
    ("/jobs/brokers/status", "POST", "job_reads"),
}


def test_every_route_is_walked_as_every_caller_and_no_answer_holds_another_callers_canary(w):
    rep = Walker(w).walk(w.rig.client.app)
    assert rep.problems == [] and rep.leaks == [], describe(rep)
    assert {(r.path, r.method, r.cls) for r in rep.routes} == ROUTES
    assert {c.who for c in rep.calls} == {None, *CALLERS}
    by = {(c.path, c.who): [] for c in rep.calls}
    for c in rep.calls:
        by[(c.path, c.who)].append(c)
    # The walk is not a walk of refusals: each caller signs in, looks up, lists, reads and signs out.
    for who in CALLERS:
        assert [c.status for c in by[("/reader/login/confirm", who)]] == [200], who
        assert {c.status for c in by[("/lookup", who)]} == {200}, who
        assert {c.status for c in by[("/reader/devices/list", who)]} == {200}, who
        assert {c.status for c in by[("/reader/events/read", who)]} == {200}, who
        assert [c.status for c in by[("/reader/logout", who)]] == [204], who
        # tokens: every caller lists; only the Instance Admin mints an agent token, each device holder a bridge
        # token for each device it holds; each revokes its last mint, and anyone else's token id is 404
        held = sum(w.holder(k) == who for k in w.dev)
        minted = who == "root" or held > 0
        assert [c.status for c in by[("/tokens/list", who)]] == [200], who
        assert [c.status for c in by[("/tokens/mint", who)]] == [201 if who == "root" else 403] + [201] * held, who
        others = sum(len(ids) for owner, ids in w.tokens.items() if owner != who)
        assert [c.status for c in by[("/tokens/revoke", who)]] == [200 if minted else 404] + [404] * others, who
    # coverage sources: each caller lists and reads its own source, creates one, and gets not_found (404) for every
    # other caller's source and credential on the reads and writes alike.
    n_others = len(CALLERS) - 1
    for who in CALLERS:
        assert [c.status for c in by[("/coverage-sources/list", who)]] == [200], who
        assert [c.status for c in by[("/coverage-sources/create", who)]] == [201], who
        for path in ("get", "consent", "withdraw"):
            assert [c.status for c in by[(f"/coverage-sources/{path}", who)]][1:] == [404] * n_others, (path, who)
        assert [c.status for c in by[("/coverage-sources/get", who)]][0] == 200, who
        assert [c.status for c in by[("/coverage-sources/rotate", who)]] == [201] + [404] * n_others, who
        assert [c.status for c in by[("/coverage-sources/revoke", who)]] == [200] + [404] * n_others, who
    # native push tokens: each caller's own token is its own (200, the repeat of its registration). Another caller's is
    # 409 conflict while its holder's session lives; the walk signs each caller out in turn, which removes that
    # caller's tokens, so a later caller may then take one (200: it replaces its own, as one token per installation).
    # A deregistration of another's is always 200.
    for who in CALLERS:
        puts = [c.status for c in by[("/push-native/put", who)]]
        assert puts[0] == 200 and set(puts[1:]) <= {200, 201, 409}, (who, puts)
        assert [c.status for c in by[("/push-native/delete", who)]] == [200] * n_others, who
    first = CALLERS[0]  # nobody has signed out when the first caller walks: every other token is held, so 409
    assert [c.status for c in by[("/push-native/put", first)]] == [200] + [409] * n_others
    # Each holder's list shows its own device tokens; no one else's list shows them.
    assert w.dev["a"] in "".join(c.text for c in by[("/tokens/list", "alice")])
    assert w.dev["r"] in "".join(c.text for c in by[("/tokens/list", "dora")])
    # The detector sees what a caller may see: their own device's label in the list and its id in the events.
    text = {(path, who): "".join(c.text for c in calls) for (path, who), calls in by.items()}
    assert w.label["a"] in text[("/reader/devices/list", "alice")]
    assert w.label["r"] in text[("/reader/devices/list", "dora")]
    assert w.dev["r"] in text[("/reader/events/read", "dora")] and w.dev["c"] in text[("/reader/events/read", "carol")]
    # dev_r was alice's when its first status was recorded: the read after the move shows her nothing of it.
    assert w.dev["r"] not in text[("/reader/events/read", "alice")]
    assert w.dev["a"] in text[("/reader/events/read", "alice")]
    # Each list's pages were followed: limit 1 gives alice two pages, the first with a cursor of her own.
    assert len(by[("/reader/devices/list", "alice")]) == 1 + 2


def test_the_walk_of_each_scoped_route_answers_each_caller_only_their_own_devices(w):
    rep = Walker(w).walk(w.rig.client.app)
    seen = {who: set() for who in CALLERS}
    for c in rep.calls:
        if c.path == "/reader/devices/list" and c.status == 200:
            seen[c.who] |= {d["label"] for d in json.loads(c.text)["items"]}
    assert seen == {**{who: set() for who in CALLERS}, "alice": {w.label["a"], w.label["b"]}, "dora": {w.label["r"]},
                    "carol": {w.label["c"]}}


# -- the walker's own guarantees --------------------------------------------------------------------------------------

def test_a_route_the_walker_cannot_classify_fails_the_walk(w):
    app = w.rig.client.app
    assert classify(app)[1] == []

    async def plain(request):
        return None
    app.router.routes.append(Route("/admin/accounts", plain, methods=["GET"]))
    app.router.routes.append(access.core_operation(w.rig.identity, "/reader/contacts/list", "listContacts",
                                                   capability="devices.list", request=dict, answer=None))
    _, problems = classify(app)
    assert len(problems) == 2, problems
    assert "/admin/accounts: a route the walker cannot classify" in problems[0]
    assert "operation listContacts is not classified" in problems[1]
    rep = Walker(w).walk(app)
    assert rep.problems[:2] == problems


def test_the_walkers_unscoped_paths_are_the_boundary_tests_list():
    """The routes that are not caller-scoped are one list in two places: the boundary test's (no resolver call) and
    the walker's (how each is reached). Either one growing alone fails here."""
    assert set(UNSCOPED) == UNSCOPED_ROUTES


def test_a_scoped_route_that_answers_no_caller_200_is_a_problem_not_a_clean_walk(w):
    async def answer(allowed, body):
        return 404, {"code": "not_found", "retryable": False}
    from mecon_core.devices.http import page_request
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, "/reader/devices/refused", "listDevices", capability="devices.list", request=page_request,
        answer=answer))
    rep = Walker(w).walk(w.rig.client.app)
    assert rep.leaks == []
    assert rep.problems == [f"POST /reader/devices/refused: never answered 200 to {who}" for who in CALLERS]


def leaky_list(w, path="/admin/devices"):
    """An admin-style route declared as listDevices whose answer ignores the scope: every device's label."""
    async def answer(allowed, body):
        rows = await w.rig.identity.read(lambda c: c.execute(
            "SELECT device_id, label FROM devices_devices ORDER BY device_id").fetchall())
        return 200, {"items": [{"id": d, "label": lab} for d, lab in rows], "next_cursor": None, "as_of": "x"}
    from mecon_core.devices.http import page_request
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, path, "listDevices", capability="devices.list", request=page_request, answer=answer))


def test_a_route_that_leaks_another_users_label_is_caught_for_every_caller_it_leaks_to(w):
    leaky_list(w)
    rep = Walker(w).walk(w.rig.client.app)
    leaks = [x for x in rep.leaks if "/admin/devices" in x]
    assert {x.split(" as ")[1].split(":")[0] for x in leaks} == set(CALLERS), rep.leaks
    assert not [x for x in rep.leaks if "/admin/devices" not in x]


def test_an_event_route_that_leaks_another_users_device_is_caught(w):
    async def answer(allowed, body):
        rows = await w.rig.identity.read(lambda c: c.execute(
            "SELECT seq, resource_id FROM messaging_events WHERE kind = 'device_status'").fetchall())
        return 200, {"events": [{"event_id": f"evc_{s}", "kind": "device_status", "resource_id": r} for s, r in rows],
                     "cursor": "evc_0"}
    from mecon_core.messaging.http import events_request
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, "/reader/events/unfiltered", "readEvents", capability="events.read", request=events_request,
        answer=answer))
    rep = Walker(w).walk(w.rig.client.app)
    who = {x.split(" as ")[1].split(":")[0] for x in rep.leaks if "/reader/events/unfiltered" in x}
    assert who == set(CALLERS), rep.leaks


def test_a_leak_inside_a_cursor_or_an_account_id_is_caught(w):
    def b64(s):
        return base64.urlsafe_b64encode(s.encode()).rstrip(b"=").decode()

    async def answer(allowed, body):
        hidden = b64(json.dumps({"list": "listDevices", "last_key": w.dev["c"]}))
        return 200, {"items": [], "next_cursor": None, "as_of": "x", "debug": f"{hidden}.{b64('mac' * 8)}"}
    from mecon_core.devices.http import page_request
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, "/reader/devices/cursor-leak", "listDevices", capability="devices.list",
        request=page_request, answer=answer))
    rep = Walker(w).walk(w.rig.client.app)
    who = {x.split(" as ")[1].split(":")[0] for x in rep.leaks if "/cursor-leak" in x}
    assert who == set(CALLERS) - {"carol"}, rep.leaks
    assert leaked(json.dumps({"owner": w.id["nora"]}), w.forbidden("bram")) == {w.id["nora"]}
    assert leaked(json.dumps({"owner": w.id["nora"]}), w.forbidden("nora")) == set()


def test_the_canaries_are_distinct_and_each_belongs_to_one_caller_or_no_one(w):
    canaries = w.canaries()
    # a source's id, credential id, value; a push token; a planted conversation's id, title and text; a planted send
    # attempt's id, identity, target and client id; an identity's id, name and key prefix
    assert len(canaries) == (3 * len(CALLERS) + 2 * len(w.dev) + 3 * len(w.coverage) + len(w.native)
                             + 3 * len(w.history) + 4 * len(w.attempts)
                             + 3 * len(w.identities))
    assert canaries[w.label["n"]] is None and canaries[w.label["s"]] is None
    assert canaries[w.label["r"]] == "dora" and canaries[w.dev["a"]] == "alice"
    for who in CALLERS:
        assert w.forbidden(who) == {v for v, o in canaries.items() if o != who}  # spare devices included
    assert w.forbidden(None) == set(canaries)


# -- no inheritance of private content, on every walked route ---------------------------------------------------------

def test_no_walked_route_serves_a_content_capability_to_an_owner_a_member_or_an_instance_admin(w):
    """The table test (test_access.py) on every route the walker reaches: a core_operation's capability, and the
    capabilities its answer reads (readEvents's device rows), never let a Fleet Owner, a member or an Instance Admin
    use a content row; and every capability a walked route serves allows only the assignee or the caller."""
    routes, _ = classify(w.rig.client.app)
    caps = set()
    for r in w.rig.client.app.routes:
        op = getattr(getattr(r, "endpoint", None), "core_operation", None)
        if op is not None:
            caps.add(op[1])
    assert caps == {"devices.list", "events.read", "tokens.manage", "coverage_sources.read",
                    "coverage_sources.write", "push_native.manage", "diagnostics.submit", "endpoints.grant", "fleets.list", "fleet.accounts", "device.read",
                    "assignment_offers.read", "assignment_offers.answer",
                    "fleet.inventory", "messaging.read", "messaging.mark_read", "offers.list", "jobs.read", "brokers.read",
                    "sources.read", "sources.write", "leases.issue", "leases.keys", "retention.read",
                    "retention.write", "messaging.send", "messaging.send_read"}
    caps.add("events.device_status")  # what readEvents reads for its device rows
    for name in caps:
        row = access.CAPABILITIES[name]
        if row.resource == "instance":  # the instance's own (the public observation sources): the Instance Admin's alone
            assert not row.content and row.allow == {"instance_admin"}, name
            continue
        if row.source == "device-management":  # the fleet reads: an owner's, and no content
            assert not row.content, name
            assert not row.allow & {"fleet_member", "instance_admin"}, name
            continue
        if row.resource == "instance":  # the Deployment's own status: the Instance Admin's, and no content
            assert not row.content and row.allow == {"instance_admin"}, name
            continue
        assert not row.allow & {"fleet_owner", "fleet_member", "instance_admin"}, name
        assert row.allow <= {"assigned_user", "self"}, name
    for row in access.CAPABILITIES.values():
        if row.content:
            assert not row.allow & {"fleet_owner", "fleet_member", "instance_admin"}, row.name


def fleet_read_that_embeds(w, path, operation, capability, value, **kw):
    async def answer(allowed, body):
        return 200, {"items": [], "debug": value}
    w.rig.client.app.router.routes.append(access.core_operation(
        w.rig.identity, path, operation, capability=capability, request=lambda b: b, answer=answer, **kw))


def test_a_list_of_fleets_that_embeds_a_members_name_is_caught_for_the_owner_of_that_fleet(w):
    """A Fleet Owner is shown their members' names by listFleetAccounts alone: listFleets has no such exemption."""
    fleet_read_that_embeds(w, "/device-management/fleets/leaky", "listFleets", "fleets.list", w.name["alice"])
    rep = Walker(w).walk(w.rig.client.app)
    who = {x.split(" as ")[1].split(":")[0] for x in rep.leaks if "/fleets/leaky" in x}
    assert "nora" in who, rep.leaks  # an owner of north, where alice is a member
    assert not [x for x in rep.leaks if "/fleets/leaky" not in x]


def test_a_getcapabilities_that_embeds_a_members_account_id_is_caught_for_the_owner_of_that_fleet(w):
    """getCapabilities shows an owner the device ids of their fleets, no account of another."""
    fleet_read_that_embeds(w, "/device-management/capabilities-leaky", "getCapabilities", "device.read", w.id["alice"])
    rep = Walker(w).walk(w.rig.client.app)
    who = {x.split(" as ")[1].split(":")[0] for x in rep.leaks if "capabilities-leaky" in x}
    assert "nora" in who, rep.leaks
    assert not [x for x in rep.leaks if "capabilities-leaky" not in x]


def test_the_view_of_an_offered_account_is_the_offers_made_to_it_only(w):
    assert w.offered_view("bram") == {w.dev["n"], w.label["n"], w.name["nora"]}
    assert w.offered_view("nora") == w.offered_view("alice") == w.offered_view(None) == set()


def test_the_owner_view_of_a_fleet_read_is_its_own_kind_of_value_only(w):
    assert w.owner_view("nora", "listFleets") == set()
    assert w.id["alice"] in w.owner_view("nora", "listFleetAccounts") and w.dev["a"] not in w.owner_view("nora", "listFleetAccounts")
    assert w.dev["a"] in w.owner_view("nora", "getCapabilities") and w.id["alice"] not in w.owner_view("nora", "getCapabilities")
