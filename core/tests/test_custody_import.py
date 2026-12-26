"""The import of identity secrets sealed to the core's import key (Issue #18): a row that opens, one sealed to another
key, one that opens to the wrong identity, a partial batch, a replay after destruction, and the rest of the refusals.
Every key is made up here; the sealing is written here as the current Backend would do it."""
from __future__ import annotations

import json
import logging

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from custody_helpers import DEPLOYMENT, INSTANCE, T0, make_world, new_identity
from custody_import_helpers import doc, row, seal_to
from devices_helpers import tx
from mecon_core.custody import hpke
from mecon_core.custody.keys import b64u, unb64u
from mecon_core.custody.service import CustodyRefused


@pytest.fixture
def w(tmp_path):
    world = make_world(tmp_path)
    yield world
    world.conn.close()


def new_key(w) -> str:
    return tx(w.conn, lambda c: w.custody.new_import_key(c, T0))


def run_import(w, d):
    return tx(w.conn, lambda c: w.custody.import_identities(c, d, T0))


def counts(w):
    return (w.conn.execute("SELECT count(*) FROM custody_records").fetchone()[0],
            w.conn.execute("SELECT count(*) FROM custody_wraps").fetchone()[0],
            w.conn.execute("SELECT count(*) FROM custody_audit").fetchone()[0])


def state(w):
    return w.conn.execute("SELECT state FROM custody_import_keys").fetchone()[0]


def refused(w, d) -> str:
    with pytest.raises(CustodyRefused) as e:
        run_import(w, d)
    return e.value.code


def test_a_sealed_row_opens_and_is_held_under_the_kek_and_the_key_is_destroyed(w):
    pub = new_key(w)
    a, b = new_identity(), new_identity()
    out = run_import(w, doc(pub, [row(pub, a), {**row(pub, b), "device_id": "dev-9"}]))
    assert len(out.identity_ids) == 2 and out.import_public_key == pub
    for ident, identity_id in zip((a, b), out.identity_ids):
        assert w.custody._open(w.conn, identity_id) == ident.plain  # the secret is the one sealed, wrapped at rest
        rec = w.custody.record(w.conn, identity_id)
        assert rec["state"] == "held" and rec["identity_public_key"] == ident.public_text
    assert w.custody.record(w.conn, out.identity_ids[1])["device_id"] == "dev-9"
    assert state(w) == "destroyed"
    row_ = w.conn.execute("SELECT generation, nonce, wrapped FROM custody_import_keys").fetchone()
    assert row_ == (None, None, None)  # the private half is gone from the row
    kinds = [e["kind"] for e in w.custody.audit(w.conn)]
    assert kinds.count("custody_held") == 2
    assert all("sealed" not in json.dumps(e) for e in w.custody.audit(w.conn))


def test_the_private_half_is_wrapped_at_rest_and_not_in_the_database(w):
    pub = new_key(w)
    raw = w.conn.execute("SELECT wrapped FROM custody_import_keys").fetchone()[0]
    assert len(raw) == 48 and b64u(raw) not in pub
    assert w.conn.execute("SELECT count(*) FROM custody_import_keys WHERE instr(wrapped, ?) > 0",
                          (b64u(raw).encode(),)).fetchone()[0] == 0


def test_a_file_naming_another_key_is_refused_up_front(w):
    pub = new_key(w)
    other = b64u(X25519PrivateKey.generate().public_key().public_bytes_raw())
    a = new_identity()
    assert refused(w, doc(other, [row(other, a)])) == "wrong_import_key"
    assert counts(w)[:2] == (0, 0) and state(w) == "active"
    assert pub != other


def test_a_row_sealed_to_another_key_is_named_and_nothing_is_stored(w):
    pub = new_key(w)
    other = b64u(X25519PrivateKey.generate().public_key().public_bytes_raw())
    good, bad = new_identity(), new_identity()
    out = run_import(w, doc(pub, [row(pub, good), row(other, bad)]))
    assert [(r.index, r.code) for r in out.rows] == [(1, "open_failed")]
    assert counts(w)[:2] == (0, 0) and state(w) == "active"


