"""The runnable public map feed: the eligibility file (failing closed), the entry point's options and the off switch.

Synthetic data only: the source names, keys and addresses are made up (documentation address ranges).
"""
import json
import logging
import os
import pathlib
import re
import subprocess
import sys
import textwrap
from datetime import timedelta

import pytest

from mecon_reader_backend import public_map, public_map_main
from mecon_reader_backend.public_map import PREFIX, Eligibility, PublicMapConfig
from mecon_reader_backend.public_map_eligibility import EligibilityFile, parse_eligibility, EligibilityRefused
from public_map_replay import PUBLIC_MAP, PublicMapWorld
from test_public_map import DESC, TX_ONE, TX_TWO, get, listed, events

KEY_A = "ab" * 32
KEY_B = "CD" * 32
GOOD = f"""
[eligibility]
sources = ["own-broker", "open-feed"]

[[eligibility.other_fleet_receiver]]
source = "open-feed"
observer_key = "{KEY_A}"
"""
GOOD_ELIGIBILITY = Eligibility(sources=frozenset({"own-broker", "open-feed"}),
                               other_fleet_receivers=frozenset({("open-feed", KEY_A.upper())}))
PROCESSING = """
[archive]
path = "/var/lib/example/archive.sqlite3"
[store]
path = "/var/lib/example/processing.sqlite3"
[sources.own-broker]
adapter = "observer_envelope"
[sources.open-feed]
adapter = "raw_hex"
"""


def write(path: pathlib.Path, text: str) -> str:
    path.write_text(textwrap.dedent(text))
    return str(path)


@pytest.fixture
def elig_path(tmp_path):
    return tmp_path / "eligibility.toml"


# ---- the eligibility file: a valid one ----

def test_a_valid_file_gives_its_eligibility(elig_path):
    assert EligibilityFile(write(elig_path, GOOD))() == GOOD_ELIGIBILITY


def test_a_change_to_a_valid_file_is_logged_once_with_counts(elig_path, caplog):
    """Each valid content is logged once, with counts only: a steady file is not logged again, a changed one is."""
    f = EligibilityFile(write(elig_path, GOOD))
    line = "public map eligibility read: "
    with caplog.at_level(logging.INFO, logger="mecon_reader_backend.public_map"):
        f(); f()
        assert caplog.text.count(line) == 1 and "2 sources, 1 other-fleet receivers" in caplog.text
        write(elig_path, "[eligibility]\nsources = []\n")
        assert f() == Eligibility()
        f()
        assert caplog.text.count(line) == 2 and "0 sources, 0 other-fleet receivers" in caplog.text
    assert KEY_A not in caplog.text and KEY_A.upper() not in caplog.text and "own-broker" not in caplog.text


def test_a_valid_file_with_only_sources_and_an_empty_list_are_read(elig_path):
    assert EligibilityFile(write(elig_path, '[eligibility]\nsources = ["own-broker"]\n'))() == \
        Eligibility(sources=frozenset({"own-broker"}))
    assert EligibilityFile(write(elig_path, "[eligibility]\nsources = []\n"))() == Eligibility()


def test_the_processing_config_admits_the_sources_it_names(tmp_path, elig_path):
    proc = write(tmp_path / "config.toml", PROCESSING)
    assert EligibilityFile(write(elig_path, GOOD), proc)() == GOOD_ELIGIBILITY


def test_the_example_file_is_valid_against_the_example_processing_config():
    here = pathlib.Path(__file__).resolve().parents[1]
    example = here / "eligibility.example.toml"
    proc = here.parent / "processing" / "config.example.toml"
    elig = EligibilityFile(str(example), str(proc))()
    assert elig.sources and elig != Eligibility()


# ---- the eligibility file: every failure publishes nothing ----

