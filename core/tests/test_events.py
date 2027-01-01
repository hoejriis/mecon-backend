"""The core's own last log events (``logring.py``, ``events.py``): what the ring keeps and leaves out, that reading on from
an answer misses nothing, who may read it, and the presence and job lines written for it, once their change is committed."""
import json
import logging

import pytest

from broker_world import World
from devices_helpers import migrated
from identity_helpers import rig  # noqa: F401
from mecon_core import events, logring
from mecon_core.db import after_commit, transaction
from mecon_core.logring import Ring
from tokens_world import TokenWorld

NAME = "mecon_core"


@pytest.fixture
def log():
    """``log(size, clock)``: a ring on the package's logger at info, as the served process has it."""
    logger = logging.getLogger(NAME)
    before, level = list(logger.handlers), logger.level
    logger.setLevel(logging.INFO)

    def start(size=100, clock=None):
        ring = logring.attach(NAME, size)
        if clock is not None:
            ring._clock = clock
        return ring
    yield start
    logger.handlers[:] = before
    logger.setLevel(level)


def say(msg="x", *args, level=logging.INFO, name=NAME + ".part", **fields):
    logging.getLogger(name).log(level, msg, *args, extra=fields)


def msgs(answer):
    return [e["msg"] for e in answer["events"]]


# -- the ring ---------------------------------------------------------------------------------------------------------

def test_an_event_has_the_log_lines_members_and_its_fields_apart(log):
    ring = log()
    say("broker %s lost", "b1", level=logging.WARNING, broker="b1", count=2)
    [e] = ring.read()["events"]
    assert e.pop("ts") > 0
    assert e == {"level": "warn", "logger": NAME + ".part", "msg": "broker b1 lost", "fields": {"broker": "b1", "count": 2}}


def test_no_credential_no_traceback_and_no_library_line_is_kept(log):
    ring = log()
    say("a", api_token="s3cret-value", raw=b"s3cret-value")
    try:
        raise RuntimeError("s3cret-value")
    except RuntimeError:
        logging.getLogger(NAME).exception("b")
    logging.getLogger("httpx").warning("GET https://host/?q=s3cret-value")
    logging.getLogger(NAME).debug("s3cret-value")
    out = ring.read()
    assert msgs(out) == ["a", "b"] and "s3cret-value" not in str(out)
    assert out["events"][0]["fields"] == {"api_token": "<refused>", "raw": "<12 bytes>"}
    assert out["events"][1]["fields"] == {"exc_type": "RuntimeError"}


def test_an_event_is_bounded(log):
    ring = log()
    say("m" * 5000, **{f"f{i:03}": "v" * 5000 for i in range(100)})
    [e] = ring.read()["events"]
    assert len(e["msg"]) == logring.MAX_MSG + 3 and len(e["fields"]) == logring.MAX_FIELDS
    assert all(len(v) <= 203 for v in e["fields"].values())


def test_a_value_that_json_or_utf8_cannot_carry_does_not_spoil_the_answers_that_hold_it(log):
    ring = log()
    # Kept from pytest's own log capture: a captured lone surrogate cannot be sent from an xdist worker (execnet refuses
    # strings that are not UTF-8), which ends the run with no report. The ring hears the record on its own logger.
    package = logging.getLogger(NAME)
    package.propagate = False
    try:
        say("a \ud800 b", ratio=float("nan"), high=float("inf"), text="\udfff", **{"n\ud800": 1.5})
    finally:
        package.propagate = True
    [e] = ring.read()["events"]
    json.dumps(e, allow_nan=False, ensure_ascii=False).encode("utf-8")
    assert e["msg"] == "a ? b" and e["fields"] == {"ratio": "nan", "high": "inf", "text": "?", "n?": 1.5}


def test_the_ring_keeps_the_newest_and_says_from_when_it_holds_everything(log):
    ring = log(size=3)
    for i in range(3):
        say(f"e{i}")
    full = ring.read()
    assert msgs(full) == ["e0", "e1", "e2"] and full["held_from"] == full["started_at"]
    say("e3")
    after = ring.read()
    assert msgs(after) == ["e1", "e2", "e3"] and after["started_at"] == full["started_at"]
    assert full["events"][0]["ts"] < after["held_from"] <= after["events"][0]["ts"]


