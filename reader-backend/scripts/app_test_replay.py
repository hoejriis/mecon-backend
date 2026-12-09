#!/usr/bin/env python3
"""Replays the app test endpoint's guarantees against a running endpoint, over HTTP.

It signs in with every world account (auto-approve, then the confirmation code the operator's `code` command gives,
a wrong one first), checks the reserved expiring and delivered addresses and an
unknown one, reads each account's world, checks that /session states the contract version, that mark-read produces
an event on /events, that an operator session end is a revoked session (the open stream gets `session_revoked` and
closes, the next request is 401), and the capability and core switches. Operator commands go through `--ctl`, the
command that runs `python -m mecon_reader_backend.app_test ctl` where the endpoint runs (in CI: `docker exec`).

The endpoint sets its `__Host-` session cookie `Secure`, as in production. The replay may reach it over plain HTTP
on a loopback port, so it keeps the cookie itself and sends it back in a `Cookie` header; it checks every attribute
of the cookie as it was set. It never prints a cookie, a CSRF token, a code or a request id.

    python scripts/app_test_replay.py --base-url http://127.0.0.1:8787 --origin https://app-test.example.org \\
        --ctl "docker exec app-test python -m mecon_reader_backend.app_test ctl"

Exits 0 when every check passes, 1 when any fails.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import queue
import secrets
import shlex
import subprocess
import sys
import threading
import time
from typing import Any, Callable

import httpx

PREFIX = "/api/reader/v1"
COOKIE = "__Host-mecon_session"
WORLD = pathlib.Path(__file__).resolve().parents[1] / "src" / "mecon_reader_backend" / "app_test" / "world.json"


class CheckFailed(AssertionError):
    pass


def expect(cond: bool, what: str) -> None:
    if not cond:
        raise CheckFailed(what)


def wait_for(fn: Callable[[], Any], what: str, timeout_s: float, every_s: float = 0.3) -> Any:
    deadline = time.monotonic() + timeout_s
    while True:
        got = fn()
        if got:
            return got
        if time.monotonic() >= deadline:
            raise CheckFailed(f"{what} (not within {timeout_s:g} s)")
        time.sleep(every_s)


def capability_of(c: Any, name: str) -> str | None:
    """`name`'s state on `GET /session`, or None while the answer is not a 200 that lists it (a lookup
    retried during a switch, for one): the wait goes on instead of failing on the first such answer."""
    r = c.session()
    if r.status_code != 200:
        return None
    return (r.json().get("capabilities") or {}).get(name)


def cookie_attributes(header: str) -> tuple[str, str, dict[str, str]]:
    """(name, value, attributes with lower-case names) of one Set-Cookie header."""
    parts = [p.strip() for p in header.split(";")]
    name, _, value = parts[0].partition("=")
    attrs = {}
    for p in parts[1:]:
        k, _, v = p.partition("=")
        attrs[k.strip().lower()] = v.strip()
    return name, value, attrs


class Client:
    """One app: it keeps the session cookie itself (the endpoint sets it Secure; this may be plain HTTP)."""

    def __init__(self, base_url: str, origin: str):
        self.http = httpx.Client(base_url=base_url, timeout=15.0)
        self.origin = origin
        self.cookie: str | None = None
        self.csrf: str | None = None

    def _absorb(self, r: httpx.Response) -> None:
        for h in r.headers.get_list("set-cookie"):
            name, value, attrs = cookie_attributes(h)
            if name != COOKIE:
                continue
            value = value.strip('"')
            cleared = not value or attrs.get("max-age") == "0"
            self.cookie = None if cleared else value
            if not cleared:
                expect("secure" in attrs and "httponly" in attrs and attrs.get("path") == "/"
                       and attrs.get("samesite", "").lower() == "strict" and "domain" not in attrs,
                       "the session cookie is set Secure, HttpOnly, SameSite=Strict, Path=/ and host-only")
        self.http.cookies.clear()

    def request(self, method: str, path: str, *, write: bool = False, **kw) -> httpx.Response:
        headers = dict(kw.pop("headers", {}))
        headers.setdefault("Origin", self.origin)
        if self.cookie:
            headers["Cookie"] = f"{COOKIE}={self.cookie}"
        if write and self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        r = self.http.request(method, PREFIX + path, headers=headers, **kw)
        self._absorb(r)
        return r

    def session(self) -> httpx.Response:
        r = self.request("GET", "/session")
        if r.status_code == 200:
            self.csrf = r.json()["csrf_token"]
        return r

    def stream(self, path: str = "/events") -> "Stream":
        return Stream(self, path)


class Stream:
    """An open GET /events, read on a thread: each SSE frame's data (parsed) or ':heartbeat', then None at the end."""

    def __init__(self, client: Client, path: str):
        self.items: queue.Queue = queue.Queue()
        self.status: int | None = None
        headers = {"Origin": client.origin, "Accept": "text/event-stream"}
        if client.cookie:
            headers["Cookie"] = f"{COOKIE}={client.cookie}"
        self._client = httpx.Client(base_url=client.http.base_url, timeout=httpx.Timeout(10.0, read=60.0))
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, args=(PREFIX + path, headers), daemon=True)
        self._thread.start()
        self._ready.wait(15)

    def _run(self, url: str, headers: dict[str, str]) -> None:
        try:
            with self._client.stream("GET", url, headers=headers) as r:
                self.status = r.status_code
                self._ready.set()
                data: list[str] = []
                for line in r.iter_lines():
                    if line.startswith(":"):
                        self.items.put(":heartbeat")
                    elif line.startswith("data:"):
                        data.append(line[5:].strip())
                    elif line == "" and data:
                        self.items.put(json.loads("\n".join(data)))
                        data = []
        except Exception as e:  # noqa: BLE001 - the end of the stream, whatever ended it
            self.items.put(("error", type(e).__name__))
        finally:
            self._ready.set()
            self.items.put(None)

    def next_until(self, pred: Callable[[Any], bool], what: str, timeout_s: float) -> Any:
        deadline = time.monotonic() + timeout_s
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise CheckFailed(f"{what} (not within {timeout_s:g} s)")
            try:
                item = self.items.get(timeout=left)
            except queue.Empty:
                continue
            if pred(item):
                return item
            if item is None:
                raise CheckFailed(f"{what} (the stream ended first)")

    def close(self) -> None:
        self._client.close()