FAILING = {
    "invalid TOML": ("invalid_toml", '[eligibility\nsources = ["own-broker"]\n'),
    "not UTF-8": ("invalid_toml", b'[eligibility]\nsources = ["\xff"]\n'),
    "an unknown top-level key": ("unknown_key", '[eligibility]\nsources = ["own-broker"]\n[extra]\nx = 1\n'),
    "an unknown key in the table": ("unknown_key", '[eligibility]\nsources = ["own-broker"]\npublish_all = true\n'),
    "an unknown key in a receiver": ("unknown_key", f'[eligibility]\nsources = ["own-broker"]\n'
                                     f'[[eligibility.other_fleet_receiver]]\nsource = "own-broker"\n'
                                     f'observer_key = "{KEY_A}"\nfleet = "x"\n'),
    "a receiver without its key": ("missing_key", '[eligibility]\nsources = ["own-broker"]\n'
                                   '[[eligibility.other_fleet_receiver]]\nsource = "own-broker"\n'),
    "no eligibility table": ("no_eligibility_table", ""),
    "eligibility not a table": ("wrong_type", 'eligibility = "all"\n'),
    "no sources": ("wrong_type", "[eligibility]\n"),
    "sources a string": ("wrong_type", '[eligibility]\nsources = "own-broker"\n'),
    "a source a number": ("wrong_type", '[eligibility]\nsources = ["own-broker", 7]\n'),
    "receivers a table": ("wrong_type", '[eligibility]\nsources = ["own-broker"]\n'
                          '[eligibility.other_fleet_receiver]\nsource = "own-broker"\n'),
    "a receiver's key a number": ("wrong_type", '[eligibility]\nsources = ["own-broker"]\n'
                                  '[[eligibility.other_fleet_receiver]]\nsource = "own-broker"\nobserver_key = 5\n'),
    "a short observer key": ("bad_observer_key", f'[eligibility]\nsources = ["own-broker"]\n'
                             f'[[eligibility.other_fleet_receiver]]\nsource = "own-broker"\n'
                             f'observer_key = "{KEY_A[:62]}"\n'),
    "a long observer key": ("bad_observer_key", f'[eligibility]\nsources = ["own-broker"]\n'
                            f'[[eligibility.other_fleet_receiver]]\nsource = "own-broker"\n'
                            f'observer_key = "{KEY_A}00"\n'),
    "a non-hex observer key": ("bad_observer_key", f'[eligibility]\nsources = ["own-broker"]\n'
                               f'[[eligibility.other_fleet_receiver]]\nsource = "own-broker"\n'
                               f'observer_key = "{"zz" * 32}"\n'),
    "a source name the processor refuses": ("bad_source_name", '[eligibility]\nsources = ["Own Broker"]\n'),
}


@pytest.mark.parametrize("case", sorted(FAILING))
def test_an_invalid_file_publishes_nothing_and_logs_only_the_reason(case, elig_path, caplog):
    reason, text = FAILING[case]
    if isinstance(text, bytes):
        elig_path.write_bytes(text)
    else:
        elig_path.write_text(text + "\n# secret-marker-in-file\n")
    with caplog.at_level(logging.INFO, logger="mecon_reader_backend.public_map"):
        assert EligibilityFile(str(elig_path))() == Eligibility()
    assert f"refused, publishing nothing: {reason} (" in caplog.text
    assert "secret-marker" not in caplog.text and "own-broker" not in caplog.text and KEY_A not in caplog.text
    assert str(elig_path) not in caplog.text


def test_a_missing_file_publishes_nothing(tmp_path, caplog):
    with caplog.at_level(logging.ERROR, logger="mecon_reader_backend.public_map"):
        assert EligibilityFile(str(tmp_path / "absent.toml"))() == Eligibility()
    assert "publishing nothing: missing (FileNotFoundError)" in caplog.text


@pytest.mark.skipif(os.name != "posix" or os.geteuid() == 0, reason="needs file permissions that bind the reader")
def test_an_unreadable_file_publishes_nothing(elig_path, caplog):
    write(elig_path, GOOD)
    elig_path.chmod(0)
    try:
        with caplog.at_level(logging.ERROR, logger="mecon_reader_backend.public_map"):
            assert EligibilityFile(str(elig_path))() == Eligibility()
    finally:
        elig_path.chmod(0o600)
    assert "publishing nothing: unreadable (PermissionError)" in caplog.text