def test_reading_on_from_an_answer_returns_every_event_once(log):
    now = [1_900_000_000.0]
    ring = log(clock=lambda: now[0])  # a clock that stands still: the times must still move
    seen, since = [], 0
    for round_ in range(6):
        for i in range(5):
            record = logging.LogRecord(NAME, logging.INFO, "", 0, f"{round_}.{i}", (), None)
            record.created = now[0]
            ring.handle(record)
        while True:
            out = ring.read(since_us=logring.to_us(since), limit=2)
            seen += msgs(out)
            assert out["through"] >= since
            since = out["through"]
            if not out["events"]:
                break
    assert seen == [f"{r}.{i}" for r in range(6) for i in range(5)]


def test_an_event_written_after_an_answer_is_later_than_it_even_when_its_time_was_taken_before(log):
    ring = log(clock=lambda: 1_900_000_100.0)
    through = ring.read()["through"]
    late = logging.LogRecord(NAME, logging.INFO, "", 0, "late", (), None)
    late.created = 1_900_000_050.0  # its call began before the read, and it reached the ring after
    ring.handle(late)
    assert msgs(ring.read(since_us=logring.to_us(through))) == ["late"]


def test_the_filters_match_a_field_exactly_and_through_stops_at_the_last_event_of_a_full_page(log):
    ring = log()
    for d, r in (("dev_a", "r1"), ("dev_ab", "r1"), ("dev_a", "r2"), (None, "r1")):
        say(f"{d}/{r}", **({"device": d} if d else {}), request_id=r)
    assert msgs(ring.read(device="dev_a")) == ["dev_a/r1", "dev_a/r2"]
    assert msgs(ring.read(request_id="r1")) == ["dev_a/r1", "dev_ab/r1", "None/r1"]
    assert msgs(ring.read(device="dev_a", request_id="r2")) == ["dev_a/r2"]
    page = ring.read(device="dev_a", limit=1)
    assert msgs(page) == ["dev_a/r1"] and page["through"] == page["events"][-1]["ts"]


def test_a_second_attach_replaces_the_first(log):
    old, new = log(), log()
    say("once")
    assert msgs(old.read()) == [] and msgs(new.read()) == ["once"]


# -- who may read it --------------------------------------------------------------------------------------------------

ASK = {"since": None, "device": None, "request_id": None, "limit": 10}


@pytest.fixture
def w(rig, log):  # noqa: F811
    world = TokenWorld(rig)
    world.ring = log()
    rig.client.app.router.routes.append(events.route(rig.identity, world.ring))
    yield world
    world.close()


def ask(w, caller, **kw):
    return w.rig.post(events.PATH, {"caller": caller, **ASK, **kw})


def bearer(w, **kw):
    return w.as_token(w.agent("root", **kw))


def test_an_instance_admin_reads_the_events_and_no_other_account_does(w):
    say("hello", device="dev_1")
    r = ask(w, w.ref("root"))
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store" and "hello" in msgs(r.json())
    assert set(r.json()) == {"started_at", "held_from", "through", "events"}
    for who in ("nora", "alice", "stella"):  # a Fleet Owner, a member, an account with no relation
        r = ask(w, w.ref(who))
        assert (r.status_code, r.json()) == (403, {"code": "forbidden", "retryable": False})
    r = ask(w, w.ref(None))
    assert (r.status_code, r.json()["code"]) == (403, "session_ended")


def test_an_admin_who_lost_the_role_is_refused_at_once(w):
    caller = w.ref("rho")
    assert ask(w, caller).status_code == 200
    w.c.execute("UPDATE identity_accounts SET instance_admin = 0 WHERE account_id = ?", (w.id["rho"],))
    assert ask(w, caller).status_code == 403


def test_a_token_needs_the_admin_area_and_may_be_read_only(w):
    assert ask(w, bearer(w, areas=("admin",), access="read")).status_code == 200
    every_other = ("devices", "messaging", "send", "events", "observations", "fleet")
    r = ask(w, bearer(w, areas=every_other, access="write"))
    assert (r.status_code, r.json()["code"]) == (403, "forbidden")


def test_a_token_that_names_a_fleet_does_not_read_the_whole_instance(w):
    r = ask(w, bearer(w, areas=("admin", "fleet"), access="read", fleet_id=w.north))
    assert (r.status_code, r.json()["code"]) == (403, "forbidden")


def test_the_route_needs_the_service_token(w):
    r = w.rig.client.post(events.PATH, json={"caller": w.ref("root"), **ASK})
    assert (r.status_code, r.json()) == (401, {"code": "service_unauthorized"})


