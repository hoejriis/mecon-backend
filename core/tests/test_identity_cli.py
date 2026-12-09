"""The identity commands and config: bootstrap only on an empty instance (one BEGIN IMMEDIATE step), printed bearer
links only to a terminal or a new mode-600 file, invite, recover and disable with their audit entries; the [identity]
config section and its secret files; the bounded, fail-closed rate-limit table; the SMTP mailer."""
import os
import socketserver
import threading

import pytest

from helpers import write_toml
from identity_helpers import key_file, token_file
from mecon_core import config as C
from mecon_core import cli
from mecon_core.cli import main
from mecon_core.db import connect
from mecon_core.identity import store
from mecon_core.identity.limits import RateLimit, client_key
from mecon_core.identity.mailer import Mail, MailQueue, SmtpMailer, link_mail

LINK = "https://reader.example.org/api/reader/v1/login/link#token="


def identity_toml(tmp_path, extra: str = "") -> str:
    path, _ = token_file(tmp_path)
    return (f'[identity]\norigins = ["https://reader.example.org"]\n'
            f'public_base_url = "https://reader.example.org/api/reader/v1"\ntoken_file = "{path}"\n'
            f'hmac_key_file = "{key_file(tmp_path)}"\n{extra}')


@pytest.fixture
def cfg(tmp_path):
    p = tmp_path / "c.toml"
    write_toml(p, str(tmp_path / "data"))
    p.write_text(p.read_text() + identity_toml(tmp_path))
    return str(p)


@pytest.fixture
def tty(monkeypatch):
    """stdout reads as a terminal (capsys's stand-in is not one)."""
    monkeypatch.setattr(cli, "stdout_is_terminal", lambda: True)


def accounts(tmp_path):
    conn = connect(str(tmp_path / "data" / "core.sqlite3"), read_only=True)
    try:
        return conn.execute("SELECT address, instance_admin, state FROM identity_accounts ORDER BY created_at, "
                            "address").fetchall()
    finally:
        conn.close()


def audit(tmp_path):
    conn = connect(str(tmp_path / "data" / "core.sqlite3"), read_only=True)
    try:
        return conn.execute("SELECT actor, action, target, detail FROM identity_audit ORDER BY seq").fetchall()
    finally:
        conn.close()


def test_bootstrap_makes_the_first_admin_and_prints_one_bearer_link_with_its_expiry(cfg, tmp_path, capsys, tty):
    assert main(["--config", cfg, "bootstrap-admin", " Root@Example.org "]) == 0
    out, err = capsys.readouterr()
    lines = out.splitlines()
    assert len(lines) == 1 and lines[0].startswith(LINK) and len(lines[0]) == len(LINK) + 43
    assert "first Instance Admin" in err and "bearer link" in err and lines[0] not in err
    assert "until 20" in err and "recover" in err  # the expiry, and how a lost link is replaced
    assert accounts(tmp_path) == [("root@example.org", 1, "active")]
    [(actor, action, target, detail)] = audit(tmp_path)
    assert (actor, action) == ("local operator", "bootstrap-admin") and target.startswith("acc_")
    assert "r***@example.org" in detail and "root@" not in detail


def test_a_printing_command_is_refused_before_any_change_when_stdout_is_not_a_terminal(cfg, tmp_path, capsys):
    assert main(["--config", cfg, "bootstrap-admin", "root@example.org"]) == 1
    out, err = capsys.readouterr()
    assert out == "" and "not a terminal" in err and "--print-link-to-file" in err
    assert main(["--config", cfg, "invite", "ivy@example.org"]) == 1
    assert accounts(tmp_path) == []


def test_the_link_can_go_to_a_new_file_of_mode_600(cfg, tmp_path, capsys):
    f = tmp_path / "link.txt"
    assert main(["--config", cfg, "bootstrap-admin", "root@example.org", "--print-link-to-file", str(f)]) == 0
    out, err = capsys.readouterr()
    assert out == "" and str(f) not in err
    assert (os.stat(f).st_mode & 0o777) == 0o600
    link = f.read_text().strip()
    assert link.startswith(LINK) and link not in err
    # An existing file is never overwritten, and the command changes nothing then.
    assert main(["--config", cfg, "invite", "ivy@example.org", "--print-link-to-file", str(f)]) == 1
    assert "cannot be created" in capsys.readouterr().err and f.read_text().strip() == link
    assert accounts(tmp_path) == [("root@example.org", 1, "active")]
    # A refused command removes the file it made.
    g = tmp_path / "second.txt"
    assert main(["--config", cfg, "bootstrap-admin", "x@example.org", "--print-link-to-file", str(g)]) == 1
    assert not g.exists()