def test_a_directory_in_place_of_the_file_publishes_nothing(tmp_path):
    assert EligibilityFile(str(tmp_path))() == Eligibility()


def test_a_source_the_processing_config_does_not_name_publishes_nothing(tmp_path, elig_path, caplog):
    proc = write(tmp_path / "config.toml", PROCESSING)
    text = GOOD.replace('"own-broker", "open-feed"', '"own-broker", "open-feed", "elsewhere"')
    with caplog.at_level(logging.ERROR, logger="mecon_reader_backend.public_map"):
        assert EligibilityFile(write(elig_path, text), proc)() == Eligibility()
    assert "publishing nothing: unknown_source" in caplog.text and "elsewhere" not in caplog.text


def test_a_receiver_source_the_processing_config_does_not_name_publishes_nothing(tmp_path, elig_path):
    proc = write(tmp_path / "config.toml", PROCESSING)
    text = GOOD.replace('source = "open-feed"', 'source = "elsewhere"')
    assert EligibilityFile(write(elig_path, text))() != Eligibility()  # valid without the processing config
    assert EligibilityFile(str(elig_path), proc)() == Eligibility()


@pytest.mark.parametrize("proc_text", [None, "[sources\n", "[store]\npath = 'x'\n", "sources = 'all'\n"])
def test_a_missing_or_unusable_processing_config_publishes_nothing(tmp_path, elig_path, proc_text):
    proc = tmp_path / "config.toml"
    if proc_text is not None:
        proc.write_text(proc_text)
    assert EligibilityFile(write(elig_path, GOOD), str(proc))() == Eligibility()


def test_parse_refuses_a_document_that_is_not_a_table():
    with pytest.raises(EligibilityRefused):
        parse_eligibility(["eligibility"])


def test_a_steady_failure_is_logged_once(tmp_path, caplog):
    provider = EligibilityFile(str(tmp_path / "absent.toml"))
    with caplog.at_level(logging.ERROR, logger="mecon_reader_backend.public_map"):
        for _ in range(5):
            provider()
    assert caplog.text.count("publishing nothing") == 1


# ---- the eligibility file: read again ----

def test_an_edited_file_is_read_again(elig_path):
    provider = EligibilityFile(write(elig_path, GOOD))
    assert provider() == GOOD_ELIGIBILITY
    write(elig_path, '[eligibility]\nsources = ["own-broker"]\n')
    assert provider() == Eligibility(sources=frozenset({"own-broker"}))


def test_an_edit_that_keeps_size_and_mtime_is_still_seen_when_the_file_is_replaced(tmp_path, elig_path):
    provider = EligibilityFile(write(elig_path, '[eligibility]\nsources = ["aaaa"]\n'))
    assert provider().sources == {"aaaa"}
    st = elig_path.stat()
    new = tmp_path / "new.toml"
    write(new, '[eligibility]\nsources = ["bbbb"]\n')
    os.utime(new, ns=(st.st_atime_ns, st.st_mtime_ns))
    os.replace(new, elig_path)  # the way an editor or a deploy step swaps a file: a new inode
    assert provider().sources == {"bbbb"}


def test_a_file_that_turns_invalid_or_vanishes_after_a_good_read_publishes_nothing(elig_path):
    provider = EligibilityFile(write(elig_path, GOOD))
    assert provider() == GOOD_ELIGIBILITY
    write(elig_path, GOOD + "\nunknown = 1\n")
    assert provider() == Eligibility()
    write(elig_path, GOOD)
    assert provider() == GOOD_ELIGIBILITY
    elig_path.unlink()
    assert provider() == Eligibility()


def test_a_changed_processing_config_is_read_again(tmp_path, elig_path):
    proc = tmp_path / "config.toml"
    write(proc, PROCESSING)
    provider = EligibilityFile(write(elig_path, GOOD), str(proc))
    assert provider() == GOOD_ELIGIBILITY
    write(proc, PROCESSING.replace("[sources.open-feed]", "[sources.other-feed]"))
    assert provider() == Eligibility()


# ---- the eligibility file behind the feed ----