@pytest.mark.parametrize("bad", [{"limit": 0}, {"limit": 1001}, {"limit": True}, {"limit": None}, {"since": -1}, {"since": "1"},
                                 {"since": True}, {"since": 1e12}, {"device": ""}, {"device": 7}, {"request_id": "x" * 129},
                                 {"more": 1}])
def test_a_request_that_breaks_the_schema_is_malformed(w, bad):
    r = ask(w, w.ref("root"), **bad)
    assert (r.status_code, r.json()["code"]) == (422, "malformed_request")


def test_the_request_s_filters_and_limit_reach_the_ring(w):
    for i in range(4):
        say(f"a{i}", device="dev_a", request_id=f"r{i}")
    say("b", device="dev_b")
    out = ask(w, w.ref("root"), device="dev_a", limit=2).json()
    assert msgs(out) == ["a0", "a1"]
    assert msgs(ask(w, w.ref("root"), device="dev_a", since=out["through"]).json()) == ["a2", "a3"]
    assert msgs(ask(w, w.ref("root"), request_id="r3").json()) == ["a3"]


# -- the lines written for it -----------------------------------------------------------------------------------------

def test_a_line_after_commit_is_written_only_when_the_transaction_commits(tmp_path):
    c, said = migrated(str(tmp_path / "x.sqlite3")), []
    with transaction(c):
        after_commit(c, lambda: said.append(c.in_transaction))
        assert said == []
    assert said == [False]
    with pytest.raises(RuntimeError), transaction(c):
        after_commit(c, lambda: said.append("rolled back"))
        raise RuntimeError
    with transaction(c):
        pass
    assert said == [False]
    c.close()


@pytest.fixture
def bw(tmp_path):
    world = World(str(tmp_path / "core.sqlite3"))
    world.attach()
    yield world
    world.conn.close()


def of(ring, *names):
    return [tuple(e["fields"].get(n) for n in names) for e in ring.read(limit=1000)["events"]]


def presence_lines(ring):
    return [x for x in of(ring, "device", "state", "broker", "job") if x[0] and x[1] in ("online", "offline")]


def test_presence_is_logged_when_it_changes_and_not_when_it_is_repeated(bw, log):
    ring = log()
    d = bw.devices[bw.dev]
    d.connect("cloud")
    for _ in range(3):
        bw.later(60)
        d.status()
    assert presence_lines(ring) == [(bw.dev, "online", "cloud", None)]
    bw.worker.broker_lost("cloud", [bw.dev])
    bw.worker.broker_lost("cloud", [bw.dev])
    assert presence_lines(ring) == [(bw.dev, "online", "cloud", None), (bw.dev, "offline", "cloud", None)]


def test_a_device_back_after_its_status_went_stale_is_logged_as_online_again(bw, log):
    ring = log()
    bw.worker.presence(bw.dev, True, "device", "cloud")
    bw.later(601)
    bw.worker.presence(bw.dev, True, "device", "cloud")
    assert [x[1] for x in presence_lines(ring)] == ["online", "online"]


def test_a_late_offline_from_the_old_broker_changes_and_logs_nothing(bw, log):
    ring = log()
    bw.worker.presence(bw.dev, True, "device", "cloud")
    assert bw.worker.presence(bw.dev, False, "device", "proxy") == "ignored"
    assert [x[1] for x in presence_lines(ring)] == ["online"]


def test_each_state_of_a_job_is_logged_with_its_device_and_reason_and_never_its_command(bw, log):
    ring = log()
    bw.devices[bw.dev].connect("cloud")
    job = bw.job()
    bw.worker.step()
    bw.later(10_000)
    bw.worker.step()
    lines = [x for x in of(ring, "job", "device", "state", "reason") if x[2] in ("accepted", "dispatched", "unknown")]
    assert lines == [(job, bw.dev, "accepted", None), (job, bw.dev, "dispatched", None),
                     (job, bw.dev, "unknown", "abandon_deadline")]
    assert all(set(e["fields"]) <= {"job", "device", "state", "reason", "broker", "request"} for e in ring.read()["events"])


def test_a_job_that_rolled_back_with_its_transaction_is_not_logged(bw, log):
    ring = log()
    with pytest.raises(RuntimeError), transaction(bw.conn):
        bw.job()
        raise RuntimeError
    assert of(ring, "job") == []
