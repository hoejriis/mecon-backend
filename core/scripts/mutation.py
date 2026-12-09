#!/usr/bin/env python3
"""Mutation check for the core's guards: the migration guard (a changed step, a newer database), the integrity refusal
at start, the full writer queue's 503, the /healthz probe cap, the process umask and the file-mode guard of the data
and backup directories, and the identity module's authentication guards (sessions, CSRF and Origin, approve tokens and
invitations used once, `approved` answered once, the bootstrap, no account oracle, the rate limits, hashed credentials
and the service token).

Each mutant breaks one rule in the source; the tests must then fail. A control run of the unmutated tree comes first
and must pass, so a failure is never a broken invocation. Each edit must match its text exactly once; the file is
compared with its backup to prove the edit changed it, and restored afterwards (and compared again) whatever happens.
Run from core/:   python3 scripts/mutation.py [mutant ids...]
"""
import filecmp
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "mecon_core"

MUTANTS = [
    # ---- the migration guard: a changed step ----
    ("c1", "an applied step whose checksum changed is accepted", "migrations.py",
     [("            if checksum != spec.step(version).checksum:", "            if False:")]),
    ("c2", "the checksum leaves out the down script", "migrations.py",
     [(r'\n--down--\n{self.down.strip()}\n"', r'\n"')]),
    ("c3", "the start does not run the migration guard", "service.py",
     [("                M.verify(conn, specs, file)\n                M.ensure_framework(conn)\n",
       "                M.ensure_framework(conn)\n")]),
    # ---- the migration guard: a newer database ----
    ("n1", "a step above the code's head is accepted", "migrations.py",
     [("            if version > spec.head:", "            if False:")]),
    ("n2", "a module the code does not have is accepted", "migrations.py",
     [("        if spec is None:\n            raise MigrationRefused(", "        if False:\n            raise MigrationRefused(")]),
    ("n3", "a gap in the applied steps is accepted", "migrations.py",
     [("        if versions != list(range(1, len(versions) + 1)):\n            raise MigrationRefused",
       "        if False:\n            raise MigrationRefused")]),
    # ---- the integrity refusal at start ----
    ("i1", "a failed start check does not refuse the start", "service.py",
     [("                if problems:\n                    raise StartRefused(f\"{file}: the integrity check failed",
       "                if False:\n                    raise StartRefused(f\"{file}: the integrity check failed")]),
    ("i2", "the start skips quick_check", "integrity.py",
     [("    problems = quick_check(conn)\n", "    problems = []\n")]),
    ("i3", "the start skips foreign_key_check", "integrity.py",
     [('    return [f"foreign_key_check: {p}" for p in foreign_key_check(conn)]\n\n\ndef full_check',
       '    return []\n\n\ndef full_check')]),
    ("i4", "a check that reports problems is read as passed", "integrity.py",
     [('    return [] if rows == ["ok"] else', '    return [] if True else')]),
    ("i5", "a database error during the start check is read as passed", "service.py",
     [("                    problems = start_check(conn)\n                except sqlite3.DatabaseError as e:\n                    problems = [str(e)]\n",
       "                    problems = start_check(conn)\n                except sqlite3.DatabaseError as e:\n                    problems = []\n")]),
    # ---- the full writer queue ----
    ("q1", "the writer queue is unbounded", "writer.py",
     [("queue.Queue(maxsize=bound)", "queue.Queue()")]),
    ("q2", "a job that does not fit is dropped without an error", "writer.py",
     [("            except queue.Full:\n                raise CoreUnavailable", "            except queue.Full:\n                return fut\n                raise CoreUnavailable")]),
    ("q3", "/healthz answers 200 when its probe was not taken", "app.py",
     [("                except Exception:  # a probe not taken (CoreUnavailable) or not committed (SQLite error, timeout)\n                    last[\"ok\"] = False\n",
       "                except Exception:  # a probe not taken (CoreUnavailable) or not committed (SQLite error, timeout)\n                    last[\"ok\"] = True\n")]),
    ("q4", "core_unavailable is answered 500", "app.py",
     [('return JSONResponse({"code": "core_unavailable", "retryable": True}, status_code=503,',
       'return JSONResponse({"code": "core_unavailable", "retryable": True}, status_code=500,')]),
    ("q5", "core_unavailable is not retryable", "app.py",
     [('{"code": "core_unavailable", "retryable": True}', '{"code": "core_unavailable", "retryable": False}')]),
    ("q6", "a queue at its bound is still ready", "service.py",
     [("w.depth() >= w.bound", "w.depth() > w.bound")]),
    ("q7", "/readyz ignores full queues", "app.py",
     [("        if core.full_queues():\n", "        if False:\n")]),
    ("q8", "another route's CoreUnavailable is not mapped to 503", "app.py",
     [("exception_handlers={CoreUnavailable: on_unavailable}", "exception_handlers={}")]),
    # ---- the health probe cap and the file modes ----
    ("h1", "/healthz commits a probe on every request (no cap)", "app.py",
     [("            if last[\"at\"] is None or monotonic() - last[\"at\"] >= interval:", "            if True:")]),
    ("m1", "the process does not set its umask", "service.py",
     [("    os.umask(0o077)\n", "    pass\n")]),
    ("m2", "an existing directory is not tightened to 0700", "service.py",
     [("        os.chmod(path, PRIVATE_MODE)\n    except OSError:", "        pass\n    except OSError:")]),
    ("m3", "a directory that stays accessible does not refuse the start", "service.py",
     [("    if mode & 0o077:\n        raise StartRefused(f\"{what}", "    if False:\n        raise StartRefused(f\"{what}")]),
    # ---- identity: sessions ----
    ("a1", "an expired session is accepted", "identity/service.py",
     [("        if view.expires_at <= now:\n", "        if False:\n")]),
    ("a2", "a revoked session is accepted", "identity/service.py",
     [("        if view.ended_at is not None:\n", "        if False:\n")]),
    ("a3", "an unknown credential is accepted as some session", "identity/store.py",
     [('"WHERE s.credential_hash = ?", (tokens.digest(credential),))',
       '"WHERE s.credential_hash = ? OR 1", (tokens.digest(credential),))')]),
    ("a4", "a session of a disabled account is accepted", "identity/service.py",
     [('        if view.account_state != "active":\n', "        if False:\n")]),
    # ---- identity: CSRF and Origin ----
    ("x1", "the CSRF check on a write is skipped", "identity/service.py",
     [('            if not tokens.csrf_ok(key, view.session_id, body.get("csrf_token")):\n',
       "            if False:\n")]),
    ("x2", "the CSRF token is compared to nothing (any token passes)", "identity/tokens.py",
     [("    return hmac.compare_digest(csrf_for(key, session_id).encode(\"ascii\"), presented.encode(\"utf-8\", \"replace\"))",
       "    return True")]),
    ("o1", "the Origin check on a write lookup is skipped", "identity/service.py",
     [('        if body["purpose"] == "write":\n            if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):\n',
       '        if body["purpose"] == "write":\n            if False:\n')]),
    ("o2", "the Origin check on a login start is skipped", "identity/service.py",
     [('            return 429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait}\n        if not origin_allowed(body["origin"], body["sec_fetch_site"], self.cfg.origins):\n            return 403, {"code": "origin_rejected", "retryable": False}\n        address = ',
       '            return 429, {"code": "rate_limited", "retryable": True, "retry_after_s": wait}\n        if False:\n            return 403, {"code": "origin_rejected", "retryable": False}\n        address = ')]),
    ("o3", "the Origin rule strips every trailing slash", "identity/service.py",
     [('        o = origin[:-1] if origin.endswith("/") else origin\n', '        o = origin.rstrip("/")\n')]),
    # ---- identity: links used once, approved once ----
    ("l1", "an approve token is used twice", "identity/store.py",
     [('    if used_at is not None:\n        return None\n    acct = account_by_id(conn, account_id)\n    if acct is None or acct.state != "active":',
       '    if False:\n        return None\n    acct = account_by_id(conn, account_id)\n    if acct is None or acct.state != "active":')]),
    ("l2", "approved is answered twice", "identity/store.py",
     [('    if delivered_at is not None:\n        return "delivered"\n', '    if False:\n        return "delivered"\n')]),
    ("l3", "an invitation is used twice", "identity/store.py",
     [('    if used_at is not None:\n        return None\n    acct = account_by_id(conn, account_id)\n    if acct is None or acct.state == "disabled":',
       '    if False:\n        return None\n    acct = account_by_id(conn, account_id)\n    if acct is None or acct.state == "disabled":')]),
    ("l4", "an expired link still approves", "identity/store.py",
     [("    if row is None or now >= row[3]:\n        return None\n", "    if row is None:\n        return None\n")]),
    ("l5", "confirming a login link signs the confirming browser in", "identity/store.py",
     [('        return {"outcome": "approved"}\n    s = create_session', '        pass\n    s = create_session')]),
    ("b1", "the bootstrap is allowed with an account present", "identity/store.py",
     [("    if account_count(conn) > 0:\n", "    if False:\n")]),
    # ---- identity: no account oracle ----
    ("u1", "a mail is sent for an address with no account", "identity/service.py",
     [("        if account is not None and token is not None and self.mail is not None:\n",
       "        if self.mail is not None:\n"),
      ("                self.mail.put(link_mail(account.address, link_for(self.cfg.public_base_url, token),\n",
       "                self.mail.put(link_mail(address, link_for(self.cfg.public_base_url, token or \"none\"),\n"),
      ("            if not self.mail_limit.hit(account.account_id):\n", "            if not self.mail_limit.hit(address):\n")]),
    ("u2", "an unknown address gets a different expiry", "identity/store.py",
     [("                                          LOGIN_LIFETIME_S, with_token=active is not None)",
       "                                          LOGIN_LIFETIME_S if active else LOGIN_LIFETIME_S - 1, with_token=active is not None)")]),
    ("u3", "an unknown well-formed request id reads expired at once", "identity/store.py",
     [('            return "expired"\n        return "pending"\n', '            return "expired"\n        return "expired"\n')]),
    # ---- identity: rate limits ----
    ("r1", "the login start limit is not applied", "identity/service.py",
     [('        wait = self.start_limit.hit(body["client_address"])\n        if wait:\n',
       '        wait = self.start_limit.hit(body["client_address"])\n        if False:\n')]),
    ("r2", "the poll limit is not applied", "identity/service.py",
     [('        wait = self.poll_limit.hit(body["client_address"])\n        if wait:\n',
       '        wait = self.poll_limit.hit(body["client_address"])\n        if False:\n')]),
    ("r3", "the link confirmation limit is not applied", "identity/service.py",
     [('        wait = self.approve_limit.hit(body["client_address"])\n        if wait:\n',
       '        wait = self.approve_limit.hit(body["client_address"])\n        if False:\n')]),
    ("r4", "the per-account mail limit is not applied", "identity/service.py",
     [("            if not self.mail_limit.hit(account.account_id):\n", "            if True:\n")]),
    ("r5", "a limit never refuses", "identity/limits.py",
     [("            if entry[1] >= self.limit:\n", "            if False:\n")]),
    ("r6", "the limit table grows without bound", "identity/limits.py",
     [("        if len(self._keys) <= self.max_keys:\n            return\n", "        return\n")]),
    # ---- identity: stored secrets ----
    ("s1", "a session credential is stored in clear", "identity/store.py",
     [('"VALUES (?, ?, ?, ?, ?)", (s.session_id, account_id, tokens.digest(credential), now, s.expires_at))',
       '"VALUES (?, ?, ?, ?, ?)", (s.session_id, account_id, credential, now, s.expires_at))'),
      ('"WHERE s.credential_hash = ?", (tokens.digest(credential),))', '"WHERE s.credential_hash = ?", (credential,))')]),
    ("s2", "an approve token is stored in clear", "identity/store.py",
     [("(request_id, kind, account_id, tokens.digest(token) if token else None, now, expires))",
       "(request_id, kind, account_id, token, now, expires))"),
      ('"WHERE token_hash = ?", (tokens.digest(token),))', '"WHERE token_hash = ?", (token,))')]),
    # ---- identity: the service token ----
    ("t1", "the service token is compared as a plain string", "identity/tokens.py",
     [("    return hmac.compare_digest(expected, presented)", "    return expected == presented")]),
    ("t2", "the service token is not checked on the lookup and reader-core routes", "identity/http.py",
     [('        async def handler(request: Request) -> Response:\n            if not identity.service_token_ok(request.headers.get("authorization")):\n',
       '        async def handler(request: Request) -> Response:\n            if False:\n')]),
    ("t3", "the service token is not checked on the revocation feed", "identity/http.py",
     [('    async def revocations(request: Request) -> Response:\n        if not identity.service_token_ok(request.headers.get("authorization")):\n',
       '    async def revocations(request: Request) -> Response:\n        if False:\n')]),
    ("t4", "any Authorization header passes", "identity/tokens.py",
     [('    if not authorization or not authorization.startswith("Bearer "):\n        return False\n',
       '    if not authorization or not authorization.startswith("Bearer "):\n        return True\n')]),
]


