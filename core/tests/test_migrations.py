"""Per-module migrations: recorded with checksums; a changed step or a newer database is refused; up, down and up
again leave the same schema."""
import sqlite3

import pytest

from helpers import raw, schema
from mecon_core import migrations as M
from mecon_core.db import connect
from mecon_core.registry import MODULES

A = M.ModuleSpec("alpha", (
    M.Step(1, "CREATE TABLE alpha_parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
           "DROP TABLE alpha_parent;"),
    M.Step(2, "CREATE TABLE alpha_child (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES alpha_parent (id));\n"
              "CREATE INDEX alpha_child_pid ON alpha_child (pid);\n"
              "CREATE TRIGGER alpha_t AFTER INSERT ON alpha_child BEGIN\n  UPDATE alpha_parent SET name = name;\nEND;",
           "DROP TRIGGER alpha_t;\nDROP INDEX alpha_child_pid;\nDROP TABLE alpha_child;"),
))
B = M.ModuleSpec("beta", (M.Step(1, "CREATE TABLE beta_x (a);", "DROP TABLE beta_x;"),))


@pytest.fixture
def db(tmp_path):
    path = str(tmp_path / "core.sqlite3")
    conn = connect(path)
    M.ensure_framework(conn)
    yield conn, path
    conn.close()


def test_steps_are_recorded_with_their_checksums(db):
    conn, _ = db
    assert M.up(conn, A, clock=lambda: 42) == [1, 2]
    rows = conn.execute("SELECT module, version, checksum, applied_at FROM schema_migrations").fetchall()
    assert rows == [("alpha", 1, A.step(1).checksum, 42), ("alpha", 2, A.step(2).checksum, 42)]
    M.verify(conn, [A])
    assert M.up(conn, A) == []


def test_up_down_up_leaves_the_same_schema(db):
    conn, path = db
    fresh = schema(path)
    M.up(conn, A)
    M.up(conn, B)
    first = schema(path)
    assert M.down(conn, A, 0) == [2, 1]
    M.down(conn, B, 0)
    assert schema(path) == fresh
    M.up(conn, A, to=1)
    M.up(conn, A)
    M.up(conn, B)
    assert schema(path) == first
    assert conn.execute("SELECT count(*) FROM schema_migrations").fetchone()[0] == 3


def test_the_real_modules_go_up_down_and_up_to_the_same_schema(db):
    conn, path = db
    fresh = schema(path)
    for m in MODULES:
        M.up(conn, m)
    first = schema(path)
    for m in reversed(MODULES):
        M.down(conn, m, 0)
    assert schema(path) == fresh
    for m in MODULES:
        M.up(conn, m)
    assert schema(path) == first
    M.verify(conn, MODULES)


def test_a_changed_up_script_is_refused(db):
    conn, _ = db
    M.up(conn, A)
    edited = M.ModuleSpec("alpha", (M.Step(1, A.step(1).up.replace("NOT NULL", ""), A.step(1).down), A.step(2)))
    with pytest.raises(M.MigrationRefused, match="alpha 1 has changed"):
        M.verify(conn, [edited])


def test_a_changed_down_script_is_refused(db):
    conn, _ = db
    M.up(conn, A)
    edited = M.ModuleSpec("alpha", (A.step(1), M.Step(2, A.step(2).up, "DROP TABLE alpha_child;")))
    with pytest.raises(M.MigrationRefused, match="alpha 2 has changed"):
        M.verify(conn, [edited])


def test_a_tampered_record_is_refused(db):
    conn, _ = db
    M.up(conn, A)
    conn.execute("UPDATE schema_migrations SET checksum = ? WHERE version = 1", ("0" * 64,))
    with pytest.raises(M.MigrationRefused, match="has changed"):
        M.verify(conn, [A])


def test_a_step_above_the_codes_head_is_refused(db):
    conn, _ = db
    M.up(conn, A)
    older = M.ModuleSpec("alpha", (A.step(1),))
    with pytest.raises(M.MigrationRefused, match="newer than this code: alpha step 2 is applied, this code's head is 1"):
        M.verify(conn, [older])


