"""Send one job to a device of the throwaway stack (README.md) and wait for its outcome; prints the job as JSON.

    docker compose exec core python /throwaway/job.py <device id> [op] [args as JSON]

No route of the core creates a job yet, so this writes it to the job store as the device's owner would. The serving core
signs it, sends it over the broker and applies the device's signed answer: from there on nothing is special.
"""
from __future__ import annotations

import json
import sys
import time

from mecon_core.config import config_path, load
from mecon_core.db import connect, transaction
from mecon_core.devices import api as devices_api
from mecon_core.jobs import api as jobs_api
from mecon_core.service import Core


def run(conn, device_id: str, op: str = "status.get", args: dict | None = None, wait_s: float = 30.0) -> dict:
    """The job's final view, or its view after ``wait_s``."""
    facts = devices_api.device_facts(conn, device_id, int(time.time()))
    if facts is None:
        raise SystemExit(f"job: no device {device_id}")
    with transaction(conn):
        store = jobs_api.open_store(conn, signer=None, settings=jobs_api.WORKER_SETTINGS)  # creates and reads only; the serving core signs
    owner = facts["owners"][0]
    made = store.create(owner, {"device": device_id, "command": {"op": op, "args": args or {}}})
    if made.response.get("outcome") != "created":
        raise SystemExit(f"job: refused: {made.reason or made.response}")
    end = time.monotonic() + wait_s
    while True:
        view = store.read(owner, made.response["job_id"]).job
        if view["state"] in jobs_api.TERMINAL or time.monotonic() > end:
            return view
        time.sleep(0.3)


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    core = Core(load(config_path()))
    conn = connect(core.path(jobs_api.MODULE.file))
    view = run(conn, sys.argv[1], *(sys.argv[2:3] or ["status.get"]),
               args=json.loads(sys.argv[3]) if len(sys.argv) > 3 else None)
    print(json.dumps(view, indent=2))
    return 0 if view["state"] == "succeeded" else 1


if __name__ == "__main__":
    sys.exit(main())
