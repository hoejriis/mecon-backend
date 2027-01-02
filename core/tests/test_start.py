"""The start sequence: integrity and the migration guard refuse a start and say why; pending steps are applied after a
backup; the instance record is created once and kept; one process per data directory."""
import os

import pytest

from helpers import make_cfg, raw
from mecon_core import migrations as M
from mecon_core.errors import StartRefused
from mecon_core.registry import MODULES
from mecon_core.service import Core


def started(tmp_path, **kw):
    return Core(make_cfg(tmp_path, **kw), clock=lambda: 1_800_000_000).open()


def core_path(tmp_path):
    return str(tmp_path / "data" / "core.sqlite3")


def test_a_fresh_directory_starts_at_head_with_an_instance(tmp_path):
    core = started(tmp_path)
    try:
        assert core.at_head_missing() == [] and core.integrity_ok
        assert core.instance["instance_id"].startswith("ins_") and len(core.instance["instance_id"]) == 36
        assert core.instance["created_at"] == 1_800_000_000
        assert core.schema_versions()["operations"] == 4
        assert not os.path.exists(core.cfg.backup_dir)  # nothing to keep before the first migration
    finally:
        core.close()


def test_the_instance_record_is_kept_across_restarts(tmp_path):
    core = started(tmp_path)
    first = core.instance
    core.close()
    again = Core(make_cfg(tmp_path), clock=lambda: 1_900_000_000).open()
    try:
        assert again.instance == first
    finally:
        again.close()


def test_a_second_process_on_one_directory_is_refused(tmp_path):
    core = started(tmp_path)
    try:
        with pytest.raises(StartRefused, match="another mecon-core process"):
            started(tmp_path)
    finally:
        core.close()
    started(tmp_path).close()  # the lock is released on close


def null_in_not_null(path):
    """A NOT NULL column holding a NULL: reads work, quick_check reports it."""
    c = raw(path)
    c.execute("CREATE TABLE chk (a)")
    c.execute("INSERT INTO chk VALUES (NULL)")
    c.execute("PRAGMA writable_schema=ON")
    c.execute("UPDATE sqlite_master SET sql = 'CREATE TABLE chk (a NOT NULL)' WHERE name = 'chk'")
    c.close()


def orphan_row(path):
    """A child row whose parent is missing: quick_check passes, foreign_key_check reports it."""
    c = raw(path)
    c.execute("PRAGMA foreign_keys=OFF")
    c.execute("CREATE TABLE fk_parent (id INTEGER PRIMARY KEY)")
    c.execute("CREATE TABLE fk_child (pid INTEGER REFERENCES fk_parent (id))")
    c.execute("INSERT INTO fk_child VALUES (7)")
    c.close()


@pytest.mark.parametrize("breakage, reason", [(null_in_not_null, "quick_check: NULL value in chk.a"),
                                              (orphan_row, "foreign_key_check: table fk_child")])
def test_a_failed_integrity_check_refuses_the_start_and_says_why(tmp_path, breakage, reason):
    started(tmp_path).close()
    breakage(core_path(tmp_path))
    with pytest.raises(StartRefused) as e:
        started(tmp_path)
    assert "integrity check failed at start" in str(e.value) and reason in str(e.value)
    started_again = Core(make_cfg(tmp_path))
    with pytest.raises(StartRefused):  # the lock was released by the refusal, and it refuses again
        started_again.open()


def test_a_fresh_file_with_a_broken_table_is_refused_before_anything_is_written(tmp_path):
    os.makedirs(tmp_path / "data")
    orphan_row(core_path(tmp_path))
    with pytest.raises(StartRefused):
        started(tmp_path)
    assert M.applied(raw(core_path(tmp_path))) == {}


def test_a_changed_step_refuses_the_start(tmp_path):
    started(tmp_path).close()
    c = raw(core_path(tmp_path))
    c.execute("UPDATE schema_migrations SET checksum = ? WHERE module = 'operations'", ("f" * 64,))
    c.close()
    with pytest.raises(M.MigrationRefused, match="operations 1 has changed"):
        started(tmp_path)


def test_a_newer_database_refuses_the_start(tmp_path):
    started(tmp_path).close()
    c = raw(core_path(tmp_path))
    c.execute("INSERT INTO schema_migrations VALUES ('operations', 5, 'x', 0)")
    c.close()
    with pytest.raises(M.MigrationRefused, match="newer than this code"):
        started(tmp_path)


def test_an_unknown_module_refuses_the_start(tmp_path):
    started(tmp_path).close()
    c = raw(core_path(tmp_path))
    c.execute("INSERT INTO schema_migrations VALUES ('weather', 1, 'x', 0)")
    c.close()
    with pytest.raises(M.MigrationRefused, match="module 'weather'"):
        started(tmp_path)


EXTRA = M.ModuleSpec("extra", (M.Step(1, "CREATE TABLE extra_a (a);", "DROP TABLE extra_a;"),))


def test_a_pending_step_is_applied_after_a_backup(tmp_path):
    started(tmp_path).close()
    core = Core(make_cfg(tmp_path), modules=MODULES + (EXTRA,), clock=lambda: 1_800_000_000).open()
    try:
        assert core.schema_versions()["extra"] == 1
        assert core.last_backup and os.path.exists(os.path.join(core.last_backup, "core.sqlite3"))
        bk = raw(os.path.join(core.last_backup, "core.sqlite3"))
        assert "extra" not in M.applied(bk) and "operations" in M.applied(bk)  # taken before the step
    finally:
        core.close()


def test_without_migrate_on_start_the_core_starts_behind_its_head(tmp_path):
    core = Core(make_cfg(tmp_path, migrate_on_start=False)).open()
    try:
        assert core.at_head_missing() == ["messaging", "identity", "devices", "observations", "federation",
                                           "operations", "tokens", "jobs", "coverage_sources", "custody", "leases",
                                           "diagnostics"] \
            and core.instance is None
    finally:
        core.close()


OWN = M.ModuleSpec("bulk", (M.Step(1, "CREATE TABLE bulk_rows (a);", "DROP TABLE bulk_rows;"),), file="bulk")


def test_a_module_may_declare_its_own_file_with_its_own_writer(tmp_path):
    core = Core(make_cfg(tmp_path), modules=MODULES + (OWN,)).open()
    try:
        assert set(core.writers) == {"core", "bulk"}
        assert M.applied(raw(str(tmp_path / "data" / "bulk.sqlite3"))) == {"bulk": [(1, OWN.step(1).checksum)]}
        assert "bulk" not in M.applied(raw(core_path(tmp_path)))
        core.writers["bulk"].call(lambda c: c.execute("INSERT INTO bulk_rows VALUES (1)"))
        assert core.full_check() == {"core": [], "bulk": []}
    finally:
        core.close()


def test_a_file_that_is_not_a_readable_database_refuses_the_start(tmp_path):
    started(tmp_path).close()
    path = core_path(tmp_path)
    c = raw(path)
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    c.close()
    with open(path, "r+b") as f:
        f.seek(4096)
        f.write(os.urandom(4096 * 2))  # the pages after the schema page
    with pytest.raises(StartRefused, match="integrity check failed at start"):
        started(tmp_path)