def test_bootstrap_is_refused_once_any_account_exists(cfg, tmp_path, capsys, tty):
    assert main(["--config", cfg, "invite", "ivy@example.org"]) == 0
    capsys.readouterr()
    assert main(["--config", cfg, "bootstrap-admin", "root@example.org"]) == 1
    out, err = capsys.readouterr()
    assert out == "" and "has accounts already" in err
    assert accounts(tmp_path) == [("ivy@example.org", 0, "invited")]


def test_two_bootstraps_cannot_both_pass(tmp_path):
    """The no-account check and the insert are one BEGIN IMMEDIATE step: a bootstrap that starts while another writer
    holds the lock waits for it, then sees its account and is refused (never an SQLite error, never two admins)."""
    from mecon_core.config import IdentityConfig
    from mecon_core.identity import commands
    from mecon_core.service import Core
    from helpers import make_cfg
    core = Core(make_cfg(tmp_path)).open()
    core.close()
    path = str(tmp_path / "data" / "core.sqlite3")
    icfg = IdentityConfig(origins=("https://reader.example.org",), public_base_url="https://reader.example.org",
                          token_file="/unused")
    first, second = connect(path, busy_timeout_ms=10_000), connect(path, busy_timeout_ms=10_000)
    result = {}
    try:
        first.execute("BEGIN IMMEDIATE")
        store.bootstrap_admin(first, "one@example.org", None, 1_900_000_000)

        def run():
            try:
                result["out"] = commands.bootstrap_admin(second, icfg, "two@example.org", None, 1_900_000_001)
            except Exception as e:  # noqa: BLE001
                result["err"] = e
        t = threading.Thread(target=run)
        t.start()
        t.join(0.5)
        assert t.is_alive()  # it waits for the write lock before reading anything
        first.execute("COMMIT")
        t.join(10)
    finally:
        first.close()
        second.close()
    assert isinstance(result.get("err"), store.IdentityRefused), result
    assert [a for a, _, _ in accounts(tmp_path)] == ["one@example.org"]


def test_invite_without_smtp_prints_a_bearer_link_and_an_invited_address_may_be_invited_again(cfg, tmp_path, capsys,
                                                                                              tty):
    assert main(["--config", cfg, "invite", "ivy@example.org", "--admin"]) == 0
    out, err = capsys.readouterr()
    assert out.startswith(LINK) and "no SMTP is configured" in err and "bearer link" in err
    assert accounts(tmp_path) == [("ivy@example.org", 1, "invited")]
    assert main(["--config", cfg, "invite", "IVY@example.org"]) == 0  # still invited: a new link, the old one void
    out2, _ = capsys.readouterr()
    assert out2 != out and accounts(tmp_path) == [("ivy@example.org", 0, "invited")]
    assert [a for _, a, _, _ in audit(tmp_path)] == ["invite", "re-invite"]