def test_a_module_the_code_does_not_have_is_refused(db):
    conn, _ = db
    M.up(conn, B)
    with pytest.raises(M.MigrationRefused, match="newer than this code: it has steps of module 'beta'"):
        M.verify(conn, [A])


def test_a_gap_in_the_applied_steps_is_refused(db):
    conn, _ = db
    M.up(conn, A)
    conn.execute("DELETE FROM schema_migrations WHERE version = 1")
    with pytest.raises(M.MigrationRefused, match="gap"):
        M.verify(conn, [A])


def test_a_failing_step_leaves_neither_its_schema_nor_its_record(db):
    conn, path = db
    bad = M.ModuleSpec("gamma", (M.Step(1, "CREATE TABLE gamma_a (a);\nCREATE TABLE gamma_a (a);", "DROP TABLE gamma_a;"),))
    before = schema(path)
    with pytest.raises(sqlite3.OperationalError):
        M.up(conn, bad)
    assert schema(path) == before and M.current(conn, "gamma") == 0


def test_steps_must_be_numbered_in_order():
    with pytest.raises(ValueError):
        M.ModuleSpec("x", (M.Step(2, "SELECT 1;", "SELECT 1;"),))
    with pytest.raises(ValueError):
        M.ModuleSpec("x", (M.Step(1, "CREATE TABLE (", "SELECT 1;"),))


def test_out_of_range_targets_are_refused(db):
    conn, _ = db
    M.up(conn, A, to=1)
    with pytest.raises(ValueError):
        M.up(conn, A, to=3)
    with pytest.raises(ValueError):
        M.up(conn, A, to=0)
    with pytest.raises(ValueError):
        M.down(conn, A, 2)


def test_a_file_without_the_framework_tables_has_nothing_applied(tmp_path):
    conn = raw(str(tmp_path / "x.sqlite3"))
    assert M.applied(conn) == {} and M.current(conn, "alpha") == 0
    M.verify(conn, [A])


def test_every_real_module_has_a_public_interface_and_a_migration_set():
    assert [m.name for m in MODULES] == ["messaging", "identity", "devices", "observations", "federation", "operations",
                                         "tokens", "jobs", "coverage_sources", "custody", "leases",
                                         "diagnostics"]
    assert {m.name: m.head for m in MODULES} == {"messaging": 5, "identity": 5, "devices": 10, "observations": 3,
                                                  "federation": 4, "operations": 4, "tokens": 1, "jobs": 10,
                                                  "coverage_sources": 1, "custody": 4, "leases": 1, "diagnostics": 1}
    assert all(m.file == "core" for m in MODULES)


# ---- a step that rebuilds a table ------------------------------------------------------------------------------------

_PARENT = M.Step(1, "CREATE TABLE gamma_p (id INTEGER PRIMARY KEY, note TEXT NOT NULL);\n"
                    "CREATE TABLE gamma_c (id INTEGER PRIMARY KEY, p INTEGER NOT NULL REFERENCES gamma_p (id));\n"
                    "CREATE TRIGGER gamma_c_names_p BEFORE INSERT ON gamma_c\n"
                    "WHEN NEW.p > (SELECT max(id) FROM gamma_p)\n"
                    "BEGIN SELECT RAISE(ABORT, 'no_parent'); END;",
                 "DROP TRIGGER gamma_c_names_p; DROP TABLE gamma_c; DROP TABLE gamma_p;")
_LOOSEN = ("CREATE TABLE gamma_p_rebuilt (id INTEGER PRIMARY KEY, note TEXT);\n"
           "INSERT INTO gamma_p_rebuilt (id, note) SELECT id, note FROM gamma_p;\n"
           "DROP TABLE gamma_p;\n"
           "ALTER TABLE gamma_p_rebuilt RENAME TO gamma_p;")
