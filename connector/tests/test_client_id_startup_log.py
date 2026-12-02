"""The start-up log names the MQTT client id each broker gets."""

import json
import pathlib
import subprocess
import sys

SRC = pathlib.Path(__file__).resolve().parents[1] / "src"

CONFIG = """
[device]
mode = "companion"
select = {{ by_id = "usb-NOT_PRESENT-*" }}
[mqtt]
topic_root = "test/clientid"
{client_id}
[[mqtt.brokers]]
name = "one"
host = "127.0.0.1"
port = 9
tls = false
insecure_allow_plain = true
username = "mecon-aaaa1111"
[[mqtt.brokers]]
name = "two"
host = "127.0.0.1"
port = 9
tls = false
insecure_allow_plain = true
username = "mecon-bbbb2222"
[health]
enabled = false
"""


def run(tmp_path, client_id, stop_after=2.0):
    cfg = tmp_path / "c.toml"
    cfg.write_text(CONFIG.format(client_id=client_id))
    code = ("import sys, threading, signal, os, time;"
            "t = threading.Timer(%s, lambda: os.kill(os.getpid(), signal.SIGTERM)); t.daemon = True; t.start();"
            "from mecon_connector.__main__ import main; sys.exit(main(['--config', %r]))" % (stop_after, str(cfg)))
    return subprocess.run([sys.executable, "-c", code], env={"PYTHONPATH": str(SRC), "PYTHONDONTWRITEBYTECODE": "1", "PATH": "/usr/bin:/bin"},
                          capture_output=True, text=True, timeout=30)


def test_the_start_up_log_names_the_client_id_of_each_broker(tmp_path):
    p = run(tmp_path, "")
    lines = [json.loads(ln) for ln in (p.stdout + p.stderr).splitlines() if ln.startswith("{")]
    ids = {e["broker"]: e["client_id"] for e in lines if e.get("event") == "broker_client_id"}
    assert ids == {"one": "mecon-aaaa1111", "two": "mecon-bbbb2222"}, p.stdout + p.stderr


def test_a_client_id_that_differs_from_the_logins_stops_the_start(tmp_path):
    p = run(tmp_path, 'client_id = "mecon-aaaa1111"')
    assert p.returncode == 2 and "client id is now the broker login" in p.stderr