def world_file(world, path: pathlib.Path) -> str:
    """The world's own eligibility, written as an eligibility file."""
    e = world.eligibility
    lines = ["[eligibility]", "sources = [" + ", ".join(json.dumps(s) for s in sorted(e.sources)) + "]"]
    for source, key in sorted(e.other_fleet_receivers):
        lines += ["[[eligibility.other_fleet_receiver]]", f"source = {json.dumps(source)}",
                  f"observer_key = {json.dumps(key)}"]
    path.write_text("\n".join(lines) + "\n")
    return str(path)


@pytest.fixture
def filed(tmp_path):
    world = PublicMapWorld(DESC, tmp_path)
    path = tmp_path / "eligibility.toml"
    world.feed._eligibility = EligibilityFile(world_file(world, path))
    world.advance(15)
    return world, path


def test_the_file_drives_the_feed(filed):
    world, _ = filed
    assert TX_ONE in listed(world) and TX_TWO in listed(world)


def test_a_file_removed_after_a_good_read_revokes_everything_at_the_next_refresh(filed):
    world, path = filed
    first = world.feed.events(None)["cursor"]
    path.unlink()
    world.now += timedelta(seconds=1)
    world.feed.refresh(force=True)  # the next refresh, not the catalogue's next scheduled re-read
    assert listed(world) == {}
    revoked = {e["public_node_id"] for e in events(world, first) if e["kind"] == "node_revoked"}
    assert {TX_ONE, TX_TWO} <= revoked
    world.transmit("tx_one", ["public_obs"], 3)
    assert events(world) == []


def test_an_edit_that_drops_a_source_revokes_at_the_next_refresh(filed):
    world, path = filed
    world.eligibility = Eligibility(sources=frozenset({world.sources["owned"]}),
                                    other_fleet_receivers=world.eligibility.other_fleet_receivers)
    world_file(world, path)
    world.now += timedelta(seconds=1)
    world.feed.refresh(force=True)
    assert TX_TWO not in listed(world) and TX_ONE in listed(world)


def test_a_repaired_file_publishes_again(filed):
    world, path = filed
    good = path.read_text()
    path.write_text(good + "unknown = 1\n")
    world.now += timedelta(seconds=1)
    world.feed.refresh(force=True)
    assert listed(world) == {}
    path.write_text(good)
    world.now += timedelta(seconds=1)
    world.feed.refresh(force=True)
    assert TX_ONE in listed(world)


# ---- the entry point ----

ENV = ("MECON_PUBLIC_MAP_STORE", "MECON_PUBLIC_MAP_ELIGIBILITY_FILE", "MECON_PUBLIC_MAP_PROCESSING_CONFIG",
       "MECON_PUBLIC_MAP_HOST", "MECON_PUBLIC_MAP_PORT", "MECON_PUBLIC_MAP_TRUSTED_PROXIES", "MECON_PUBLIC_MAP_ENABLED",
       "MECON_PUBLIC_MAP_FLEET_RECEIVERS_URL", "MECON_PUBLIC_MAP_SERVICE_TOKEN_FILE")


@pytest.fixture
def clean_env(monkeypatch):
    for name in ENV:
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def test_the_defaults_are_loopback_8788_no_proxy_and_off(clean_env):
    args = public_map_main.parse(["--store", "s.sqlite", "--eligibility-file", "e.toml"])
    assert (args.store, args.eligibility_file, args.processing_config) == ("s.sqlite", "e.toml", None)
    assert (args.host, args.port, args.trusted_proxy, args.enabled) == ("127.0.0.1", 8788, [], False)
    assert (args.fleet_receivers_url, args.service_token_file) == (None, None)


