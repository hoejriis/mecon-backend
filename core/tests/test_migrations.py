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
                                         "tokens", "jobs", "coverage_sources", "custody", "diagnostics"]
    assert {m.name: m.head for m in MODULES} == {"messaging": 2, "identity": 3, "devices": 4, "observations": 2,
                                                  "federation": 3, "operations": 2, "tokens": 1, "jobs": 4,
                                                  "coverage_sources": 1, "custody": 3, "diagnostics": 1}
    assert all(m.file == "core" for m in MODULES)
