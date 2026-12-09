"""The identity acceptance tests, each with the real process: ``mecon-core serve`` and the operator commands, run as a
host would run them, and every call over HTTP with the service token.

1. A new instance with no SMTP: bootstrap (refused to a pipe, written to a new mode-600 file), an invitation with a
   printed bearer link, the invited user signs in, and the lookup answers the caller.
2. A revoked session is refused: logout and an account disable both answer ``revoked`` and put an item on the feed.
3. A lost credential is recovered: the old sessions are refused, and the new link signs in.
4. With a (loopback) SMTP relay: a mailed invitation only activates; a mailed sign-in link's page answers the code,
   no poll carries a session, a wrong code is counted, and only the right code releases the session, once.
"""
import http.client
import json
import os
import pathlib
import queue
import socketserver
import subprocess
import sys
import tempfile
import threading

import pytest

from helpers import free_port
from identity_helpers import ORIGIN, key_file, token_file
from test_identity_cli import _Smtp
from test_process import ENV, spawn, stop, wait_up

LINK = f"{ORIGIN}/api/reader/v1/login/link#token="


def cli(cfg, *args, link=False):
    """The command as a host runs it. Its stdout is a pipe, so a printed link needs ``--print-link-to-file``: with
    ``link`` a new file is named and its content comes back in place of stdout."""
    extra, target = [], None
    if link:
        target = pathlib.Path(tempfile.mkdtemp(prefix="link-")) / "link"
        extra = ["--print-link-to-file", str(target)]
    p = subprocess.run([sys.executable, "-m", "mecon_core", "--config", cfg, *args, *extra], env=ENV,
                       capture_output=True, text=True, timeout=60)
    if target is None:
        return p.returncode, p.stdout, p.stderr
    out = ""
    if target.exists():
        assert (os.stat(target).st_mode & 0o777) == 0o600
        out = target.read_text()
    assert p.stdout == ""
    return p.returncode, out, p.stderr


class Core:
    """The serving process, as the facade sees it: HTTP with the service token."""

    def __init__(self, port, token):
        self.port, self.token = port, token

    def call(self, method, path, body=None, token=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            headers = {"Authorization": f"Bearer {token or self.token}", "Content-Type": "application/json"}
            c.request(method, path, body=None if body is None else json.dumps(body), headers=headers)
            r = c.getresponse()
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
        finally:
            c.close()

    def approve(self, link):
        return self.call("POST", "/reader/login/approve", {"token": link.split("token=", 1)[1], "origin": ORIGIN,
                                                           "sec_fetch_site": "same-origin",
                                                           "client_address": "198.51.100.20"})

    def start(self, email):
        return self.call("POST", "/reader/login/start", {"email": email, "origin": ORIGIN,
                                                         "sec_fetch_site": "same-origin",
                                                         "client_address": "192.0.2.30"})

    def poll(self, request_id):
        return self.call("POST", "/reader/login/poll", {"request_id": request_id, "client_address": "192.0.2.30"})

    def confirm(self, request_id, code):
        return self.call("POST", "/reader/login/confirm", {"request_id": request_id, "code": code,
                                                           "client_address": "192.0.2.30"})

    def lookup(self, credential, purpose="read"):
        return self.call("POST", "/lookup", {"credential": credential, "purpose": purpose, "origin": ORIGIN,
                                             "sec_fetch_site": "same-origin"})

    def logout(self, caller):
        return self.call("POST", "/reader/logout", {"caller": {"user_id": caller["user_id"],
                                                               "session_ref": caller["session_ref"]}})


class Feed:
    """GET /revocations over a socket, read on a thread; items arrive on a queue."""

    def __init__(self, core: Core):
        self.items: queue.Queue = queue.Queue()
        self.conn = http.client.HTTPConnection("127.0.0.1", core.port, timeout=60)
        self.conn.request("GET", "/revocations", headers={"Authorization": f"Bearer {core.token}"})
        self.resp = self.conn.getresponse()
        assert self.resp.status == 200 and self.resp.getheader("content-type").startswith("text/event-stream")
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            while True:
                line = self.resp.fp.readline()
                if not line:
                    return
                if line.startswith(b"data: "):
                    self.items.put(json.loads(line[6:]))
        except Exception:  # noqa: BLE001 - the connection was closed under the reader
            return

    def next(self, timeout=10):
        return self.items.get(timeout=timeout)

    def close(self):
        self.conn.close()


@pytest.fixture
def instance(tmp_path):
    """A config with [identity] and no SMTP, a fresh data directory, and the serving process (started on demand)."""
    yield from _instance(tmp_path, "")


@pytest.fixture
def relay():
    """A loopback SMTP relay that keeps what it is sent."""
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _Smtp)
    srv.received, srv.auth = [], []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv
    srv.shutdown()
    srv.server_close()