def test_every_option_has_its_environment_variable(clean_env):
    clean_env.setenv("MECON_PUBLIC_MAP_STORE", "/srv/example/processing.sqlite3")
    clean_env.setenv("MECON_PUBLIC_MAP_ELIGIBILITY_FILE", "/srv/example/eligibility.toml")
    clean_env.setenv("MECON_PUBLIC_MAP_PROCESSING_CONFIG", "/srv/example/config.toml")
    clean_env.setenv("MECON_PUBLIC_MAP_HOST", "0.0.0.0")
    clean_env.setenv("MECON_PUBLIC_MAP_PORT", "9000")
    clean_env.setenv("MECON_PUBLIC_MAP_TRUSTED_PROXIES", "192.0.2.1, 198.51.100.0/24")
    clean_env.setenv("MECON_PUBLIC_MAP_ENABLED", "true")
    clean_env.setenv("MECON_PUBLIC_MAP_FLEET_RECEIVERS_URL", "http://core.invalid/fleet-receivers")
    clean_env.setenv("MECON_PUBLIC_MAP_SERVICE_TOKEN_FILE", "/srv/example/fleet-receivers.token")
    args = public_map_main.parse([])
    assert args.fleet_receivers_url == "http://core.invalid/fleet-receivers"
    assert args.service_token_file == "/srv/example/fleet-receivers.token"
    assert args.store == "/srv/example/processing.sqlite3"
    assert args.eligibility_file == "/srv/example/eligibility.toml"
    assert args.processing_config == "/srv/example/config.toml"
    assert (args.host, args.port, args.enabled) == ("0.0.0.0", 9000, True)
    assert args.trusted_proxy == ["192.0.2.1", "198.51.100.0/24"]


def test_options_win_over_the_environment(clean_env):
    clean_env.setenv("MECON_PUBLIC_MAP_ENABLED", "1")
    clean_env.setenv("MECON_PUBLIC_MAP_TRUSTED_PROXIES", "192.0.2.1")
    clean_env.setenv("MECON_PUBLIC_MAP_PORT", "9000")
    args = public_map_main.parse(["--store", "s", "--eligibility-file", "e", "--no-enabled",
                                  "--trusted-proxy", "198.51.100.7", "--trusted-proxy", "198.51.100.8",
                                  "--port", "9100"])
    assert (args.enabled, args.trusted_proxy, args.port) == (False, ["198.51.100.7", "198.51.100.8"], 9100)


@pytest.mark.parametrize("value, on", [("", False), ("0", False), ("off", False), ("FALSE", False),
                                       ("1", True), ("on", True), ("Yes", True)])
def test_the_switch_reads_the_usual_spellings(clean_env, value, on):
    clean_env.setenv("MECON_PUBLIC_MAP_ENABLED", value)
    assert public_map_main.parse(["--store", "s", "--eligibility-file", "e"]).enabled is on


@pytest.mark.parametrize("argv, env", [
    ([], {}),
    (["--store", "s"], {}),
    (["--eligibility-file", "e"], {}),
    (["--store", "s", "--eligibility-file", "e", "--trusted-proxy", "proxy.example"], {}),
    (["--store", "s", "--eligibility-file", "e", "--port", "0"], {}),
    (["--store", "s", "--eligibility-file", "e"], {"MECON_PUBLIC_MAP_ENABLED": "maybe"}),
    (["--store", "s", "--eligibility-file", "e"], {"MECON_PUBLIC_MAP_PORT": "http"}),
    (["--store", "s", "--eligibility-file", "e"], {"MECON_PUBLIC_MAP_TRUSTED_PROXIES": "192.0.2.1,nope"}),
    (["--store", "s", "--eligibility-file", "e", "--fleet-receivers-url", "http://core.invalid/f"], {}),
    (["--store", "s", "--eligibility-file", "e", "--service-token-file", "t"], {}),
    (["--store", "s", "--eligibility-file", "e", "--fleet-receivers-url", "core.invalid/f",
      "--service-token-file", "t"], {}),
])
def test_a_missing_or_malformed_option_is_refused(clean_env, argv, env):
    for k, v in env.items():
        clean_env.setenv(k, v)
    with pytest.raises(SystemExit) as e:
        public_map_main.parse(argv)
    assert e.value.code == 2