def test_recover_and_disable_from_the_command_line(cfg, tmp_path, capsys, tty):
    main(["--config", cfg, "invite", "ivy@example.org"])
    main(["--config", cfg, "invite", "root@example.org", "--admin"])
    capsys.readouterr()
    assert main(["--config", cfg, "recover", "ivy@example.org", "--address", "ivy.new@example.org"]) == 0
    out, err = capsys.readouterr()
    assert out.startswith(LINK) and "sign-in moved to ivy.new@example.org" in err
    assert main(["--config", cfg, "disable", "ivy.new@example.org"]) == 0
    assert "disabled" in capsys.readouterr().err
    assert accounts(tmp_path)[0] == ("ivy.new@example.org", 0, "disabled")
    assert main(["--config", cfg, "recover", "ivy.new@example.org", "--address", "x@example.org"]) == 1
    assert "disabled" in capsys.readouterr().err
    assert main(["--config", cfg, "disable", "nobody@example.org"]) == 1
    assert "no such account" in capsys.readouterr().err
    # An Instance Admin's recovery needs its current address repeated.
    assert main(["--config", cfg, "recover", "root@example.org", "--address", "r2@example.org"]) == 1
    assert "--confirm" in capsys.readouterr().err
    assert main(["--config", cfg, "recover", "root@example.org", "--address", "r2@example.org",
                 "--confirm", "other@example.org"]) == 1
    assert "does not match" in capsys.readouterr().err
    assert main(["--config", cfg, "recover", "root@example.org", "--address", "r2@example.org",
                 "--confirm", "Root@Example.org"]) == 0
    capsys.readouterr()
    actions = [(a, t) for _, a, t, _ in audit(tmp_path)]
    assert [a for a, _ in actions] == ["invite", "invite", "recover", "disable", "recover"]
    assert all(t.startswith("acc_") for _, t in actions)
    assert all("ivy.new@" not in d and "root@" not in d for *_, d in audit(tmp_path))


def test_the_last_active_instance_admin_cannot_be_disabled(cfg, tmp_path, capsys, tty):
    main(["--config", cfg, "bootstrap-admin", "root@example.org"])
    main(["--config", cfg, "invite", "second@example.org", "--admin"])  # invited, not active: it does not count
    capsys.readouterr()
    assert main(["--config", cfg, "disable", "root@example.org"]) == 1
    assert "last active Instance Admin" in capsys.readouterr().err
    assert accounts(tmp_path)[0] == ("root@example.org", 1, "active")
    from mecon_core.identity import commands
    conn = connect(str(tmp_path / "data" / "core.sqlite3"))
    try:
        commands.immediate(conn, lambda c: c.execute("UPDATE identity_accounts SET state = 'active' "
                                                     "WHERE address = 'second@example.org'"))
    finally:
        conn.close()
    assert main(["--config", cfg, "disable", "root@example.org"]) == 0  # another active admin remains
    assert main(["--config", cfg, "disable", "second@example.org"]) == 1


def test_the_link_commands_need_the_identity_section(tmp_path, capsys):
    p = write_toml(tmp_path / "plain.toml", str(tmp_path / "data"))
    assert main(["--config", p, "invite", "ivy@example.org"]) == 1
    assert "no [identity] section" in capsys.readouterr().err


def test_a_bad_address_is_refused(cfg, capsys, tty):
    assert main(["--config", cfg, "invite", "not an address"]) == 1
    assert "not an address" in capsys.readouterr().err


def test_a_command_beside_a_serving_core_writes_without_the_lock(cfg, tmp_path, capsys, tty):
    from mecon_core.config import load
    from mecon_core.service import Core
    core = Core(load(cfg)).open()  # holds the directory lock, schema at head
    try:
        assert main(["--config", cfg, "invite", "ivy@example.org"]) == 0
    finally:
        core.close()
    assert accounts(tmp_path) == [("ivy@example.org", 0, "invited")]


# ---- config ----

def parse(tmp_path, extra: str):
    p = tmp_path / "c.toml"
    p.write_text('config_version = 1\n[storage]\ndata_dir = "/d"\n' + extra)
    return C.load(str(p))


def test_the_identity_section_is_read(tmp_path):
    cfg = parse(tmp_path, identity_toml(tmp_path, '[identity.smtp]\nhost = "smtp.example.org"\nport = 587\n'
                                                  'sender = "mecon@example.org"\npassword_file = "/run/p"\n'))
    i = cfg.identity
    assert i.origins == ("https://reader.example.org",)
    assert i.public_base_url == "https://reader.example.org/api/reader/v1"
    assert i.smtp == C.SmtpConfig(host="smtp.example.org", port=587, sender="mecon@example.org",
                                  password_file="/run/p", tls="starttls")
    assert parse(tmp_path, "").identity is None


