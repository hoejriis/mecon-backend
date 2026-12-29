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

from mecon_reader_backend import jsonlog

PACKAGE = "mecon_reader_backend"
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


@pytest.mark.parametrize("module,options,first", [
    ("mecon_reader_backend", ["--core-url", "http://core.invalid:9", "--token-file", "t"],
     "core http://core.invalid:9: HTTP session lookup, reader core and token adapters"),
    ("mecon_reader_backend.public_map", ["--store", "s.sqlite", "--eligibility-file", "e.toml"],
     "public map feed off (both operations answer 404; --enabled switches it on); store opened read-only"),
])
def test_a_served_process_logs_only_json_lines_at_the_configured_level(module, options, first):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    env = {k: v for k, v in os.environ.items() if not k.startswith("MECON_")} | {"PYTHONPATH": str(SRC.parent)}
    for level in ("info", "error"):
        p = subprocess.Popen([sys.executable, "-m", module, *options, "--port", str(port), "--log-level", level], env=env,
                             stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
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
        assert [x["msg"] for x in lines][:1] == ([first] if level == "info" else [])
        if level == "info":
            assert any(x["logger"] == "uvicorn.error" and "running on" in x["msg"] for x in lines)


@pytest.mark.parametrize("module,variable", [("mecon_reader_backend", "MECON_READER_LOG_LEVEL"),
                                             ("mecon_reader_backend.public_map", "MECON_PUBLIC_MAP_LOG_LEVEL")])
def test_an_unknown_level_is_a_usage_error_also_from_the_variable(module, variable):
    env = {k: v for k, v in os.environ.items() if not k.startswith("MECON_")} | {"PYTHONPATH": str(SRC.parent), variable: "loud"}
    p = subprocess.run([sys.executable, "-m", module, "--core-url", "http://core.invalid", "--token-file", "t"]
                       if module == "mecon_reader_backend" else
                       [sys.executable, "-m", module, "--store", "s", "--eligibility-file", "e"],
                       env=env, capture_output=True, text=True, timeout=30)
    assert p.returncode == 2 and variable in p.stderr
