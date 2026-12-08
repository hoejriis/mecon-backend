"""Entry point: mecon-capture --config /etc/mecon-capture/config.toml"""

from __future__ import annotations

import argparse
import os
import signal
import sys
import threading
import time
from typing import Callable

from . import __version__
from .archive import Archive, cutoff_of, read_processed_mark
from .config import ConfigError, load
from .health import make_server, serve_in_thread
from .ingester import Ingester, utc_now
from .logutil import Log
from .paho_transport import PahoTransport


def run_prune(archive: Archive, days: int, processor_store: str, *, dry_run: bool = False, log: Log | None = None,
              stop: Callable[[], bool] | None = None, now: Callable[[], float] = time.time) -> dict:
    """One retention pass over the processed captures, then (not on a dry run) the incremental vacuum. Where the
    processor's progress cannot be read nothing is deleted. Logs counts, never row contents."""
    mark = read_processed_mark(processor_store)
    if mark is None:
        if log is not None:
            log.warn("prune_skipped", reason="processor progress unreadable")
        return {"captures": 0, "complete": True, "skipped": True}
    counts = archive.prune(cutoff_of(now(), days), mark, dry_run=dry_run, stop=stop)
    if not dry_run:
        counts["vacuumed_pages"] = archive.incremental_vacuum(stop=stop)
        if archive.auto_vacuum() != 2 and log is not None:
            log.warn("auto_vacuum_off", note="freed pages stay in the file; see the README, Retention")
    if log is not None:
        log.info("prune_dry_run" if dry_run else "prune_done", window_days=days, **counts)
    return counts


def prune_loop(archive: Archive, days: int, interval_s: float, processor_store: str, stop: threading.Event,
               log: Log) -> None:
    """The service's schedule: a pass at start, then one every interval; a failed pass is logged and retried."""
    while not stop.is_set():
        try:
            run_prune(archive, days, processor_store, log=log, stop=stop.is_set)
        except Exception as e:  # the archive was busy or unusable: nothing half-deleted; try again next time
            log.error("prune_failed", error=type(e).__name__)
        stop.wait(interval_s)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="mecon-capture")
    ap.add_argument("--config", help="path to config.toml")
    ap.add_argument("--check-config", action="store_true", help="validate the config and exit")
    ap.add_argument("--prune", action="store_true",
                    help="run one retention pass (delete processed captures older than the window), then exit")
    ap.add_argument("--dry-run", action="store_true", help="with --prune: print what would be deleted, delete nothing")
    ap.add_argument("--version", action="store_true")
    a = ap.parse_args(argv)
    if a.version:
        print(__version__)
        return 0
    if not a.config:
        ap.error("--config is required")
    try:
        cfg = load(a.config)
    except ConfigError as e:
        for p in e.problems:
            print(f"config error: {p}", file=sys.stderr)
        return 2
    if a.dry_run and not a.prune:
        ap.error("--dry-run goes with --prune")
    if a.prune:
        if cfg.processor_store is None:
            print("config error: retention.processor_store is required to prune", file=sys.stderr)
            return 2
        archive = Archive(cfg.archive_path, cfg.max_payload_bytes)
        counts = run_prune(archive, cfg.retention_days, cfg.processor_store, dry_run=a.dry_run, log=Log(level=cfg.log_level))
        print(("dry run, would delete: " if a.dry_run else "deleted: ") + f"captures {counts['captures']}")
        archive.close()
        return 0
    missing = sorted({r for p in cfg.profiles for r in (p.username_ref, p.password_ref) if r and r not in os.environ})
    if a.check_config:
        for r in missing:
            print(f"note: environment variable {r} is not set", file=sys.stderr)
        print("config ok")
        return 0
    if missing:
        for r in missing:
            print(f"config error: environment variable {r} is not set", file=sys.stderr)
        return 2

    log = Log(level=cfg.log_level)
    archive = Archive(cfg.archive_path, cfg.max_payload_bytes)
    ingester = Ingester(cfg, archive, lambda _p: PahoTransport(), log=log)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    server = None
    if cfg.health.enabled:
        server = make_server(cfg.health.bind, cfg.health.port,
                             lambda: {"profiles": ingester.statuses(), "counters": archive.counters(),
                                      "ingester": ingester.buffer.counters(utc_now())})
        serve_in_thread(server)
    log.info("started", version=__version__, sources=len(cfg.profiles))
    ingester.start()
    pruner = None
    if cfg.processor_store is not None:
        pruner = threading.Thread(target=prune_loop, name="prune", daemon=True,
                                  args=(archive, cfg.retention_days, cfg.prune_interval_s, cfg.processor_store, stop, log))
        pruner.start()
    else:
        log.info("retention_off", reason="retention.processor_store is not set")
    stop.wait()
    if pruner is not None:
        pruner.join(timeout=30)
    ingester.stop()  # stops receiving, then flushes the buffer
    if server is not None:
        server.shutdown()
    archive.close()
    log.info("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