def test_a_row_that_opens_to_the_wrong_identity_is_key_mismatch(w):
    pub = new_key(w)
    a, b = new_identity(), new_identity()
    # b's secret sealed under a's listed public key (the info names a): opens, derives b, not a
    wrong = {"identity_public_key": a.public_text, "sealed": seal_to(pub, a, plain=b.plain)}
    out = run_import(w, doc(pub, [wrong]))
    assert [(r.index, r.code) for r in out.rows] == [(0, "key_mismatch")]
    assert counts(w)[:2] == (0, 0)
    short = {"identity_public_key": a.public_text, "sealed": seal_to(pub, a, plain=a.plain[:32])}
    assert [r.code for r in run_import(w, doc(pub, [short])).rows] == ["key_mismatch"]


def test_a_seal_made_for_another_identity_s_info_does_not_open(w):
    pub = new_key(w)
    a, b = new_identity(), new_identity()
    moved = {"identity_public_key": b.public_text, "sealed": seal_to(pub, a, info_public=a.public_text)}
    assert [r.code for r in run_import(w, doc(pub, [moved])).rows] == ["open_failed"]


def test_a_partial_batch_stores_nothing_and_names_every_bad_row(w):
    pub = new_key(w)
    ids = [new_identity() for _ in range(5)]
    other = b64u(X25519PrivateKey.generate().public_key().public_bytes_raw())
    rows = [row(pub, ids[0]), row(other, ids[1]), row(pub, ids[2]),
            {"identity_public_key": ids[3].public_text, "sealed": seal_to(pub, ids[3], plain=ids[4].plain)},
            row(pub, ids[4])]
    out = run_import(w, doc(pub, rows))
    assert [(r.index, r.code) for r in out.rows] == [(1, "open_failed"), (3, "key_mismatch")]
    assert counts(w) == (0, 0, 0) and state(w) == "active"
    # the same key still imports the corrected batch
    rows[1], rows[3] = row(pub, ids[1]), row(pub, ids[3])
    assert len(run_import(w, doc(pub, rows)).identity_ids) == 5


def test_a_replay_after_the_destruction_is_refused_and_stores_nothing(w):
    pub = new_key(w)
    a = new_identity()
    d = doc(pub, [row(pub, a)])
    run_import(w, d)
    before = counts(w)
    assert refused(w, d) == "import_key_destroyed"
    assert refused(w, doc(pub, [row(pub, new_identity())])) == "import_key_destroyed"
    assert counts(w) == before


def test_a_duplicate_malformed_and_already_held_row_are_named(w):
    pub = new_key(w)
    a, b = new_identity(), new_identity()
    rows = [row(pub, a), row(pub, a), {"identity_public_key": "short", "sealed": {}}, "x",
            {**row(pub, b), "extra": 1}, row(pub, b)]
    out = run_import(w, doc(pub, rows))
    assert [(r.index, r.code) for r in out.rows] == [(1, "duplicate"), (2, "malformed"), (3, "malformed"),
                                                      (4, "malformed")]
    run_import(w, doc(pub, [row(pub, a)]))
    pub2 = new_key(w)
    out = run_import(w, doc(pub2, [row(pub2, a)]))
    assert [(r.index, r.code) for r in out.rows] == [(0, "custody_exists")]


@pytest.mark.parametrize("bad", [None, [], {}, {"kind": "identity_import"}, "x"])
def test_a_document_of_the_wrong_shape_is_malformed(w, bad):
    new_key(w)
    assert refused(w, bad) == "malformed"


