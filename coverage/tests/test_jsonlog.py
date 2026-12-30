"""The JSON log lines (``jsonlog.py``): the shape, what is kept out, and which loggers write at which level."""
import ast
import io
import json
import logging
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from mecon_coverage import jsonlog
from mecon_coverage.server import ConfigError, read_config

PACKAGE = "mecon_coverage"
SRC = Path(jsonlog.__file__).parent


@pytest.fixture
def lines():
    """``lines(level, **options)`` configures logging to a buffer, as in a fresh process, and returns a reader of its parsed
    lines. Afterwards logging is as it was: another test may have run uvicorn, which sets its own loggers."""
    loggers = [logging.getLogger(n) for n in (None, PACKAGE, "uvicorn", "uvicorn.error")]
    before = [(x, x.level, x.propagate) for x in loggers]
    for x in loggers[1:]:
        x.setLevel(logging.NOTSET)
        x.propagate = True

    def start(level="info", **options):
        out = io.StringIO()
        jsonlog.configure(level, PACKAGE, stream=out, **options)
        return lambda: [json.loads(x) for x in out.getvalue().splitlines()]
    yield start
    for h in [h for h in logging.getLogger().handlers if isinstance(h.formatter, jsonlog.JsonFormatter)]:
        logging.getLogger().removeHandler(h)
    for x, level, propagate in before:
        x.setLevel(level)
        x.propagate = propagate


def test_a_line_has_the_time_level_logger_message_and_the_calls_fields(lines):
    read = lines()
    logging.getLogger(PACKAGE + ".part").warning("broker %s lost", "b1", extra={"broker": "b1", "count": 2,
                                                                              "none": None})
    [line] = read()
    assert isinstance(line.pop("ts"), float)
    assert line == {"level": "warn", "logger": PACKAGE + ".part", "msg": "broker b1 lost", "broker": "b1", "count": 2,
                    "none": None}


def test_one_event_is_one_line_whatever_it_holds(lines):
    read = lines()
    log = logging.getLogger(PACKAGE)
    log.info("a\n{\"level\":\"error\"}", extra={"text": "b\nc"})
    try:
        raise RuntimeError("boom")
    except RuntimeError:
        log.exception("failed")
    first, second = read()
    assert (first["level"], first["text"]) == ("info", "b\nc")
    assert second["level"] == "error" and "RuntimeError: boom" in second["exc"]


def test_a_field_named_like_a_credential_keeps_its_line_and_loses_its_value(lines):
    read = lines()
    logging.getLogger(PACKAGE).info("x", extra={
        "service_token": "s3cret", "NodeKey": "s3cret", "raw": b"s3cret", "long": "a" * 500})
    [line] = read()
    assert line["service_token"] == line["NodeKey"] == "<refused>"
    assert line["raw"] == "<6 bytes>" and line["long"] == "a" * 200 + "..."
    assert "s3cret" not in json.dumps(line)


@pytest.mark.parametrize("level,written", [("debug", ["debug", "info", "warn", "error"]),
                                           ("info", ["info", "warn", "error"]),
                                           ("warn", ["warn", "error"]), ("error", ["error"])])
def test_the_level_is_the_lowest_of_the_services_own_lines(lines, level, written):
    read = lines(level)
    log = logging.getLogger(PACKAGE + ".part")
    log.debug("x"), log.info("x"), log.warning("x"), log.error("x")
    assert [x["level"] for x in read()] == written


def test_a_library_never_writes_below_warn(lines):
    """httpx names whole URLs at info; httpcore names headers at debug."""
    read = lines("debug")
    for name in ("httpx", "httpcore.http11", "websockets.server"):
        logging.getLogger(name).debug("x"), logging.getLogger(name).info("x"), logging.getLogger(name).warning("kept")
    assert [(x["logger"], x["msg"]) for x in read()] == [
        (n, "kept") for n in ("httpx", "httpcore.http11", "websockets.server")]


def test_the_server_has_its_own_floor(lines):
    read = lines("debug")
    logging.getLogger("uvicorn.error").debug("no")
    logging.getLogger("uvicorn.error").info("yes", extra={"color_message": "\x1b[1myes"})
    read_warn = lines("debug", server_level="warn")
    logging.getLogger("uvicorn.error").info("no")
    logging.getLogger("uvicorn.error").warning("yes")
    assert [(x["msg"], "color_message" in x) for x in read()] == [("yes", False)]  # and nothing after it was replaced
    assert [x["msg"] for x in read_warn()] == ["yes"]


def test_no_log_call_uses_a_field_name_that_is_refused_or_taken():
    """A refused name would log no value; one that a record already has (``name``, ``args``) raises at the call."""
    seen = 0
    for path in SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text("utf-8"))):
            for kw in node.keywords if isinstance(node, ast.Call) else ():
                if kw.arg == "extra" and isinstance(kw.value, ast.Dict):
                    for key in kw.value.keys:
                        seen += 1
                        taken = jsonlog._STANDARD | {"ts", "level", "logger", "msg", "exc"}
                        assert key.value not in taken, (path.name, key.value)
                        assert not any(w in key.value.lower() for w in jsonlog.FORBIDDEN), (path.name, key.value)
    assert seen or PACKAGE == "mecon_coverage"


@pytest.mark.parametrize("config,said", [(None, True), ("info", True), ("error", False)])
def test_the_service_logs_json_lines_at_the_configured_level(tmp_path, config, said):
    """With no config the service starts off, says why, and logs at info."""
    path = tmp_path / "config.json"
    if config is not None:
        (tmp_path / "authority.json").write_text('{"deployment_id":"dep_test","credentials":[],"sources":[]}')
        path.write_text(json.dumps({"store_dir": str(tmp_path / "store"), "authority_file": str(tmp_path / "authority.json"),
                                    "log_level": config}))
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = dict(os.environ, PYTHONPATH=str(SRC.parent), MECON_COVERAGE_CONFIG=str(path), MECON_COVERAGE_HOST="127.0.0.1",
               MECON_COVERAGE_PORT=str(port))
    p = subprocess.Popen([sys.executable, "-m", PACKAGE], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    try:
        for _ in range(300):
            try:
                socket.create_connection(("127.0.0.1", port), 0.2).close()
                break
            except OSError:
                assert p.poll() is None, p.stderr.read()
                time.sleep(0.05)
    finally:
        p.terminate()
        err = p.communicate(timeout=30)[1]
    lines = [json.loads(x) for x in err.splitlines()]
    assert any(x["logger"] == "uvicorn.error" and "running on" in x["msg"] for x in lines) is said
    assert [x["level"] for x in lines if x["msg"] == "coverage service off: no config file"] == (["warn"] if config is None else [])


def test_an_unknown_level_keeps_the_service_off(tmp_path):
    path = tmp_path / "config.json"
    for level in ("loud", 1):
        path.write_text(json.dumps({"store_dir": "s", "authority_file": "a", "log_level": level}))
        with pytest.raises(ConfigError, match="log_level is not debug, info, warn or error"):
            read_config(str(path))
