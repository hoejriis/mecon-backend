"""Entry point: mecon-processing --config /etc/mecon-processing/config.toml [--once | --backfill-adverts | --prune [--dry-run]]"""

from __future__ import annotations

import argparse
import os
import signal
import sys
import threading
import time
from typing import Callable

from . import __version__
from .config import ConfigError, load
from .documents import ArchiveReader
from .health import make_server, serve_in_thread
from .logutil import Log
from .processor import Processor
from .store import Store, cutoff_of


def run_prune(store: Store, days: int, *, dry_run: bool = False, log: Log | None = None,
              stop: Callable[[], bool] | None = None, now: Callable[[], float] = time.time) -> dict:
    """One retention pass, then (not on a dry run) the incremental vacuum. Logs counts, never row contents."""
    cutoff = cutoff_of(now(), days)
    counts = store.prune(cutoff, dry_run=dry_run, stop=stop)
    if not dry_run:
        counts["vacuumed_pages"] = store.incremental_vacuum(stop=stop)
        if store.auto_vacuum() != 2 and (log is not None):
            log.warn("auto_vacuum_off", note="freed pages stay in the file; see the README, Retention")
    if log is not None:
        log.info("prune_dry_run" if dry_run else "prune_done", window_days=days,
                 **{k: v for k, v in counts.items()})
    return counts


def prune_loop(store: Store, days: int, interval_s: float, stop: threading.Event, log: Log) -> None:
    """The service's schedule: a pass at start, then one every interval; a failed pass is logged and retried."""
    while not stop.is_set():
        try:
            run_prune(store, days, log=log, stop=stop.is_set)
        except Exception as e:  # the store was busy or unusable: nothing half-deleted; try again next time
            log.error("prune_failed", error=type(e).__name__)
        stop.wait(interval_s)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="mecon-processing")
    ap.add_argument("--config", help="path to config.toml")
    ap.add_argument("--check-config", action="store_true", help="validate the config and exit")
    ap.add_argument("--once", action="store_true", help="process what is pending, then exit")
    ap.add_argument("--backfill-adverts", action="store_true",
                    help="replay the processed captures into the public map's advertisement projection, then exit")
    ap.add_argument("--prune", action="store_true",
                    help="run one retention pass (delete what is older than the window), then exit")
    ap.add_argument("--dry-run", action="store_true", help="with --prune: print what would be deleted, delete nothing")
    ap.add_argument("--version", action="store_true")
    a = ap.parse_args(argv)
    if a.version:
        print(__version__)
        return 0
    if not a.config:
        ap.error("--config is required")
    if a.dry_run and not a.prune:
        ap.error("--dry-run goes with --prune")
    try:
        cfg = load(a.config)
    except ConfigError as e:
        for p in e.problems:
            print(f"config error: {p}", file=sys.stderr)
        return 2
    if a.check_config:
        print("config ok")
        return 0
    if a.prune and os.path.exists(cfg.store_path):
        store = Store(cfg.store_path)
        log = Log(level=cfg.log_level)
        counts = run_prune(store, cfg.retention_days, dry_run=a.dry_run, log=log)
        print(("dry run, would delete: " if a.dry_run else "deleted: ")
              + ", ".join(f"{k} {counts[k]}" for k in ("receptions", "packets", "outcomes")))
        store.close()
        return 0
    if a.prune:
        print("config error: store.path does not exist, nothing to prune", file=sys.stderr)
        return 2
    if not os.path.exists(cfg.archive_path):
        print("config error: archive.path does not exist (the archive is created by the capture service)", file=sys.stderr)
        return 2

    log = Log(level=cfg.log_level)
    reader = ArchiveReader(cfg.archive_path)
    store = Store(cfg.store_path)
    proc = Processor(store, cfg.sources, batch_max=cfg.batch_max, log=log)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())

    if a.backfill_adverts:
        n = proc.backfill_adverts(reader)
        log.info("backfill_done", adverts=n)
        print(f"backfill: {n} advertisement receptions replayed")
        store.close()
        return 0

    if a.once:
        n = proc.drain(reader)
        log.info("once_done", processed=n)
        store.close()
        return 0

    server = None
    if cfg.health.enabled:
        server = make_server(cfg.health.bind, cfg.health.port,
                             lambda: {"counters": proc.counters(reader), "progress": store.progress()})
        serve_in_thread(server)
    log.info("started", version=__version__, sources=len(cfg.sources), retention_days=cfg.retention_days)
    pruner = threading.Thread(target=prune_loop, args=(store, cfg.retention_days, cfg.prune_interval_s, stop, log),
                              name="prune", daemon=True)
    pruner.start()
    while not stop.is_set():
        try:
            before = store.progress()
            proc.run_pending(reader)
            n = store.progress() - before
        except Exception as e:  # the store or the archive could not be used: nothing was committed; try again
            log.error("batch_failed", error=type(e).__name__)
            n = 0
        if n == 0:
            stop.wait(cfg.interval_s)
    if server is not None:
        server.shutdown()
    pruner.join(timeout=30)  # a pass stops between batches
    store.close()  # a batch in flight finished (or rolled back) before the loop looked at the stop flag
    log.info("stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