class Replay:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.ctl_prefix = shlex.split(args.ctl)
        self.results: list[tuple[str, bool, str]] = []
        world = json.loads(pathlib.Path(args.world).read_text(encoding="utf-8"))
        private = [m for m in world["messages"] if "only_reader" in m]
        self.private_text = private[0]["text"] if private else None
        self.private_reader = world["users"][private[0]["only_reader"]]["email"] if private else None

    def ctl(self, *argv: str) -> dict[str, Any]:
        out = subprocess.run(self.ctl_prefix + list(argv), capture_output=True, text=True, timeout=30)
        try:
            answer = json.loads(out.stdout)
        except ValueError:
            raise CheckFailed(f"ctl {argv[0]}: no JSON answer (exit {out.returncode})") from None
        expect(answer.get("ok") is True, f"ctl {argv[0]}: {answer.get('error')}")
        return answer

    def check(self, name: str, fn: Callable[[], None]) -> None:
        try:
            fn()
        except CheckFailed as e:
            self.results.append((name, False, str(e)))
            print(f"FAIL {name}: {e}", flush=True)
            return
        except Exception as e:  # noqa: BLE001 - a crash is a failure of this check, not of the run
            self.results.append((name, False, type(e).__name__))
            print(f"FAIL {name}: {type(e).__name__}", flush=True)
            return
        self.results.append((name, True, ""))
        print(f"PASS {name}", flush=True)

    def client(self) -> Client:
        return Client(self.args.base_url, self.args.origin)

    # ---- sign-in ----

    def start(self, c: Client, address: str) -> dict[str, Any]:
        r = c.request("POST", "/login", json={"email": address})
        expect(r.status_code == 202, f"POST /login answers 202 (got {r.status_code})")
        body = r.json()
        expect(set(body) == {"request_id", "poll_after_ms", "expires_at"}, "POST /login answers LoginStarted")
        return body

    def poll(self, c: Client, rid: str) -> str:
        r = c.request("GET", f"/login/{rid}")
        expect(r.status_code == 200, f"GET /login/{{id}} answers 200 (got {r.status_code})")
        return r.json()["state"]

    def sign_in(self, address: str) -> Client:
        c = self.client()
        rid = self.start(c, address)["request_id"]
        first = self.poll(c, rid)
        expect(first in ("pending", "approved"), f"the first poll reads pending (got {first})")
        state = first if first == "approved" else wait_for(
            lambda: (s := self.poll(c, rid)) != "pending" and s, f"{address} is approved", self.args.approve_wait_s)
        expect(state == "approved", f"{address}: the poll after pending reads approved (got {state})")
        expect(c.cookie is None, "no poll sets the session cookie (Reader API draft 19)")
        codes = self.ctl("code", rid)["codes"]  # what the confirmed link's page shows
        expect(len(codes) == 1 and len(codes[0]) == 8, "the operator gives the request's confirmation code")
        wrong = self.confirm(c, rid, "22222222" if codes[0] != "22222222" else "33333333")
        expect(wrong.status_code == 422 and wrong.json().get("code") == "code_rejected"
               and wrong.json().get("attempts_left") == 4, "a wrong code is 422 code_rejected, 4 attempts left")
        expect(c.cookie is None, "a wrong code sets no cookie")
        ok = self.confirm(c, rid, codes[0].lower())
        expect(ok.status_code == 204 and c.cookie is not None, "the right code answers 204 with the session cookie")
        expect(self.poll(c, rid) == "delivered", "a poll after the confirmation reads delivered")
        expect(self.confirm(c, rid, codes[0]).status_code == 404, "the code works once")
        return c

    def confirm(self, c: Client, rid: str, code: str) -> httpx.Response:
        return c.request("POST", f"/login/{rid}/confirm", json={"code": code})

    def sign_in_account(self, address: str, account: dict[str, Any]) -> None:
        c = self.sign_in(address)
        r = c.session()
        expect(r.status_code == 200, f"GET /session answers 200 (got {r.status_code})")
        s = r.json()
        expect(s["contract_version"] == self.args.contract_version,
               f"/session states contract_version {self.args.contract_version} (got {s['contract_version']})")
        expect(r.headers.get("cache-control") == "no-store", "GET /session is no-store")
        devices = c.request("GET", "/devices").json()["items"]
        expect(len(devices) == account["devices"], f"{len(devices)} devices, the world gives {account['devices']}")
        convs = c.request("GET", "/conversations").json()["items"]
        expect(any(x["unread_count"] > 0 for x in convs), "at least one unread conversation")
        expect(any(x["target"]["kind"] == "channel" for x in convs), "at least one channel conversation")
        expect(any(x["target"]["kind"] == "contact" for x in convs), "at least one direct conversation")
        expect(c.request("GET", "/channels").json()["items"], "at least one channel")
        texts = []
        for x in convs:
            msgs = c.request("GET", f"/conversations/{x['id']}/messages")
            expect(msgs.status_code == 200, "messages of an own conversation answer 200")
            texts += [m["content"].get("text") for m in msgs.json()["items"]]
        if self.private_text is not None:
            sees = self.private_text in texts
            expect(sees == (address == self.private_reader),
                   f"the one-reader message is {'readable' if address == self.private_reader else 'hidden'} here")

    # ---- the run ----

    def run(self) -> int:
        a = self.args
        state: dict[str, Any] = {}

        def health():
            r = httpx.get(a.base_url + PREFIX + "/health", timeout=10)
            expect(r.status_code == 200 and r.json()["status"] == "ok", "GET /health answers ok")

        def status():
            state["status"] = self.ctl("status")
            expect(state["status"]["core"] == "up", "the core starts up")

        self.check("health", health)
        self.check("operator status", status)
        st = state.get("status")
        if st is None:
            return self.finish()
        for address, account in st["accounts"].items():
            self.check(f"sign-in (auto-approve) and world for {address}",
                       lambda address=address, account=account: self.sign_in_account(address, account))

        def delivered():
            c = self.client()
            rid = self.start(c, st["reserved"]["delivered"])["request_id"]
            expect(self.poll(c, rid) == "delivered", "the first poll reads delivered")
            expect(self.poll(c, rid) == "delivered" and c.cookie is None, "no poll carries a session")
            expect(self.confirm(c, rid, "22222222").status_code == 404, "a confirmation here is 404")
            expect(c.cookie is None and c.session().status_code == 401, "this client is not signed in")

        def expired():
            c = self.client()
            rid = self.start(c, st["reserved"]["expire"])["request_id"]
            expect(self.poll(c, rid) == "pending", "the first poll reads pending")
            got = wait_for(lambda: (s := self.poll(c, rid)) != "pending" and s, "the request expires",
                           a.expire_wait_s)
            expect(got == "expired", f"the request reads expired, never approved (got {got})")
            expect(c.cookie is None, "no cookie is set")

        def unknown():
            c = self.client()
            rid = self.start(c, f"nobody-{secrets.token_hex(4)}@example.org")["request_id"]
            expect(self.poll(c, rid) == "pending", "the first poll reads pending")
            got = wait_for(lambda: (s := self.poll(c, rid)) != "pending" and s, "the request expires",
                           a.unknown_wait_s)
            expect(got == "expired", f"an unknown address reads expired, never approved (got {got})")
            expect(c.cookie is None, "no cookie is set")

        self.check("delivered elsewhere (reserved address)", delivered)
        self.check("expired login (reserved address)", expired)
        self.check("unknown address: 202, pending, then expired", unknown)

        accounts = [x for x, acc in st["accounts"].items() if acc["devices"] > 0]

        def mark_read():
            c = self.sign_in(accounts[0])
            expect(c.session().status_code == 200, "signed in")
            stream = c.stream()
            try:
                expect(stream.status == 200, f"GET /events answers 200 (got {stream.status})")
                stream.next_until(lambda i: i == ":heartbeat", "the stream catches up (first heartbeat)", 10)
                conv = next((x for x in c.request("GET", "/conversations").json()["items"] if x["unread_count"] > 0),
                            None)
                expect(conv is not None, "an unread conversation to mark read")
                newest = c.request("GET", f"/conversations/{conv['id']}/messages").json()["items"][0]
                r = c.request("POST", f"/conversations/{conv['id']}/read", write=True,
                              json={"up_to": newest["message_id"]})
                expect(r.status_code == 204, f"mark-read answers 204 (got {r.status_code})")
                stream.next_until(lambda i: isinstance(i, dict) and i.get("kind") == "conversation"
                                  and i.get("resource_id") == conv["id"], "a conversation event on /events", 10)
                again = c.request("GET", f"/conversations/{conv['id']}").json()
                expect(again["unread_count"] == 0, "the conversation reads 0 unread")
            finally:
                stream.close()

        def session_end():
            address = accounts[-1]
            c = self.sign_in(address)
            expect(c.session().status_code == 200, "signed in")
            stream = c.stream()
            try:
                expect(stream.status == 200, f"GET /events answers 200 (got {stream.status})")
                stream.next_until(lambda i: i == ":heartbeat", "the stream catches up (first heartbeat)", 10)
                ended = self.ctl("end-sessions", address)
                expect(ended["ended"] >= 1, "the operator ended at least one session")
                stream.next_until(lambda i: isinstance(i, dict) and i.get("kind") == "session_revoked"
                                  and i.get("resource_id") is None, "session_revoked on the open stream", 10)
                stream.next_until(lambda i: i is None, "the stream closes after session_revoked", 10)
            finally:
                stream.close()
            r = wait_for(lambda: (r := c.request("GET", "/session")).status_code != 200 and r,
                         "GET /session stops answering 200", 10)
            expect(r.status_code == 401, f"GET /session answers 401 (got {r.status_code})")
            expect(c.cookie is None, "the 401 clears the session cookie")

        def capability():
            c = self.sign_in(accounts[0])
            expect(c.session().status_code == 200, "signed in")
            for name in ("messaging", "send"):
                self.ctl("capability", name, "unavailable")
                try:
                    wait_for(lambda: capability_of(c, name) == "unavailable",
                             f"/session reports {name} unavailable", a.cache_wait_s)
                finally:
                    self.ctl("capability", name, "available")
                wait_for(lambda: capability_of(c, name) == "available",
                         f"/session reports {name} available again", a.cache_wait_s)

        def core():
            c = self.sign_in(accounts[0])
            expect(c.request("GET", "/devices").status_code == 200, "devices answer 200 while the core is up")
            self.ctl("core", "down")
            try:
                r = wait_for(lambda: (r := c.request("GET", "/devices")).status_code == 503 and r,
                             "devices answer 503 while the core is down", a.cache_wait_s)
                body = r.json()
                expect(body["code"] == "unavailable" and body["retryable"] is True,
                       "the 503 is code unavailable, retryable")
                expect(c.cookie is not None, "the 503 keeps the session cookie")
                h = httpx.get(a.base_url + PREFIX + "/health", timeout=10).json()
                expect(h["status"] == "degraded", "GET /health reads degraded")
            finally:
                self.ctl("core", "up")
            wait_for(lambda: c.request("GET", "/devices").status_code == 200, "devices answer 200 again",
                     a.cache_wait_s + 5)

        self.check("mark-read produces an event on /events", mark_read)
        self.check("capability switch (messaging, send)", capability)
        self.check("core switch (503 unavailable, then back)", core)
        self.check("operator session end: revoked on /events and 401", session_end)
        return self.finish()

    def finish(self) -> int:
        passed = sum(1 for _, ok, _ in self.results if ok)
        failed = len(self.results) - passed
        print(f"{passed} passed, {failed} failed", flush=True)
        return 1 if failed or not self.results else 0


def parse(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--base-url", required=True, help="where to reach the endpoint, e.g. http://127.0.0.1:8787")
    p.add_argument("--origin", required=True, help="the endpoint's configured origin, sent as Origin")
    p.add_argument("--ctl", required=True, help="the command prefix that runs the endpoint's ctl")
    p.add_argument("--world", default=str(WORLD), help="the world file the endpoint serves")
    p.add_argument("--contract-version", default="1.0")
    p.add_argument("--approve-wait-s", type=float, default=15.0)
    p.add_argument("--expire-wait-s", type=float, default=60.0)
    p.add_argument("--unknown-wait-s", type=float, default=60.0)
    p.add_argument("--cache-wait-s", type=float, default=10.0,
                   help="how long a switch may take to show (the facade caches a session answer for 5 s)")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    return Replay(parse(argv)).run()


if __name__ == "__main__":
    sys.exit(main())
