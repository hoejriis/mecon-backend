"""The custody operator commands: ``custody kek-init|kek-rotate|kek-destroy|kek-status|job|status|audit``. Each
prints only ids, states and codes, never a key, and a refusal is on stderr (or a refusal document) with exit 1."""
from __future__ import annotations

import json

import pytest

from custody_helpers import DEPLOYMENT, INSTANCE, World, instance_seed
from devices_helpers import account, fleet
from helpers import write_toml
from mecon_core.cli import main
from mecon_core.custody import api as custody_api
from mecon_core.db import connect
from mecon_core.keyfile import write_seed_file

CONFIG = '''
[identity]
origins = ["https://reader.example.org"]
public_base_url = "https://reader.example.org/api/reader/v1"
token_file = "{tmp}/token"
hmac_key_file = "{tmp}/hmac"

[signer]
manager_key_file = "{tmp}/manager"
deployment_id = "{dep}"
authority_revision = 1

[deployment]
root_key_file = "{tmp}/root"
deployment_id = "dep_{dep}"

[endpoints]
catalogue_file = "{tmp}/catalogue.json"
instance_key_file = "{tmp}/instance.key"
instance_id = "{instance}"
'''


@pytest.fixture
def env(tmp_path, capsys):
    extra = CONFIG.format(tmp=tmp_path, dep=DEPLOYMENT[4:], instance=INSTANCE) + f'\n[custody]\nkek_dir = "{tmp_path}/keks"\n'
    cfg = write_toml(tmp_path / "c.toml", str(tmp_path / "data"), extra=extra)
    write_seed_file(str(tmp_path / "instance.key"), instance_seed(INSTANCE))
    assert main(["--config", cfg, "migrate", "up"]) == 0
    capsys.readouterr()
    conn = connect(str(tmp_path / "data" / "core.sqlite3"))
    owner = account(conn, "owner")
    f = fleet(conn, owner)
    parsed = __import__("mecon_core.config", fromlist=["load"]).load(cfg)
    custody = custody_api.load(parsed)
    w = World(conn, custody, str(tmp_path / "keks"), owner, f)
    yield cfg, w, tmp_path
    conn.close()


def run(cfg, capsys, *args):
    rc = main(["--config", cfg, *args])
    out, err = capsys.readouterr()
    return rc, out.strip(), err.strip()


def test_the_commands_take_a_key_from_nothing_to_a_held_copy_and_through_a_rotation(env, capsys):
    cfg, w, tmp = env
    assert run(cfg, capsys, "custody", "kek-init") == (0, '{"kek_generation": "kek-1"}', "")
    assert run(cfg, capsys, "custody", "kek-init")[0] == 1  # never a second first generation
    c = w.companion()
    rc, out, err = run(cfg, capsys, "custody", "job", c.device_id)
    job = json.loads(out)
    assert rc == 0 and job["state"] == "pending" and job["job_id"] == "job-1" and job["recipient"]["instance_id"] == INSTANCE
    assert run(cfg, capsys, "custody", "job", c.device_id)[1] == out  # the same job again
    ident = w.hold(c, job)
    rc, out, err = run(cfg, capsys, "custody", "status", c.device_id)
    view = json.loads(out)
    assert rc == 0 and view["state"] == "held" and err == ""
    rc, out, err = run(cfg, capsys, "custody", "kek-rotate")
    assert rc == 0 and json.loads(out) == {"kek_generation": "kek-2", "retired_kek_generation": "kek-1",
                                           "rewrapped": 1, "unreadable": 0}
    assert run(cfg, capsys, "custody", "kek-destroy", "2")[0] == 1  # the current generation
    assert run(cfg, capsys, "custody", "kek-destroy", "1")[0] == 0
    rc, out, err = run(cfg, capsys, "custody", "kek-status")
    assert [g["state"] for g in json.loads(out)["generations"]] == ["destroyed", "current"] and json.loads(out)["usable"]
    rc, out, err = run(cfg, capsys, "custody", "audit")
    kinds = [json.loads(x)["kind"] for x in out.splitlines()]
    assert kinds == ["custody_held", "kek_rotated"]
    for text in (out, err, json.dumps(view)):
        assert ident.plain.hex() not in text


def test_a_command_without_custody_configured_or_for_a_device_without_an_assignment_is_refused(env, capsys, tmp_path):
    cfg, w, tmp = env
    assert run(cfg, capsys, "custody", "kek-init")[0] == 0
    n = w.companion("bob", assigned=False)
    rc, out, err = run(cfg, capsys, "custody", "job", n.device_id)
    assert rc == 1 and "not_assigned" in err and out == ""
    assert run(cfg, capsys, "custody", "status", n.device_id)[0] == 1
    plain = write_toml(tmp / "plain.toml", str(tmp / "data"))
    rc, out, err = run(plain, capsys, "custody", "kek-status")
    assert rc == 1 and "[custody] is not configured" in err
