"""Connection settings, explicit transactions and the script splitter."""
import sqlite3
import time

import pytest

from mecon_core.db import connect, empty_wal_after_commit, run_script, settings, statements, transaction


def test_every_connection_has_the_core_settings(tmp_path):
    conn = connect(str(tmp_path / "a.sqlite3"), busy_timeout_ms=1234)
    assert settings(conn) == {"journal_mode": "wal", "synchronous": 2, "foreign_keys": 1, "busy_timeout": 1234,
                              "secure_delete": 1}
    ro = connect(str(tmp_path / "a.sqlite3"), read_only=True)
    assert settings(ro)["synchronous"] == 2 and ro.execute("PRAGMA query_only").fetchone()[0] == 1
    with pytest.raises(sqlite3.OperationalError):
        ro.execute("CREATE TABLE x (a)")


def test_a_failed_transaction_leaves_nothing(tmp_path):
    conn = connect(str(tmp_path / "a.sqlite3"))
    conn.execute("CREATE TABLE t (a INTEGER PRIMARY KEY)")
    with pytest.raises(RuntimeError):
        with transaction(conn):
            conn.execute("INSERT INTO t VALUES (1)")
            raise RuntimeError("boom")
    assert conn.execute("SELECT count(*) FROM t").fetchone()[0] == 0 and not conn.in_transaction
    with transaction(conn):
        conn.execute("INSERT INTO t VALUES (2)")
    assert conn.execute("SELECT a FROM t").fetchall() == [(2,)]


def test_the_write_ahead_log_is_emptied_only_after_a_transaction_that_asked_for_it(tmp_path):
    path = tmp_path / "a.sqlite3"
    wal = tmp_path / "a.sqlite3-wal"
    conn = connect(str(path), busy_timeout_ms=1234)
    conn.execute("CREATE TABLE t (a TEXT)")
    with transaction(conn):
        conn.execute("INSERT INTO t VALUES ('made-up-value-81')")
    with transaction(conn):
        conn.execute("UPDATE t SET a = 'x'")
    assert b"made-up-value-81" in wal.read_bytes()
    with pytest.raises(RuntimeError):
        with transaction(conn):
            empty_wal_after_commit(conn)
            raise RuntimeError("boom")
    assert wal.stat().st_size > 0
    with transaction(conn):
        conn.execute("UPDATE t SET a = 'y'")
        empty_wal_after_commit(conn)
    assert wal.stat().st_size == 0 and b"made-up-value-81" not in path.read_bytes()
    assert settings(conn)["busy_timeout"] == 1234
    with transaction(conn):
        conn.execute("UPDATE t SET a = 'z'")
    assert wal.stat().st_size > 0  # asked for once, done once


def test_a_reader_delays_the_emptying_and_never_the_writer(tmp_path):
    path = tmp_path / "a.sqlite3"
    wal = tmp_path / "a.sqlite3-wal"
    conn, reader = connect(str(path), busy_timeout_ms=60_000), connect(str(path), read_only=True)
    conn.execute("CREATE TABLE t (a TEXT)")
    conn.execute("INSERT INTO t VALUES ('made-up-value-81')")
    reader.execute("BEGIN")
    reader.execute("SELECT * FROM t").fetchall()
    began = time.monotonic()
    with transaction(conn):
        conn.execute("UPDATE t SET a = 'x'")
        empty_wal_after_commit(conn)
    assert time.monotonic() - began < 30 and wal.stat().st_size > 0
    assert settings(conn)["busy_timeout"] == 60_000
    reader.execute("ROLLBACK")
    with transaction(conn):
        pass
    assert wal.stat().st_size == 0 and b"made-up-value-81" not in path.read_bytes()


def test_a_failed_commit_rolls_back(tmp_path):
    conn = connect(str(tmp_path / "a.sqlite3"))
    conn.execute("CREATE TABLE p (id INTEGER PRIMARY KEY)")
    conn.execute("CREATE TABLE c (pid INTEGER REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED)")
    with pytest.raises(sqlite3.IntegrityError):
        with transaction(conn):
            conn.execute("INSERT INTO c VALUES (9)")  # deferred: fails only at COMMIT
    assert not conn.in_transaction and conn.execute("SELECT count(*) FROM c").fetchone()[0] == 0


def test_a_trigger_body_stays_one_statement():
    sql = "CREATE TABLE t (a);\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  UPDATE t SET a = 1;\n  SELECT 1;\nEND;\n"
    assert len(statements(sql)) == 2
    with pytest.raises(ValueError):
        statements("CREATE TABLE t (a")


def test_a_script_runs_inside_the_callers_transaction(tmp_path):
    conn = connect(str(tmp_path / "a.sqlite3"))
    with pytest.raises(sqlite3.OperationalError):
        with transaction(conn):
            run_script(conn, "CREATE TABLE ok (a);\nCREATE TABLE ok (a);\n")
    assert conn.execute("SELECT count(*) FROM sqlite_master WHERE name='ok'").fetchone()[0] == 0