@pytest.fixture
def mailing_instance(tmp_path, relay):
    smtp = (f'[identity.smtp]\nhost = "127.0.0.1"\nport = {relay.server_address[1]}\nsender = "mecon@example.org"\n'
            f'tls = "none"\n')
    yield from _instance(tmp_path, smtp)


def _instance(tmp_path, extra):
    port = free_port()
    path, token = token_file(tmp_path)
    cfg = tmp_path / "c.toml"
    cfg.write_text(f'config_version = 1\n[storage]\ndata_dir = "{tmp_path / "data"}"\n[http]\nport = {port}\n'
                   f'[identity]\norigins = ["{ORIGIN}"]\npublic_base_url = "{ORIGIN}/api/reader/v1"\n'
                   f'token_file = "{path}"\nhmac_key_file = "{key_file(tmp_path)}"\n{extra}')
    procs = []

    def serve():
        p = spawn(str(cfg))
        procs.append(p)
        status, _ = wait_up(p, port)
        assert status == 200
        return Core(port, token)
    yield str(cfg), serve
    for p in procs:
        if p.poll() is None:
            err = stop(p)
            assert token not in err  # the service token is never logged


def one_link(out):
    lines = out.splitlines()
    assert len(lines) == 1 and lines[0].startswith(LINK), out
    return lines[0]


def test_a_new_instance_without_smtp_bootstraps_invites_and_signs_in(instance):
    cfg, serve = instance
    rc, out, err = cli(cfg, "bootstrap-admin", "root@example.org")  # stdout is a pipe: refused, nothing made
    assert rc == 1 and out == "" and "not a terminal" in err
    rc, out, err = cli(cfg, "bootstrap-admin", "root@example.org", "--name", "Root (synthetic)", link=True)
    assert rc == 0 and "bearer link" in err and "until 20" in err, err
    admin_link = one_link(out)
    core = serve()
    status, admin = core.approve(admin_link)
    assert status == 200 and admin["outcome"] == "signed_in"
    status, who = core.lookup(admin["credential"])
    assert status == 200 and who["role"] == "instance_admin" and who["display_name"] == "Root (synthetic)"
    assert core.approve(admin_link)[0] == 404  # single use

    rc, out, err = cli(cfg, "bootstrap-admin", "other@example.org", link=True)
    assert rc == 1 and out == "" and "has accounts already" in err

    rc, out, err = cli(cfg, "invite", "ivy@example.org", "--name", "Ivy (synthetic)", link=True)  # beside the server
    assert rc == 0 and "no SMTP is configured" in err, err
    invite = one_link(out)
    status, ivy = core.approve(invite)
    assert status == 200 and ivy["outcome"] == "signed_in"
    status, who = core.lookup(ivy["credential"], "session")
    assert status == 200 and who["role"] == "user" and who["display_name"] == "Ivy (synthetic)"
    assert len(who["csrf_token"]) >= 16
    assert core.approve(invite)[0] == 404  # the invitation works once

    # Ivy is active now: a magic-link login answers 202 (no mail without SMTP) and stays pending.
    status, started = core.start("ivy@example.org")
    assert status == 202
    assert core.poll(started["request_id"]) == (200, {"state": "pending", "poll_after_ms": 2000})
    assert core.confirm(started["request_id"], "22222222")[1]["code"] == "not_approved"


def test_a_revoked_session_is_refused_and_announced(instance):
    cfg, serve = instance
    cli(cfg, "bootstrap-admin", "root@example.org", link=True)
    core = serve()
    ivy = core.approve(one_link(cli(cfg, "invite", "ivy@example.org", link=True)[1]))[1]
    dan = core.approve(one_link(cli(cfg, "invite", "dan@example.org", link=True)[1]))[1]
    ivy_who, dan_who = core.lookup(ivy["credential"])[1], core.lookup(dan["credential"])[1]

    feed = Feed(core)
    try:
        assert feed.next() == {"type": "subscribed"}
        assert core.logout(ivy_who) == (204, None)
        assert core.lookup(ivy["credential"]) == (403, {"reason": "revoked", "retryable": False})
        assert feed.next() == {"type": "revocation", "session_ref": ivy_who["session_ref"], "reason": "revoked"}
        assert core.logout(ivy_who) == (204, None)  # a repeat ends nothing more and announces nothing

        rc, _, err = cli(cfg, "disable", "dan@example.org")
        assert rc == 0 and "1 session(s) ended" in err
        assert core.lookup(dan["credential"]) == (403, {"reason": "revoked", "retryable": False})
        assert feed.next() == {"type": "revocation", "session_ref": dan_who["session_ref"], "reason": "revoked"}
        with pytest.raises(queue.Empty):
            feed.next(timeout=1.5)
    finally:
        feed.close()
    again = Feed(core)  # left open: the stop below must not wait on it for ever
    assert again.next() == {"type": "subscribed"}  # every subscription starts so


