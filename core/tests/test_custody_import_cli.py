"""The import commands (Issue #18): ``custody import-key-new|import|import-key-destroy``. They print the import key's
public key, ids, indexes and codes; never a secret."""
from __future__ import annotations

import json
import logging

from custody_helpers import DEPLOYMENT, new_identity
from custody_import_helpers import doc, row
from mecon_core.custody.keys import b64u
from test_custody_cli import env, run  # noqa: F401  (the fixture and the runner of the custody CLI tests)


def key_new(cfg, capsys) -> str:
    assert run(cfg, capsys, "custody", "kek-init")[0] == 0
    return json.loads(run(cfg, capsys, "custody", "import-key-new")[1])["import_public_key"]


def write(tmp, d, name="import.json"):
    f = tmp / name
    f.write_text(json.dumps(d))
    return str(f)


def test_the_key_command_prints_only_the_public_key_and_a_second_one_is_refused(env, capsys):
    cfg, w, tmp = env
    assert run(cfg, capsys, "custody", "kek-init")[0] == 0
    rc, out, err = run(cfg, capsys, "custody", "import-key-new")
    assert rc == 0 and err == "" and list(json.loads(out)) == ["import_public_key"]
    assert len(json.loads(out)["import_public_key"]) == 43
    rc, out, err = run(cfg, capsys, "custody", "import-key-new")
    assert rc == 1 and out == "" and "import_key_active" in err


def test_an_import_stores_the_identities_destroys_the_key_and_prints_no_secret(env, capsys, caplog):
    cfg, w, tmp = env
    pub = key_new(cfg, capsys)
    ids = [new_identity() for _ in range(2)]
    f = write(tmp, doc(pub, [row(pub, i) for i in ids]))
    with caplog.at_level(logging.DEBUG):
        rc, out, err = run(cfg, capsys, "custody", "import", f)
    assert rc == 0 and json.loads(out)["imported"] == 2
    for i in ids:
        assert b64u(i.plain) not in out + err + caplog.text and i.plain.hex() not in out + err + caplog.text
        assert b64u(i.plain[:32]) not in out + err + caplog.text
    rc, out, err = run(cfg, capsys, "custody", "import", f)  # the replay
    assert rc == 1 and "import_key_destroyed" in err
    assert run(cfg, capsys, "custody", "import-key-destroy")[0] == 1  # nothing active any more


def test_a_failed_batch_prints_each_row_and_stores_nothing(env, capsys):
    cfg, w, tmp = env
    pub = key_new(cfg, capsys)
    a, b = new_identity(), new_identity()
    bad = {"identity_public_key": a.public_text, "sealed": row(pub, b)["sealed"]}
    f = write(tmp, doc(pub, [row(pub, new_identity()), bad, {"identity_public_key": "x"}]))
    rc, out, err = run(cfg, capsys, "custody", "import", f)
    assert rc == 1 and json.loads(out) == {"kind": "import_refusal", "code": "rows_refused", "rows": [
        {"index": 1, "code": "open_failed"}, {"index": 2, "code": "malformed"}]}
    assert w.conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0] == 0
    assert run(cfg, capsys, "custody", "import-key-destroy")[0] == 0  # the key survived the failed batch


def test_a_missing_file_and_a_foreign_file_are_refused(env, capsys):
    cfg, w, tmp = env
    pub = key_new(cfg, capsys)
    rc, out, err = run(cfg, capsys, "custody", "import", str(tmp / "nope.json"))
    assert rc == 1 and "malformed" in err
    other = b64u(bytes(range(32)))
    rc, out, err = run(cfg, capsys, "custody", "import", write(tmp, doc(other, [row(other, new_identity())])))
    assert rc == 1 and "wrong_import_key" in err