def run_tests():
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider"],
                           cwd=ROOT, capture_output=True, text=True, env=env, timeout=300)
    except subprocess.TimeoutExpired:
        return 124, "FAILED (timeout: the suite hung under this mutant)"
    return p.returncode, p.stdout + p.stderr


def main(argv):
    wanted = set(argv)
    unknown = wanted - {m[0] for m in MUTANTS}
    if unknown:
        print(f"unknown mutant ids: {sorted(unknown)}")
        return 2
    rc, out = run_tests()
    if rc != 0:
        print("control run FAILED; no mutant was tried\n" + out[-3000:])
        return 1
    print("control run passed")
    survived = []
    with tempfile.TemporaryDirectory() as tmp:
        for mid, desc, default_file, edits in MUTANTS:
            if wanted and mid not in wanted:
                continue
            files = sorted({e[2] if len(e) > 2 else default_file for e in edits})
            backups = {}
            try:
                for f in files:
                    b = pathlib.Path(tmp) / f"{mid}-{f.replace('/', '_')}"  # a module's file: identity/store.py
                    shutil.copy2(SRC / f, b)
                    backups[f] = b
                for e in edits:
                    old, new = e[0], e[1]
                    f = e[2] if len(e) > 2 else default_file
                    text = (SRC / f).read_text("utf-8")
                    n = text.count(old)
                    if n != 1:
                        raise SystemExit(f"{mid}: the text to replace occurs {n} times in {f}, expected once")
                    (SRC / f).write_text(text.replace(old, new), "utf-8")
                for f in files:
                    if filecmp.cmp(SRC / f, backups[f], shallow=False):
                        raise SystemExit(f"{mid}: the edit did not change {f}")
                rc, out = run_tests()
            finally:
                for f, b in backups.items():
                    shutil.copy2(b, SRC / f)
                    if not filecmp.cmp(SRC / f, b, shallow=False):
                        raise SystemExit(f"{mid}: {f} was not restored")
            if rc == 0:
                survived.append(mid)
                print(f"SURVIVED {mid}: {desc}")
            else:
                print(f"killed   {mid}: {desc}")
    if survived:
        print(f"{len(survived)} mutant(s) survived: {' '.join(survived)}")
        return 1
    print("every mutant was killed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