@pytest.mark.parametrize("extra, reason", [
    ('[identity]\norigins = ["https://r.example.org"]\npublic_base_url = "https://r.example.org"\n',
     "identity.token_file is missing"),
    ('[identity]\norigins = ["https://r.example.org"]\npublic_base_url = "https://r.example.org"\ntoken_file = "/t"\n',
     "identity.hmac_key_file is missing"),
    ('[identity]\norigins = []\npublic_base_url = "https://r.example.org"\ntoken_file = "/t"\nhmac_key_file = "/k"\n', "0 entries"),
    ('[identity]\norigins = ["https://r.example.org/path"]\npublic_base_url = "https://r.example.org"\n'
     'token_file = "/t"\nhmac_key_file = "/k"\n', "is not an origin"),
    ('[identity]\norigins = ["http://r.example.org"]\npublic_base_url = "https://r.example.org"\ntoken_file = "/t"\nhmac_key_file = "/k"\n',
     "plain http"),
    ('[identity]\norigins = ["https://r.example.org"]\npublic_base_url = "http://r.example.org"\ntoken_file = "/t"\nhmac_key_file = "/k"\n',
     "plain http"),
    ('[identity]\norigins = ["https://r.example.org"]\npublic_base_url = "https://r.example.org"\ntoken = "x"\n'
     'token_file = "/t"\nhmac_key_file = "/k"\n', "unknown config keys in [identity]: ['token']"),
    ('[identity]\norigins = ["https://r.example.org"]\npublic_base_url = "https://r.example.org"\ntoken_file = "/t"\nhmac_key_file = "/k"\n'
     '[identity.smtp]\nhost = "smtp.example.org"\nport = 25\nsender = "s@example.org"\npassword = "x"\n',
     "unknown config keys in [identity.smtp]: ['password']"),
    ('[identity]\norigins = ["https://r.example.org"]\npublic_base_url = "https://r.example.org"\ntoken_file = "/t"\nhmac_key_file = "/k"\n'
     '[identity.smtp]\nhost = "smtp.example.org"\nport = 25\nsender = "s@example.org"\ntls = "none"\n',
     "loopback"),
    ('[identity.smtp]\nhost = "smtp.example.org"\nport = 25\nsender = "s@example.org"\n',
     "identity.origins is missing"),
])
def test_a_bad_identity_section_is_refused(tmp_path, extra, reason):
    with pytest.raises(C.ConfigError) as e:
        parse(tmp_path, extra)
    assert reason in str(e.value)


def test_loopback_may_be_plain(tmp_path):
    cfg = parse(tmp_path, '[identity]\norigins = ["http://127.0.0.1:5173"]\npublic_base_url = "http://localhost:8080"\n'
                          'token_file = "/t"\nhmac_key_file = "/k"\n[identity.smtp]\nhost = "127.0.0.1"\nport = 2525\n'
                          'sender = "s@example.org"\ntls = "none"\n')
    assert cfg.identity.smtp.tls == "none"


def test_no_identity_key_takes_a_secret_by_value():
    assert C.secret_keys_by_value() == []
    assert "token_file" in C.SCHEMA["identity"] and "password_file" in C.SCHEMA["identity.smtp"]
    assert "hmac_key_file" in C.SCHEMA["identity"]


@pytest.mark.parametrize("content, mode, reason", [
    (b"x" * 40, 0o640, "group or other"), (b"x" * 40, 0o604, "group or other"), (b"x" * 31 + b"\n", 0o600, "fewer"),
    (b"", 0o600, "fewer"), (None, None, "no such file")])
def test_a_secret_file_is_refused_without_its_path_or_value(tmp_path, content, mode, reason):
    p = tmp_path / "secret-file-name"
    if content is not None:
        p.write_bytes(content)
        os.chmod(p, mode)
    with pytest.raises(C.ConfigError) as e:
        C.read_secret_file(str(p), what="identity.token_file", min_bytes=32)
    assert reason in str(e.value) and "secret-file-name" not in str(e.value) and "xxxx" not in str(e.value)


def test_a_secret_file_loses_exactly_one_trailing_newline(tmp_path):
    p = tmp_path / "s"
    for content, want in ((b"abc\n", b"abc"), (b"abc\r\n", b"abc"), (b"abc\n\n", b"abc\n"), (b" abc ", b" abc ")):
        if p.exists():
            os.chmod(p, 0o600)
        p.write_bytes(content)
        os.chmod(p, 0o400)
        assert C.read_secret_file(str(p), what="k") == want


# ---- the bounded rate-limit table ----

