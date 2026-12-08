"""Fleet membership asked of the core (public_map_fleet.py): who counts, and every way the answer fails closed.

Synthetic data only: the keys, source names and token are made up.
"""
import json
import logging
import re

import httpx
import pytest

from mecon_reader_backend import public_map_fleet
from mecon_reader_backend.public_map import Eligibility
from mecon_reader_backend.public_map_fleet import (CoreFleetEligibility, CoreFleetReceivers, FleetRefused,
                                                   parse_answer)
from public_map_replay import PublicMapWorld
from test_public_map import DESC, listed, events

URL = "http://core.invalid/fleet-receivers"
TOKEN = "synthetic-service-token-0123456789"
OWN = "a1" * 32
OTHER = "b2" * 32
FREE = "c3" * 32
SOURCES = frozenset({"own-broker", "open-feed"})


def answer(own=(OWN,), fleeted=(OWN, OTHER), version="v1"):
    return {"version": version, "own": list(own), "fleeted": list(fleeted)}


class Core:
    """A scripted core: each call pops the next response (status, body) or raises the next exception."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        status, body = r
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        return httpx.Response(status, content=body or b"")


@pytest.fixture
def token_file(tmp_path):
    p = tmp_path / "service-token"
    p.write_text(TOKEN + "\n")
    p.chmod(0o600)
    return p


def receivers(core: Core, token_file) -> CoreFleetReceivers:
    return CoreFleetReceivers(URL, str(token_file), client=httpx.Client(transport=httpx.MockTransport(core)))


def refused(fn) -> str:
    with pytest.raises(FleetRefused) as e:
        fn()
    return e.value.reason


# ---- who counts ----

def core_elig(own=(OWN,), fleeted=(OWN, OTHER), **kw) -> Eligibility:
    return Eligibility(sources=SOURCES, own_fleet_receivers=frozenset(own), fleeted_receivers=frozenset(fleeted), **kw)


def test_a_receiver_of_the_owners_fleet_counts():
    assert core_elig().admits("own-broker", OWN) and core_elig().admits("open-feed", OWN.upper())


def test_a_receiver_of_another_owners_fleet_does_not_count():
    assert not core_elig().admits("own-broker", OTHER) and not core_elig().admits("open-feed", OTHER.upper())


def test_a_receiver_in_no_fleet_counts_on_an_operated_or_approved_source():
    assert core_elig().admits("own-broker", FREE) and core_elig().admits("open-feed", FREE)


def test_a_receiver_in_no_fleet_does_not_count_on_any_other_source():
    assert not core_elig().admits("some-other-feed", FREE)
    assert not core_elig().admits("some-other-feed", OWN)


@pytest.mark.parametrize("observer", ["gw12", "a-gateway-name", "a1" * 31, "a1" * 33, "a1" * 31 + "zz"])
def test_with_the_core_a_receiver_not_named_by_a_public_key_cannot_be_placed_and_does_not_count(observer):
    assert not core_elig().admits("own-broker", observer)
    assert Eligibility(sources=SOURCES).admits("own-broker", observer)  # without the core, only the file's rule


def test_the_files_deny_list_still_applies_beside_the_core():
    e = core_elig(other_fleet_receivers=frozenset({("open-feed", FREE)}))
    assert not e.admits("open-feed", FREE) and e.admits("own-broker", FREE)


def test_without_a_core_answer_only_the_files_rule_applies():
    assert Eligibility(sources=SOURCES).admits("own-broker", OTHER)


# ---- the answer ----

def test_a_valid_answer_gives_both_sets(token_file):
    core = Core((200, answer()))
    own, fleeted = receivers(core, token_file)()
    assert own == {OWN.upper()} and fleeted == {OWN.upper(), OTHER.upper()}
    assert core.requests[0].headers["authorization"] == f"Bearer {TOKEN}"
    assert "if-none-match" not in core.requests[0].headers


def test_the_token_file_is_read_again_at_every_call(token_file):
    core = Core((200, answer()), (200, answer()))
    r = receivers(core, token_file)
    r()
    token_file.write_text("synthetic-rotated-token\n")
    r()
    assert core.requests[1].headers["authorization"] == "Bearer synthetic-rotated-token"


def test_a_304_reuses_the_answer_the_core_just_confirmed(token_file):
    core = Core((200, answer(version="v7")), (304, None))
    r = receivers(core, token_file)
    first = r()
    assert r() == first
    assert core.requests[1].headers["if-none-match"] == '"v7"'


def test_a_304_with_no_answer_kept_fails_closed(token_file):
    assert refused(receivers(Core((304, None)), token_file)) == "not_modified_without_answer"


def test_a_failure_drops_the_kept_answer_so_a_later_304_fails_closed(token_file):
    core = Core((200, answer()), (503, b'{"error":"core_unavailable"}'), (304, None))
    r = receivers(core, token_file)
    r()
    assert refused(r) == "status_503"
    assert refused(r) == "not_modified_without_answer"
    assert "if-none-match" not in core.requests[2].headers


def test_a_receiver_that_joins_another_fleet_stops_counting_at_the_next_answer(token_file):
    core = Core((200, answer(fleeted=(OWN,), version="v1")), (200, answer(fleeted=(OWN, FREE), version="v2")))
    elig = CoreFleetEligibility(lambda: Eligibility(sources=SOURCES), receivers(core, token_file))
    assert elig().admits("open-feed", FREE)
    assert not elig().admits("open-feed", FREE)


@pytest.mark.parametrize("status", [401, 403, 404, 500, 503, 301])
def test_any_status_but_200_or_304_fails_closed(token_file, status):
    assert refused(receivers(Core((status, answer())), token_file)) == f"status_{status}"


def test_a_timeout_fails_closed(token_file):
    assert refused(receivers(Core(httpx.ReadTimeout("slow")), token_file)) == "timeout"


def test_a_connection_error_fails_closed(token_file):
    assert refused(receivers(Core(httpx.ConnectError("down")), token_file)) == "unreachable"


def test_an_answer_over_the_byte_bound_fails_closed(token_file, monkeypatch):
    monkeypatch.setattr(public_map_fleet, "MAX_BYTES", 100)
    body = json.dumps(answer()).encode()
    assert len(body) > 100
    assert refused(receivers(Core((200, body)), token_file)) == "too_large"


def test_an_answer_at_the_byte_bound_is_read(token_file, monkeypatch):
    body = json.dumps(answer()).encode()
    monkeypatch.setattr(public_map_fleet, "MAX_BYTES", len(body))
    assert receivers(Core((200, body)), token_file)()[0] == {OWN.upper()}


def test_an_answer_that_is_not_json_fails_closed(token_file):
    assert refused(receivers(Core((200, b"<html>")), token_file)) == "not_json"


@pytest.mark.parametrize("raw,reason", [
    ([], "wrong_type"),
    ({"version": "v", "own": []}, "missing_key"),
    ({"version": "v", "fleeted": []}, "missing_key"),
    ({"own": [], "fleeted": []}, "missing_key"),
    ({**answer(), "extra": 1}, "unknown_key"),
    ({**answer(), "version": ""}, "wrong_type"),
    ({**answer(), "version": 3}, "wrong_type"),
    ({**answer(), "own": OWN}, "wrong_type"),
    ({**answer(), "fleeted": None}, "wrong_type"),
    ({**answer(), "fleeted": [OWN, 7]}, "wrong_type"),
    (answer(fleeted=(OWN, "b2" * 31)), "bad_key"),
    (answer(fleeted=(OWN, OTHER + "00")), "bad_key"),
    (answer(own=("zz" * 32,), fleeted=("zz" * 32,)), "bad_key"),
    (answer(own=(OWN,), fleeted=(OTHER,)), "own_not_fleeted"),
])
def test_an_answer_not_as_documented_fails_closed(raw, reason):
    with pytest.raises(FleetRefused) as e:
        parse_answer(raw)
    assert e.value.reason == reason


def test_a_set_over_the_key_bound_fails_closed(monkeypatch):
    monkeypatch.setattr(public_map_fleet, "MAX_KEYS", 2)
    assert parse_answer(answer(own=(), fleeted=(OWN, OTHER)))[2] == {OWN.upper(), OTHER.upper()}
    with pytest.raises(FleetRefused) as e:
        parse_answer(answer(own=(), fleeted=(OWN, OTHER, FREE)))
    assert e.value.reason == "too_many"
    with pytest.raises(FleetRefused) as e:
        parse_answer(answer(own=(OWN, OTHER, FREE), fleeted=(OWN, OTHER, FREE)))
    assert e.value.reason == "too_many"


def test_a_missing_or_empty_token_file_fails_closed_without_asking(token_file, tmp_path):
    core = Core()
    assert refused(CoreFleetReceivers(URL, str(tmp_path / "none"), client=httpx.Client(
        transport=httpx.MockTransport(core)))) == "token_unreadable"
    token_file.write_text("  \n")
    assert refused(receivers(core, token_file)) == "token_empty"
    assert core.requests == []


# ---- the provider the feed calls ----

def test_the_provider_puts_the_files_sources_beside_the_cores_sets(token_file):
    file_elig = Eligibility(sources=SOURCES, other_fleet_receivers=frozenset({("open-feed", FREE)}))
    elig = CoreFleetEligibility(lambda: file_elig, receivers(Core((200, answer())), token_file))()
    assert elig == Eligibility(sources=SOURCES, other_fleet_receivers=frozenset({("open-feed", FREE)}),
                               own_fleet_receivers=frozenset({OWN}), fleeted_receivers=frozenset({OWN, OTHER}))


def test_a_refused_core_answer_makes_nothing_eligible(token_file):
    elig = CoreFleetEligibility(lambda: Eligibility(sources=SOURCES), receivers(Core((503, b"")), token_file))
    assert elig() == Eligibility()


def test_an_unforeseen_error_makes_nothing_eligible():
    def boom():
        raise ZeroDivisionError
    assert CoreFleetEligibility(lambda: Eligibility(sources=SOURCES), boom)() == Eligibility()


def test_a_refused_eligibility_file_makes_nothing_eligible(token_file):
    elig = CoreFleetEligibility(lambda: Eligibility(), receivers(Core((200, answer())), token_file))
    assert elig() == Eligibility()


def test_the_log_names_reasons_and_counts_never_a_key_or_the_token(token_file, caplog):
    caplog.set_level(logging.INFO, logger="mecon_reader_backend.public_map")
    core = Core((200, answer()), (401, b'{"error":"service_unauthorized"}'), (200, answer()))
    elig = CoreFleetEligibility(lambda: Eligibility(sources=SOURCES), receivers(core, token_file))
    elig(), elig(), elig()
    text = caplog.text
    assert "1 own, 2 in any fleet" in text and "status_401" in text
    for secret in (TOKEN, OWN, OTHER, OWN.upper(), OTHER.upper()):
        assert secret not in text


# ---- in the feed ----

def test_in_the_feed_a_receiver_joining_another_fleet_revokes_what_only_it_heard(tmp_path, token_file):
    world = PublicMapWorld(DESC, tmp_path)
    _, obs_key = world.observers["other_party_obs"]
    file_elig = Eligibility(sources=world.eligibility.sources)  # the file no longer names that receiver
    core = Core((200, answer(own=(), fleeted=(), version="v1")),
                (200, answer(own=(), fleeted=(obs_key,), version="v2")),
                (200, answer(own=(obs_key,), fleeted=(obs_key,), version="v3")))
    world.feed._eligibility = CoreFleetEligibility(lambda: file_elig, receivers(core, token_file))
    other_party = DESC["nodes"]["other_party"]["key"]
    world.advance(15)
    assert other_party in listed(world)  # its receiver is in no fleet: it counts
    cursor = world.feed.events(None)["cursor"]
    world.advance(15)
    assert other_party not in listed(world)  # its receiver joined another owner's fleet
    assert {"kind": "node_revoked", "public_node_id": other_party} in events(world, cursor)
    world.advance(15)
    assert other_party in listed(world)  # the receiver's fleet is now one of the owner's


def test_the_fleet_provider_reads_no_callers_credential():
    """The provider's only credential is its own outbound service token, from its own file: it never sees a request
    the feed serves, so it imports nothing of the web framework, the facade or the feed's request handling."""
    code = (public_map_fleet.__file__ and open(public_map_fleet.__file__).read())
    code = re.sub(r'"""[\s\S]*?"""', "", code)
    assert not re.search(r"cookie|session|starlette|request\.headers|x-forwarded", code, re.I)
    assert set(re.findall(r"^\s*from \.(\w*) import", code, re.M)) <= {"public_map"}


def test_the_contracts_example_answers_are_read_as_documented():
    import pathlib
    fixtures = pathlib.Path(__file__).resolve().parents[2] / "contracts" / "fleet-receivers" / "v1" / "fixtures"
    version, own, fleeted = parse_answer(json.loads((fixtures / "answer.json").read_text()))
    assert own and own <= fleeted and len(fleeted) == 2 and version
    assert parse_answer(json.loads((fixtures / "answer-empty.json").read_text()))[1:] == (frozenset(), frozenset())


@pytest.mark.parametrize("mode", [0o640, 0o604, 0o644, 0o660])
def test_a_token_file_others_can_read_fails_closed_without_asking(token_file, mode):
    core = Core()
    token_file.chmod(mode)
    assert refused(receivers(core, token_file)) == "token_mode"
    assert core.requests == []


def test_an_owner_only_token_file_is_used(token_file):
    token_file.chmod(0o400)
    assert receivers(Core((200, answer())), token_file)()[0] == {OWN.upper()}