def test_a_document_with_no_rows_or_another_deployment_is_refused(w):
    pub = new_key(w)
    assert refused(w, doc(pub, [])) == "malformed"
    assert refused(w, doc(pub, [row(pub, new_identity())], deployment_id="dep_" + "cd" * 16)) == "foreign_deployment"
    assert state(w) == "active"


def test_a_second_import_key_is_refused_while_one_is_active_but_a_new_one_follows_a_destroyed_one(w):
    pub = new_key(w)
    with pytest.raises(CustodyRefused) as e:
        new_key(w)
    assert e.value.code == "import_key_active"
    assert tx(w.conn, lambda c: w.custody.destroy_import_key(c, T0)) == pub
    with pytest.raises(CustodyRefused) as e:
        tx(w.conn, lambda c: w.custody.destroy_import_key(c, T0))
    assert e.value.code == "no_import_key"
    assert refused(w, doc(pub, [row(pub, new_identity())])) == "import_key_destroyed"
    assert new_key(w) != pub


def test_no_usable_kek_means_no_key_and_no_import(w, tmp_path):
    pub = new_key(w)
    import os
    for g in w.custody.keks.generations():
        os.unlink(os.path.join(w.kek_dir, f"kek-{g}.key"))
    assert refused(w, doc(pub, [row(pub, new_identity())])) == "custody_unavailable"
    tx(w.conn, lambda c: w.custody.destroy_import_key(c, T0))
    with pytest.raises(CustodyRefused) as e:
        new_key(w)
    assert e.value.code == "custody_unavailable"


def test_a_kek_rotation_keeps_the_import_key_usable_and_a_needed_generation_is_not_destroyed(w):
    pub = new_key(w)
    a = new_identity()
    w.custody.rotate_kek(w.conn, T0 + 1)
    assert w.conn.execute("SELECT generation FROM custody_import_keys").fetchone()[0] == 2
    # the old generation is retired and nothing needs it: destroyed; the import key must still open
    w.custody.destroy_kek(w.conn, 1, T0 + 2)
    assert len(run_import(w, doc(pub, [row(pub, a)])).identity_ids) == 1


def test_a_generation_only_the_import_key_needs_is_not_destroyed(w):
    new_key(w)
    # wrapped under a retired generation, nothing else uses it: the key alone keeps that generation
    w.conn.execute("UPDATE custody_keks SET state = 'retired' WHERE state = 'current'")
    w.conn.execute("INSERT INTO custody_keks (generation, state, created_at, changed_at) VALUES (9, 'current', 0, 0)")
    w.conn.commit()
    gen = w.conn.execute("SELECT generation FROM custody_import_keys WHERE state = 'active'").fetchone()[0]
    with pytest.raises(CustodyRefused) as e:
        w.custody.destroy_kek(w.conn, gen, T0 + 4)
    assert e.value.code == "kek_needed"


def test_nothing_secret_is_logged_or_printed(w, caplog, capsys):
    pub = new_key(w)
    ids = [new_identity() for _ in range(3)]
    gen, nonce, wrapped = w.conn.execute("SELECT generation, nonce, wrapped FROM custody_import_keys").fetchone()
    from mecon_core.custody import kek as kekmod
    priv = kekmod.unwrap(w.custody.keks.read(gen), gen, "import-key-1", INSTANCE, nonce, wrapped)
    assert priv is not None
    with caplog.at_level(logging.DEBUG):
        run_import(w, doc(pub, [row(pub, i) for i in ids]))
    text = caplog.text + capsys.readouterr().out + capsys.readouterr().err
    secrets_ = [priv] + [i.plain for i in ids] + [i.plain[:32] for i in ids]
    for s in secrets_:
        assert b64u(s) not in text and s.hex() not in text


def test_the_info_of_an_import_seal_is_the_domain_the_deployment_and_the_identity_joined_by_bars():
    assert hpke.import_info(DEPLOYMENT, "abc") == b"mecon-identity-import/1|" + DEPLOYMENT.encode() + b"|abc"