def test_a_rate_limit_counts_per_key_and_resets_after_its_window():
    t = [0.0]
    lim = RateLimit(3, 10, clock=lambda: t[0])
    assert [lim.hit("a") for _ in range(3)] == [0, 0, 0]
    assert lim.hit("a") == 10 and lim.hit("b") == 0
    t[0] = 9.5
    assert lim.hit("a") == 1
    t[0] = 10
    assert lim.hit("a") == 0


def test_the_rate_limit_table_is_bounded_and_fails_closed_when_full():
    t = [0.0]
    lim = RateLimit(1, 60, max_keys=100, clock=lambda: t[0])
    assert lim.hit("victim") == 0
    results = [lim.hit(f"203.0.113.{i}") for i in range(1000)]
    assert len(lim) == 100 and results.count(0) == 99 and lim.refused_full == 901
    assert lim.hit("victim") > 0  # a flood of new keys did not push the victim's count out
    t[0] = 61
    assert lim.hit("one more") == 0 and len(lim) <= 100


def test_an_ipv6_client_is_counted_by_its_64():
    assert client_key("2001:db8:1:2:aaaa::1") == client_key("2001:db8:1:2:bbbb::9") == "2001:db8:1:2::/64"
    assert client_key("2001:db8:1:3::1") != client_key("2001:db8:1:2::1")
    assert client_key("192.0.2.7") == "192.0.2.7" and client_key("::ffff:192.0.2.7") == "192.0.2.7"


# ---- the SMTP mailer ----

class _Smtp(socketserver.StreamRequestHandler):
    """A loopback SMTP relay that keeps what it is sent (no TLS: config allows tls = none only on loopback)."""

    def handle(self):
        self.wfile.write(b"220 relay.example.org\r\n")
        data = False
        while True:
            line = self.rfile.readline()
            if not line:
                return
            if data:
                if line == b".\r\n":
                    data = False
                    self.wfile.write(b"250 ok\r\n")
                else:
                    self.server.received.append(line)
                continue
            cmd = line.strip().upper()
            if cmd.startswith(b"EHLO"):
                self.wfile.write(b"250-relay.example.org\r\n250 AUTH PLAIN\r\n")
            elif cmd.startswith(b"AUTH PLAIN"):
                self.server.auth.append(line.strip())
                self.wfile.write(b"235 ok\r\n")
            elif cmd == b"DATA":
                data = True
                self.wfile.write(b"354 go\r\n")
            elif cmd == b"QUIT":
                self.wfile.write(b"221 bye\r\n")
                return
            else:
                self.wfile.write(b"250 ok\r\n")


def test_the_mailer_sends_through_a_relay_and_reads_its_password_file(tmp_path):
    srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _Smtp)
    srv.received, srv.auth = [], []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    pw = tmp_path / "smtp-password"
    pw.write_text("synthetic-password\n")
    os.chmod(pw, 0o600)
    try:
        m = SmtpMailer(host="127.0.0.1", port=srv.server_address[1], sender="mecon@example.org",
                       username=None, password_file=str(pw), tls="none")
        q = MailQueue(m)
        assert q.put(link_mail("ivy@example.org", LINK + "x" * 43, purpose="invite", lifetime="7 days"))
        q.join()
    finally:
        srv.shutdown()
        srv.server_close()
    text = b"".join(srv.received).decode()
    assert "To: ivy@example.org" in text and LINK + "x" * 43 in text and q.failed == 0
    assert len(srv.auth) == 1


def test_a_full_mail_queue_drops_and_counts():
    gate = threading.Event()

    class Slow:
        def send(self, mail):
            gate.wait(5)
    q = MailQueue(Slow(), bound=1)
    results = [q.put(Mail("a@example.org", "s", "b")) for _ in range(4)]
    gate.set()
    q.join()
    assert results.count(False) >= 2 and q.dropped == results.count(False)


def test_store_addresses_are_trimmed_and_lower_cased():
    assert store.normalize_address("  Ivy@Example.ORG ") == "ivy@example.org"
    for bad in ("", "ivy", "a b@example.org", "a@b@example.org", "x" * 250 + "@example.org"):
        with pytest.raises(store.IdentityRefused):
            store.normalize_address(bad)