_TIGHTEN = ("CREATE TABLE gamma_p_rebuilt (id INTEGER PRIMARY KEY, note TEXT NOT NULL);\n"
            "INSERT INTO gamma_p_rebuilt (id, note) SELECT id, note FROM gamma_p;\n"
            "DROP TABLE gamma_p;\n"
            "ALTER TABLE gamma_p_rebuilt RENAME TO gamma_p;")


def _gamma(conn, step2: M.Step) -> M.ModuleSpec:
    spec = M.ModuleSpec("gamma", (_PARENT, step2))
    M.ensure_framework(conn)
    M.up(conn, spec, to=1)
    conn.execute("INSERT INTO gamma_p (id, note) VALUES (1, 'a'), (2, 'b')")
    conn.execute("INSERT INTO gamma_c (id, p) VALUES (10, 1), (11, 2)")
    return spec


def test_a_rebuild_step_keeps_rows_and_keys_and_turns_the_pragmas_back(tmp_path):
    conn = connect(str(tmp_path / "g.sqlite3"))
    spec = _gamma(conn, M.Step(2, _LOOSEN, _TIGHTEN, rebuild=True))
    assert M.up(conn, spec) == [2]
    assert conn.execute("SELECT * FROM gamma_p ORDER BY id").fetchall() == [(1, "a"), (2, "b")]
    assert conn.execute("SELECT * FROM gamma_c ORDER BY id").fetchall() == [(10, 1), (11, 2)]
    conn.execute("INSERT INTO gamma_p (id, note) VALUES (3, NULL)")  # the column lost its NOT NULL
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    assert conn.execute("PRAGMA legacy_alter_table").fetchone()[0] == 0
    with pytest.raises(sqlite3.IntegrityError):  # foreign keys hold again after the step
        conn.execute("INSERT INTO gamma_c (id, p) VALUES (12, 99)")
    conn.execute("DELETE FROM gamma_p WHERE id = 3")
    assert M.down(conn, spec, 1) == [2]
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    conn.close()


def test_a_rebuild_that_breaks_a_foreign_key_is_refused_and_changes_nothing(tmp_path):
    conn = connect(str(tmp_path / "g.sqlite3"))
    breaking = _LOOSEN.replace("SELECT id, note FROM gamma_p", "SELECT id, note FROM gamma_p WHERE id = 1")
    spec = _gamma(conn, M.Step(2, breaking, _TIGHTEN, rebuild=True))
    with pytest.raises(M.MigrationRefused, match="foreign key"):
        M.up(conn, spec)
    assert M.current(conn, "gamma") == 1
    assert conn.execute("SELECT count(*) FROM gamma_p").fetchone()[0] == 2
    with pytest.raises(sqlite3.IntegrityError):  # the NOT NULL is still there: nothing changed
        conn.execute("INSERT INTO gamma_p (id, note) VALUES (3, NULL)")
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    assert conn.execute("PRAGMA legacy_alter_table").fetchone()[0] == 0
    conn.close()


def test_without_the_rebuild_mark_the_same_step_is_refused_by_the_foreign_keys(tmp_path):
    conn = connect(str(tmp_path / "g.sqlite3"))
    spec = _gamma(conn, M.Step(2, _LOOSEN, _TIGHTEN))
    with pytest.raises(sqlite3.Error):
        M.up(conn, spec)
    assert M.current(conn, "gamma") == 1 and conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    conn.close()


def test_a_rebuild_step_is_refused_inside_an_open_transaction_and_its_mark_is_in_the_checksum(tmp_path):
    conn = connect(str(tmp_path / "g.sqlite3"))
    spec = _gamma(conn, M.Step(2, _LOOSEN, _TIGHTEN, rebuild=True))
    conn.execute("BEGIN")
    with pytest.raises(M.MigrationRefused, match="inside a transaction"):
        M.up(conn, spec)
    conn.execute("ROLLBACK")
    assert M.current(conn, "gamma") == 1
    assert M.Step(2, _LOOSEN, _TIGHTEN, rebuild=True).checksum != M.Step(2, _LOOSEN, _TIGHTEN).checksum
    conn.close()