def test_the_built_feed_is_off_by_default_and_answers_404(clean_env, tmp_path):
    world = PublicMapWorld(DESC, tmp_path)
    path = world_file(world, tmp_path / "eligibility.toml")
    app, feed = public_map_main.build(public_map_main.parse(["--store", world.path, "--eligibility-file", path]))
    assert feed.enabled is False
    for op in ("/nodes", "/events"):
        r = get(app, PREFIX + op)
        assert r.status_code == 404 and r.json()["code"] == "not_found"
        assert r.headers["cache-control"] == "no-store" and "set-cookie" not in r.headers


def test_the_built_feed_serves_when_enabled_and_reads_the_file(clean_env, tmp_path):
    world = PublicMapWorld(DESC, tmp_path)
    path = world_file(world, tmp_path / "eligibility.toml")
    args = public_map_main.parse(["--store", world.path, "--eligibility-file", path, "--enabled",
                                  "--trusted-proxy", "192.0.2.1"])
    app, feed = public_map_main.build(args)
    assert feed.config.trusted_proxies == ("192.0.2.1",)
    r = get(app, PREFIX + "/nodes")
    assert r.status_code == 200 and r.headers["cache-control"] == "public, max-age=30"
    assert {n["public_node_id"] for n in r.json()["nodes"]} >= {TX_ONE, TX_TWO}
    assert get(app, PREFIX + "/events").status_code == 200


def test_the_library_default_is_off_too():
    assert PublicMapConfig().enabled is False


SRC = pathlib.Path(public_map.__file__).parent
FACADE_MODULES = ("app", "sessions", "http_lookup", "http_core", "observations", "sse", "validation", "fakes")


def test_the_entry_point_never_loads_the_facade(tmp_path):
    """Run as `python -m` would, in a fresh interpreter: build the app, serve both operations, and list what got
    imported. None of the facade's session, cookie or credential modules may be among them."""
    world = PublicMapWorld(DESC, tmp_path)
    path = world_file(world, tmp_path / "eligibility.toml")
    script = textwrap.dedent(f"""
        import asyncio, json, runpy, sys
        import httpx
        import uvicorn
        uvicorn.run = lambda app, **kw: asyncio.run(go(app))
        async def go(app):
            t = httpx.ASGITransport(app=app, client=("192.0.2.9", 40000))
            async with httpx.AsyncClient(transport=t, base_url="http://feed.test") as c:
                codes = [(await c.get("{PREFIX}" + p)).status_code for p in ("/nodes", "/events")]
            print(json.dumps({{"codes": codes, "modules": sorted(m for m in sys.modules
                                                                if m.startswith("mecon_reader_backend"))}}))
        sys.argv = ["x", "--store", {world.path!r}, "--eligibility-file", {path!r}, "--enabled"]
        try:
            runpy.run_module("mecon_reader_backend.public_map", run_name="__main__")
        except SystemExit as e:
            assert e.code == 0, e.code
    """)
    env = {k: v for k, v in os.environ.items() if not k.startswith("MECON_")}
    env["PYTHONPATH"] = str(SRC.parent) + os.pathsep + env.get("PYTHONPATH", "")
    p = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, env=env, timeout=60)
    assert p.returncode == 0, p.stderr[-2000:]
    out = json.loads(p.stdout.strip().splitlines()[-1])
    assert out["codes"] == [200, 200]
    loaded = {m.split(".")[1] for m in out["modules"] if "." in m}
    assert loaded <= {"public_map", "public_map_store", "public_map_eligibility", "public_map_main", "jsonlog"}, loaded
    assert not loaded & set(FACADE_MODULES)


# The one credential the entry point names: the path of the feed's own outbound service token for the core's fleet
# receivers operation, handed to public_map_fleet.py unread. No caller's credential is named anywhere.
SERVICE_TOKEN_OPTION = re.compile(r"service[-_]token[-_]file|SERVICE_TOKEN_FILE")


