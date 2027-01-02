"""Fills a running throwaway stack (README.md) and prints, as ``NAME=value`` lines, what a test needs to use it: an
Instance Admin with a sign-in link, a test user with a session, a fleet both own, the simulated device enrolled and online, one job it has
answered, and an agent token. Run by ``scripts/seed_throwaway.sh`` in the core's image, beside the serving core. A
second run prints the first one's lines again.

    python seed.py [--core-url http://core:8080] [--device-dir /stack/device]

Accounts and the fleet are made with the core's own commands. The enrolment goes through the core's routes as the
Reader's would, with ``device.py`` answering in place of a board on a USB cable.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

import device
import job
from mecon_core.config import config_path, load
from mecon_core.db import connect
from mecon_core.devices import api as devices_api
from mecon_core.service import Core

ADMIN, USER = "admin@example.org", "user@example.org"
AREAS = ("devices", "messaging", "events", "observations", "fleet", "admin")
COOKIE = "__Host-mecon_session"
ONLINE_WITHIN_S = 60


def say(msg: str) -> None:
    print(f"seed: {msg}", file=sys.stderr, flush=True)


def core_command(*args: str) -> str:
    r = subprocess.run([sys.executable, "-m", "mecon_core", *args], stdout=subprocess.PIPE, text=True, check=False)
    if r.returncode != 0:
        raise SystemExit(f"seed: mecon-core {args[0]} failed")
    return r.stdout.strip()


class Seed:
    def __init__(self, core_url: str, device_dir: str) -> None:
        self.url, self.device_dir = core_url, device_dir
        self.cfg = load(config_path())
        with open(self.cfg.identity.token_file, encoding="utf-8") as f:
            self.token = f.read().strip()
        self.origin = self.cfg.identity.origins[0]
        self.conn = connect(Core(self.cfg).path(devices_api.MODULE.file))

    def post(self, path: str, body: dict) -> dict:
        req = urllib.request.Request(self.url + path, json.dumps(body).encode(), {
            "Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            raise SystemExit(f"seed: {path} answered {e.code}: {e.read().decode(errors='replace')[:200]}") from None

    def sign_in(self, link: str) -> tuple[str, dict]:
        """(session credential, caller) of the account whose printed link this is."""
        browser = {"origin": self.origin, "sec_fetch_site": "same-origin"}
        s = self.post("/reader/login/approve", {"token": link.split("token=", 1)[1], "client_address": "127.0.0.1",
                                                **browser})
        who = self.post("/lookup", {"credential": s["credential"], "purpose": "session", **browser})
        return s["credential"], {"user_id": who["user_id"], "session_ref": who["session_ref"]}

    def enrol(self, caller: dict, fleet: str) -> str:
        """Enrol the simulated device for the caller, who owns the fleet; the device's id."""
        dev = device.load(self.device_dir)
        path = "/device-management/enrolments/"
        en = self.post(path + "create", {"caller": caller, "fleet_id": fleet, "idempotency_key": "throwaway",
                                         "request": {"role": "companion"}})
        eid = en["enrolment_id"]
        bound = self.post(path + "bind", {"caller": caller, "enrolment_id": eid, "request": {
            "fleet_id": fleet, "binding_nonce": en["binding_nonce"], "connection": {"transport": "usb"},
            "device": dev.hello(en["binding_nonce"])}})
        done = self.post(path + "confirm", {"caller": caller, "enrolment_id": eid, "request": {
            "outcome": "provisioned", "read_back": dev.provision(bound["provisioning"])}})
        if done["state"] != "completed":
            raise SystemExit(f"seed: the enrolment is {done['state']}")
        target = os.path.join(self.device_dir, "provisioning.json")
        with open(target + ".new", "w", encoding="utf-8") as f:
            json.dump(bound["provisioning"], f)
        os.rename(target + ".new", target)
        return done["device_id"]

    def wait_online(self, device_id: str) -> None:
        end = time.monotonic() + ONLINE_WITHIN_S
        while True:
            p = devices_api.presence(self.conn, device_id, int(time.time()))
            if p is not None and p["online"]:
                return
            if time.monotonic() > end:
                raise SystemExit(f"seed: the simulated device was not online within {ONLINE_WITHIN_S} s")
            time.sleep(0.5)

    def run(self) -> str:
        with tempfile.TemporaryDirectory() as tmp:
            admin_link, link = os.path.join(tmp, "admin"), os.path.join(tmp, "user")
            core_command("bootstrap-admin", ADMIN, "--name", "Throwaway Admin", "--print-link-to-file", admin_link)
            core_command("invite", USER, "--name", "Throwaway User", "--print-link-to-file", link)
            with open(link, encoding="utf-8") as f:
                credential, caller = self.sign_in(f.read().strip())
            with open(admin_link, encoding="utf-8") as f:
                browser_link = f.read().strip()
        fleet = core_command("fleet", "create", "Throwaway", "--owner", USER)
        core_command("fleet", "grant", fleet, ADMIN, "--role", "owner")
        device_id = self.enrol(caller, fleet)
        self.wait_online(device_id)
        say(f"{device_id} is enrolled and online")
        view = job.run(self.conn, device_id)
        if view["state"] != "succeeded":
            raise SystemExit(f"seed: the device's first job is {view['state']}")
        say(f"{view['id']} (status.get) succeeded")
        agent = core_command("token", "mint", "--account", ADMIN, *(x for a in AREAS for x in ("--area", a)))
        return "".join(f"{k}={v}\n" for k, v in {
            "THROWAWAY_ORIGIN": self.origin, "THROWAWAY_USER": USER, "THROWAWAY_USER_ID": caller["user_id"],
            "THROWAWAY_SESSION_COOKIE": f"{COOKIE}={credential}", "THROWAWAY_ADMIN": ADMIN,
            "THROWAWAY_ADMIN_LINK": browser_link,
            "THROWAWAY_AGENT_TOKEN": agent, "THROWAWAY_FLEET_ID": fleet, "THROWAWAY_DEVICE_ID": device_id,
            "THROWAWAY_DEVICE_UID": device.load(self.device_dir).uid}.items())


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--core-url", default="http://core:8080")
    p.add_argument("--device-dir", default="/stack/device")
    a = p.parse_args()
    os.umask(0o077)
    seed = Seed(a.core_url, a.device_dir)
    kept = os.path.join(seed.cfg.data_dir, "throwaway.env")
    if os.path.exists(kept):
        say("this stack is seeded already")
        with open(kept, encoding="utf-8") as f:
            sys.stdout.write(f.read())
        return 0
    lines = seed.run()
    with open(kept, "w", encoding="utf-8") as f:
        f.write(lines)
    sys.stdout.write(lines)
    return 0


if __name__ == "__main__":
    sys.exit(main())