def test_a_lost_credential_is_recovered(instance):
    cfg, serve = instance
    cli(cfg, "bootstrap-admin", "root@example.org", link=True)
    core = serve()
    first = core.approve(one_link(cli(cfg, "invite", "ivy@example.org", link=True)[1]))[1]
    who = core.lookup(first["credential"])[1]
    pending = one_link(cli(cfg, "recover", who["user_id"], "--address", "ivy.old@example.org", link=True)[1])
    old = core.lookup(first["credential"])
    assert old == (403, {"reason": "revoked", "retryable": False})

    rc, out, err = cli(cfg, "recover", "ivy.old@example.org", "--address", "ivy.new@example.org", link=True)
    assert rc == 0 and "sign-in moved to ivy.new@example.org" in err, err
    link = one_link(out)
    assert core.approve(pending)[0] == 404  # the earlier recovery link stopped working
    status, again = core.approve(link)
    assert status == 200 and again["outcome"] == "signed_in"
    status, now_who = core.lookup(again["credential"])
    assert status == 200 and now_who["user_id"] == who["user_id"] and now_who["session_ref"] != who["session_ref"]
    assert core.lookup(first["credential"])[0] == 403
    assert core.approve(link)[0] == 404

    # An Instance Admin's recovery needs its current address repeated, and audits every change.
    rc, _, err = cli(cfg, "recover", "root@example.org", "--address", "root2@example.org", link=True)
    assert rc == 1 and "--confirm" in err
    rc, out, _ = cli(cfg, "recover", "root@example.org", "--address", "root2@example.org", "--confirm",
                     "root@example.org", link=True)
    assert rc == 0 and out.startswith(LINK)


def mails(relay):
    """The mails the relay holds, each as its text, oldest first."""
    text = b"".join(relay.received).decode()
    return [m for m in text.split("From: ") if m.strip()]


def mailed_link(relay):
    for line in reversed(b"".join(relay.received).decode().splitlines()):
        if line.startswith(LINK):
            return line.strip()
    raise AssertionError("no link was mailed")


def wait_for_mails(relay, n, bound_s=10.0):
    import time
    end = time.monotonic() + bound_s
    while len(mails(relay)) < n:
        assert time.monotonic() < end, mails(relay)
        time.sleep(0.05)


def test_with_smtp_a_mailed_sign_in_needs_the_code_its_page_shows(mailing_instance, relay):
    cfg, serve = mailing_instance
    core = serve()
    rc, out, err = cli(cfg, "invite", "ivy@example.org")  # mailed: nothing printed, so a pipe is fine
    assert rc == 0 and out == "" and "the invitation was mailed" in err, err
    wait_for_mails(relay, 1)
    status, activated = core.approve(mailed_link(relay))
    assert (status, activated) == (200, {"outcome": "activated"})  # nobody is signed in

    status, started = core.start("ivy@example.org")
    assert status == 202
    rid = started["request_id"]
    wait_for_mails(relay, 2)
    link = mailed_link(relay)
    assert core.poll(rid) == (200, {"state": "pending", "poll_after_ms": 2000})
    status, approval = core.approve(link)
    assert status == 200 and approval["outcome"] == "approved" and set(approval) == {"outcome", "code",
                                                                                      "requested_at"}
    code = approval["code"]
    assert code not in "".join(mails(relay))  # the mail never carries the code
    assert core.poll(rid) == (200, {"state": "approved"})
    wrong = "22222222" if code != "22222222" else "33333333"
    assert core.confirm(rid, wrong) == (422, {"code": "code_rejected", "retryable": False, "attempts_left": 4})
    status, session = core.confirm(rid, code.lower())
    assert status == 200 and set(session) == {"credential", "expires_at"}
    status, who = core.lookup(session["credential"])
    assert status == 200 and who["display_name"] == "ivy@example.org"
    assert core.poll(rid) == (200, {"state": "delivered"})
    assert core.confirm(rid, code)[0] == 404

    # A recovery with SMTP tells the old address and prints nothing; the account signs in at the new one.
    rc, out, err = cli(cfg, "recover", "ivy@example.org", "--address", "ivy.new@example.org")
    assert rc == 0 and out == "" and "the old address was told" in err, err
    wait_for_mails(relay, 4)
    assert any("To: ivy@example.org" in m and "was changed" in m for m in mails(relay))
    assert core.lookup(session["credential"])[0] == 403