def test_the_runnable_feed_reads_no_credential():
    """The entry point and the eligibility provider, like the feed, name no caller's credential and import only the
    feed (and, for the entry point, the fleet provider and the log format, which itself imports nothing of the package)."""
    for name, allowed in (("public_map_main.py", {"public_map", "public_map_eligibility", "public_map_fleet", "jsonlog"}),
                          ("jsonlog.py", set()),
                          ("public_map_eligibility.py", {"public_map"})):
        code = re.sub(r'"""[\s\S]*?"""', "", (SRC / name).read_text())
        code = SERVICE_TOKEN_OPTION.sub("", code) if name == "public_map_main.py" else code
        if name == "jsonlog.py":  # its list of refused field names names them
            code = re.sub(r"^FORBIDDEN = .*$", "", code, flags=re.M)
        assert not re.search(r"cookie|authorization|session|token|\.headers", code, re.I), name
        imports = set(re.findall(r"^\s*from \.(\w*) import", code, re.M))
        assert imports <= allowed, (name, imports)


def test_the_package_import_loads_no_facade_module():
    p = subprocess.run([sys.executable, "-c", "import sys, mecon_reader_backend; "
                        "print(sorted(m for m in sys.modules if m.startswith('mecon_reader_backend.')))"],
                       capture_output=True, text=True, timeout=60,
                       env={**os.environ, "PYTHONPATH": str(SRC.parent)})
    assert p.returncode == 0 and p.stdout.strip() == "[]", p.stdout + p.stderr


def test_the_facade_names_still_resolve_from_the_package():
    import mecon_reader_backend as pkg
    from mecon_reader_backend.app import FacadeConfig, create_app
    assert pkg.FacadeConfig is FacadeConfig and pkg.create_app is create_app
    with pytest.raises(AttributeError):
        pkg.no_such_name  # noqa: B018


def test_an_unforeseen_error_reading_the_file_publishes_nothing(elig_path, monkeypatch, caplog):
    from mecon_reader_backend import public_map_eligibility

    def broken(raw, known=None):
        raise ValueError("synthetic detail that must not be logged")
    monkeypatch.setattr(public_map_eligibility, "parse_eligibility", broken)
    with caplog.at_level(logging.ERROR, logger="mecon_reader_backend.public_map"):
        assert EligibilityFile(write(elig_path, GOOD))() == Eligibility()
    assert "publishing nothing: error (ValueError)" in caplog.text and "synthetic detail" not in caplog.text


def test_main_runs_uvicorn_on_the_options_without_its_own_proxy_rewrite(clean_env, tmp_path, monkeypatch):
    import uvicorn
    seen = {}
    monkeypatch.setattr(uvicorn, "run", lambda app, **kw: seen.update(kw, app=app))
    monkeypatch.setattr(public_map_main, "configure", lambda *a, **kw: None)  # in this process: pytest's logging stays
    assert public_map_main.main(["--store", str(tmp_path / "s.sqlite"), "--eligibility-file", "e.toml",
                                 "--host", "192.0.2.5", "--port", "9001"]) == 0
    assert (seen["host"], seen["port"]) == ("192.0.2.5", 9001)
    # uvicorn would otherwise rewrite the peer from X-Forwarded-For before the feed's own trusted-proxy rule
    assert seen["proxy_headers"] is False
    assert seen["app"].state.feed.enabled is False


def test_the_built_feed_asks_the_core_when_given_its_url(clean_env, tmp_path):
    from mecon_reader_backend.public_map_fleet import CoreFleetEligibility, CoreFleetReceivers
    world = PublicMapWorld(DESC, tmp_path)
    path = world_file(world, tmp_path / "eligibility.toml")
    args = public_map_main.parse(["--store", world.path, "--eligibility-file", path, "--enabled",
                                  "--fleet-receivers-url", "http://core.invalid/fleet-receivers",
                                  "--service-token-file", str(tmp_path / "token")])
    _, feed = public_map_main.build(args)
    provider = feed._eligibility
    assert isinstance(provider, CoreFleetEligibility) and isinstance(provider.file, EligibilityFile)
    assert isinstance(provider.fleet, CoreFleetReceivers)
    assert (provider.fleet.url, provider.fleet.token_file) == ("http://core.invalid/fleet-receivers",
                                                               str(tmp_path / "token"))
    assert provider.file.path == path
    assert provider() == Eligibility()  # no token file: nothing is eligible
