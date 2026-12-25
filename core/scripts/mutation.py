#!/usr/bin/env python3
"""Mutation check for the core's guards: the migration guard (a changed step, a newer database), the integrity refusal
at start, the full writer queue's 503, the /healthz probe cap, the process umask and the file-mode guard of the data
and backup directories, and the identity module's authentication guards (sessions, CSRF and Origin, approve tokens and
invitations used once, `approved` answered once, the bootstrap, no account oracle, the rate limits, hashed credentials
and the service token), and the devices module's rules (one assignee per device, five per account, assignments kept
as history, the named preconditions, the audit and authorization_changed triggers, the system unassignment on disable,
the last owner, members who hold devices, the views), its commands' transaction and the module dependencies, and
the capability resolver (the route wrapper's call, the session re-check, deny by default, the same 404 for forbidden,
the reader rows of the table, the list scope, /lookup's areas and break_glass) and its cursor codec, and the two
reader-core operations it serves: listDevices (scoped in SQL, full pages, signed cursors) and readEvents (filtered
when read, the session and scope re-read on each poll round, never-issued and pruned cursors, coalescing), and the
isolation suite and the route walker (lists and the event feed scoped to the assignee, the same 404, a reassignment
ending the former holder's view, an admin route that leaks, a route the walker cannot classify, and the walker's own
rules: its classification, its callers, its paging and event reads, and its canary check), and the tokens module
(each class's default and cap, refused never clamped, the bearer-first refusal, hash-only storage, each live check,
the agent token's lookup, areas, fleet bound, rate limit, last use and write audit, the revocation feed and each
cascade). The walker's mutants edit the test helpers (``../../tests/...``); its self-tests kill them. And enrolment
(contracts/device-management/v1): the binding verified for this enrolment's nonce, one device id and one node key
(in the code and in the schema), a nonce spent by its bind, the nonce read by the enrolee only and only while open,
the read-back's signature and its claims, the opener's authority, and the jobs ports that read an enrolled device's id
and key. And the device-request signer (the firmware's authority contract): the domain, its NUL and the suffix, the
device's own node key as the target and no signing without one, the job number increased and raised above a replay's
mark, a retry's stored bytes, the key file's mode, owner and link checks, the key out of ``repr``, the broker bound,
the channel nonce, the job id's range and need, the generated file's mode, the core's wiring and the worker's
refusal handling. And the Deployment authority (Issue #520): the authority set's domain and its NUL, the first set's
epoch, the start's root, revision and member checks, the root key file's custody and the root key out of ``repr`` and
pickling, the recovery file never replaced, the passphrase never from the environment, the Deployment id's
derivation, the set stored as its exact bytes, the manager never signing an authority update, the config's
cross-check, and the sealed root: the Montgomery map, the clamping, the HKDF info (domain, NUL, epoch) and salt, the
associated data, the all-zero shared secret refused, and the backup carrying the seal. And revocation and root rotation (Issue #512): the statement signed by the old root
under its own domain with its NUL and ``to_epoch`` = ``from_epoch`` + 1, the set's domain, the collision and ``key_in_use`` refusals,
the newest 16 revoked, the revision and admitted revisions, the 8-statement window and its refusals, the statements' order and
place in the update request, the chain's limit and an atomic rotation. And taking over a running Deployment (Issue #17): the chain and handover statements verified as received under the previous key, each field and comparison, the chain's limit, the set's checks, the one transaction and the byte-exact storage, and the operator commands' wiring. And endpoint discovery (Issue #177): the host allowlist (the refusal, this instance's hosts only, lower case, no port),
the root chain verified link by link, the Deployment id's derivation and match, the root and instance key matches, the
public form's filtering, the limits, the RFC 8785 order and the signature text, and the routes' token and body checks.
Those mutants name their own
test files (a fifth member), so they do not rerun the whole suite.

Each mutant breaks one rule in the source; the tests must then fail. A control run of the unmutated tree comes first
and must pass, so a failure is never a broken invocation. Each edit must match its text exactly once; the file is
compared with its backup to prove the edit changed it, and restored afterwards (and compared again) whatever happens.
Run from core/:   python3 scripts/mutation.py [mutant ids...]
MUTATION_BASE=<commit> runs only the mutants on lines changed since that commit (see scripts/mutation_select.py); a
changed test file adds the mutants that run it, a changed entry of MUTANTS is run, and a change to a test helper, a
fixture, conftest.py, the pytest configuration or this script outside MUTANTS selects every mutant. --count prints the number selected (and writes
count=<n> to $GITHUB_OUTPUT) without running anything; a shard with nothing selected exits 0 at once.
MUTATION_TESTS="tests/a.py tests/b.py" runs those test files instead of the whole suite (a targeted run). A mutant
with a fifth member runs those test files (and the control run includes them).
A mutant runs only the tests that reach the lines it edits: the control run records, per test, the source lines it runs
(scripts/mutation_cov.py), and a mutant is tried with those node ids. An edit no test is recorded to reach falls back to
the selection above and prints "fallback: no coverage for <file>:<lines>". Every result line names the tests run (their
count and the first few). --all-tests (or MUTATION_ALL_TESTS=1) runs the whole selection for every mutant instead.
"""
import filecmp
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "mecon_core"

sys.path.insert(0, str(ROOT.parent / "scripts"))
import mutation_select  # noqa: E402  (the selection of the mutants a pull request has to run; standard library only)
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mutation_cov  # noqa: E402  (the tests that reach a mutant's line)

# MUTATION_BASE (a commit) restricts the run to the mutants whose edit lies on a line changed since it (a pull request);
# unset, every mutant runs. A change to any path here selects every mutant: the coverage helper, the selection, the pytest
# configuration and the contracts. The tests and this script select by what they change (Issue #201), see NARROW.
ALWAYS = ["core/scripts/mutation_cov.py",
          "scripts/mutation_select.py",
          "core/pyproject.toml"]

# The contract files core's tests read (Issue #237). A change under one of these selects the mutants the named tests
# run, as a change to those test files would; a contract no core test reads selects nothing. The workflow's `paths:`
# filter lists the same directories, so such a change also starts this workflow (scripts/test_trigger_paths.py pins
# the two lists to each other).
CONTRACT_READS = {
    "contracts/endpoint-discovery/v1/": ["tests/test_federation_discovery.py", "tests/test_endpoint_exchange.py"],
    "contracts/device-management/v1/": ["tests/test_access.py", "tests/test_devices_enrolment_cases.py",
                                         "tests/test_devices_reads_cases.py"],
    "contracts/broker/v1/": ["tests/test_broker_admin.py"],
    "contracts/access-tokens/v1/": ["tests/test_tokens_cases.py"],
    "contracts/device-dispatch/v1/": ["tests/test_jobs_dispatch_cases.py", "tests/test_jobs_lifecycle_cases.py"],
    "contracts/job-lifecycle/v1/": ["tests/test_jobs_lifecycle_cases.py"],
}


def spans(m):
    """The (repository path, text to replace) of each edit of a mutant, for the selection."""
    return [(mutation_select.repo_path(SRC / (e[2] if len(e) > 2 else m[2])), e[0]) for e in m[3]]

def _repo_tests(names):
    return [mutation_select.repo_path(ROOT / t) for t in names]


def _tests_of(m):
    """The test files a mutant runs on its own (its fifth member), as repository paths; None for the default run."""
    return _repo_tests(m[4]) if len(m) > 4 and m[4] else None


# A changed `test_*.py` selects the mutants that run it: those naming it as their own tests, and those on the default run
# (MUTATION_TESTS when set, else the whole suite). A changed helper, fixture or conftest.py under core/tests/ selects
# every mutant. A change to this script selects the MUTANTS entries it added or changed; one outside MUTANTS and the
# test-file constants it names selects every mutant.
NARROW = mutation_select.Narrowing("core/scripts/mutation.py", "core/tests/", _tests_of,
                                   _repo_tests(os.environ.get("MUTATION_TESTS", "").split()) or None,
                                   reads={k: _repo_tests(v) for k, v in CONTRACT_READS.items()})

READS_TESTS = ("tests/test_devices_reads_cases.py",)
ENROL_TESTS = ("tests/test_devices_enrolment.py", "tests/test_devices_enrolment_cases.py")
COVERAGE_TESTS = ("tests/test_coverage_sources.py",)
SIGNER_TESTS = ("tests/test_jobs_signer.py",)
DISC_TESTS = ("tests/test_federation_discovery.py",)
EXCH_TESTS = ("tests/test_endpoint_exchange.py",)
RT_TESTS = ("tests/test_federation_rotation.py",)
HO_TESTS = ("tests/test_federation_handover.py",)
BA_TESTS = ("tests/test_broker_admin.py",)
BO_TESTS = ("tests/test_broker_ops.py", "tests/test_broker_admin.py")
BI_TESTS = ("tests/test_backend_import.py",)
DA_TESTS = ("tests/test_federation_authority.py", "tests/test_federation_rootseal.py")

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
    ("a4", "a session of an invited or disabled account is accepted", "identity/service.py",
     [('        if view.account_state != "active":\n', "        if False:\n")]),
    ("a5", "a change of an account's admin flag or state ends no session", "identity/migrations.py",
     [("WHEN OLD.instance_admin IS NOT NEW.instance_admin OR OLD.state IS NOT NEW.state\n", "WHEN 0\n")]),
    ("a6", "the feed's session_ref is the stored credential hash", "identity/store.py",
     [("    s = NewSession(tokens.new_id(\"ses\"), tokens.new_id(\"sref\"), credential, end)",
       "    s = NewSession(tokens.new_id(\"ses\"), tokens.digest(credential), credential, end)")]),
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
     [('            return 403, {"code": "origin_rejected", "retryable": False}\n        address = ',
       '            pass\n        address = ')]),
    ("o3", "the Origin rule strips every trailing slash", "identity/service.py",
     [('        o = origin[:-1] if origin.endswith("/") else origin\n', '        o = origin.rstrip("/")\n')]),
    ("o4", "the approve POST is taken without the Origin check", "identity/service.py",
     [('            return 403, {"code": "origin_rejected", "retryable": False}\n        token, now = ',
       '            pass\n        token, now = ')]),
    # ---- identity: links used once, the code ----
    ("l1", "an approve token is used twice", "identity/store.py",
     [("    if now >= expires_at or used_at is not None or dead_at is not None:\n        return None\n",
       "    if now >= expires_at or dead_at is not None:\n        return None\n")]),
    ("l2", "a delivered request releases its session again", "identity/store.py",
     [("    if now >= expires_at or dead_at is not None or delivered_at is not None:\n        return (\"not_found\",)\n",
       "    if now >= expires_at or dead_at is not None:\n        return (\"not_found\",)\n")]),
    ("l3", "an expired link (an expired invitation) is accepted", "identity/store.py",
     [("    if now >= expires_at or used_at is not None or dead_at is not None:\n        return None\n",
       "    if used_at is not None or dead_at is not None:\n        return None\n")]),
    ("l4", "a mailed invitation signs its confirmer in", "identity/store.py",
     [('        _activate(conn, account_id, now)\n        return {"outcome": "activated"}\n',
       '        _activate(conn, account_id, now)\n        s = create_session(conn, account_id, now)\n'
       '        return {"outcome": "signed_in", "credential": s.credential, "expires_at": s.expires_at}\n')]),
    ("l5", "confirming a login link signs the confirming browser in", "identity/store.py",
     [('        return {"outcome": "approved", "code": code, "requested_at": created_at}\n',
       '        s = create_session(conn, account_id, now)\n'
       '        return {"outcome": "signed_in", "credential": s.credential, "expires_at": s.expires_at}\n')]),
    ("k1", "a wrong code is accepted", "identity/store.py",
     [("    if not tokens.code_ok(code_key, request_id, code, code_hash):\n", "    if False:\n")]),
    ("k2", "the code attempt cap is not applied", "identity/store.py",
     [("(attempts, now if left == 0 else None, request_id))", "(attempts, None, request_id))")]),
    ("k3", "a code before the link is confirmed counts an attempt", "identity/store.py",
     [("    if approved_at is None:\n        return (\"not_approved\",)\n", "")]),
    ("k4", "a code is not bound to its request", "identity/tokens.py",
     [('b"code\\x00" + request_id.encode("utf-8") + b"\\x00" + typed', 'b"code\\x00" + typed')]),
    ("k5", "the code is compared as typed (case and spaces count)", "identity/tokens.py",
     [("    typed = code.strip().upper()\n", "    typed = code\n")]),
    ("k6", "a poll carries a session", "identity/service.py",
     [('        out = {"state": state}\n',
       '        out = {"state": state}\n        if state == "approved":\n'
       '            out["credential"] = "x"\n')]),
    ("b1", "the bootstrap is allowed with an account present", "identity/store.py",
     [("    if account_count(conn) > 0:\n", "    if False:\n")]),
    ("b2", "the bootstrap's check and insert are not one IMMEDIATE step (the race)", "identity/commands.py",
     [('    conn.execute("BEGIN IMMEDIATE")\n', '    conn.execute("BEGIN")\n')]),
    ("b3", "a printed link goes to a pipe", "cli.py",
     [("    if prints and not to_tty and not link_file:\n", "    if False:\n")]),
    # ---- identity: operator commands ----
    ("d1", "recover does not end the account's sessions", "identity/store.py",
     [("    ended = end_sessions_of(conn, acct.account_id, now)\n    expire_links_of(conn, acct.account_id, now)\n"
       "    conn.execute(\"UPDATE identity_accounts SET address",
       "    ended = 0\n    expire_links_of(conn, acct.account_id, now)\n"
       "    conn.execute(\"UPDATE identity_accounts SET address")]),
    ("d2", "the last active Instance Admin can be disabled", "identity/store.py",
     [("        if others == 0:\n", "        if False:\n")]),
    ("d3", "recover on an Instance Admin needs no --confirm", "identity/store.py",
     [("    if acct.instance_admin:\n        if confirm_address is None:", "    if False:\n        if confirm_address is None:")]),
    ("d4", "a local command writes no audit entry", "identity/store.py",
     [("    conn.execute(\"INSERT INTO identity_audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)\",\n"
       "                 (now, actor, action, target, detail))\n", "    pass\n")]),
    # ---- identity: no account oracle ----
    ("u1", "a mail is sent for an address with no account", "identity/store.py",
     [('    active = acct if acct is not None and acct.state == "active" else None\n',
       '    active = acct if acct is not None else None\n')]),
    ("u2", "an unknown address gets a different expiry", "identity/store.py",
     [("                                          LOGIN_LIFETIME_S, with_token=active is not None)",
       "                                          LOGIN_LIFETIME_S if active else LOGIN_LIFETIME_S - 1, with_token=active is not None)")]),
    ("u3", "an unknown well-formed request id reads expired at once", "identity/store.py",
     [('        return "expired"\n    return "pending"\n', '        return "expired"\n    return "expired"\n')]),
    ("u4", "a never-issued young request id's code is not found (an account oracle)", "identity/store.py",
     [('        return ("not_approved",) if _unknown_state(request_id, now) == "pending" else ("not_found",)\n',
       '        return ("not_found",)\n')]),
    # ---- identity: rate limits ----
    ("r1", "the login start limit is not applied", "identity/service.py",
     [("        refused = self.limited(self.start_limit, client)\n", "        refused = None\n")]),
    ("r2", "the poll limit per client address is not applied", "identity/service.py",
     [("        refused = (self.limited(self.poll_limit, client_key(body[\"client_address\"]))\n                   or ",
       "        refused = (None\n                   or ")]),
    ("r3", "the link confirmation limit is not applied", "identity/service.py",
     [("        refused = self.limited(self.approve_limit, client_key(body[\"client_address\"]))\n",
       "        refused = None\n")]),
    ("r4", "the per-account mail limit is not applied", "identity/service.py",
     [("        if self.mail_account_limit.hit(account.account_id) or ", "        if ")]),
    ("r5", "a limit never refuses", "identity/limits.py",
     [("            if entry[1] >= self.limit:\n", "            if False:\n")]),
    ("r6", "a full limit table evicts a live key (fails open)", "identity/limits.py",
     [("                if len(self._keys) >= self.max_keys:\n                    self.refused_full += 1\n",
       "                while len(self._keys) >= self.max_keys:\n                    self._keys.popitem(last=False)\n"
       "                if len(self._keys) >= self.max_keys:\n                    self.refused_full += 1\n")]),
    ("r7", "the per-request poll cap is not applied", "identity/service.py",
     [("                   or self.limited(self.poll_request_limit, request_id))", "                   or None)")]),
    ("r8", "an IPv6 client is counted per address, not per /64", "identity/limits.py",
     [("        return str(ipaddress.IPv6Network((a, 64), strict=False))", "        return str(a)")]),
    ("r9", "the per-client mail limit is not applied", "identity/service.py",
     [(" or self.mail_client_limit.hit(client):", ":")]),
    ("r10", "the instance-wide mail cap is not applied", "identity/store.py",
     [("    if row[1] >= limit:\n        return False\n", "")]),
    ("r11", "the code confirmation limit is not applied", "identity/service.py",
     [("        refused = self.limited(self.confirm_limit, client_key(body[\"client_address\"]))\n",
       "        refused = None\n")]),
    # ---- identity: stored secrets and secret files ----
    ("s1", "a session credential is stored in clear", "identity/store.py",
     [("(s.session_id, s.session_ref, account_id, tokens.digest(credential), now, s.expires_at,\n                  int(exchanged)))",
       "(s.session_id, s.session_ref, account_id, credential, now, s.expires_at,\n                  int(exchanged)))"),
      ('"WHERE s.credential_hash = ?", (tokens.digest(credential),))', '"WHERE s.credential_hash = ?", (credential,))')]),
    ("s2", "an approve token is stored in clear", "identity/store.py",
     [("(request_id, kind, account_id, tokens.digest(token) if token else None, now, expires))",
       "(request_id, kind, account_id, token, now, expires))"),
      ('"FROM identity_login_requests WHERE token_hash = ?", (tokens.digest(token),))',
       '"FROM identity_login_requests WHERE token_hash = ?", (token,))')]),
    ("s3", "a secret file readable by group or others is accepted", "config.py",
     [("        if st.st_mode & 0o077:\n", "        if st.st_mode & 0o022:\n")]),
    ("s4", "a secret file is stripped of all surrounding whitespace", "config.py",
     [('    if value.endswith(b"\\r\\n"):\n        value = value[:-2]\n    elif value.endswith(b"\\n"):\n        value = value[:-1]\n',
       "    value = value.strip()\n")]),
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
    # ---- devices: one assignee per device, five per account ----
    ("v1", "the one-assignee-per-device index is not unique", "devices/migrations.py",
     [("CREATE UNIQUE INDEX devices_assignments_one_per_device", "CREATE INDEX devices_assignments_one_per_device")]),
    ("v2", "the five-per-account slot index is not unique", "devices/migrations.py",
     [("CREATE UNIQUE INDEX devices_assignments_five_per_account", "CREATE INDEX devices_assignments_five_per_account")]),
    ("v3", "the slot may be NULL", "devices/migrations.py",
     [("    slot          INTEGER NOT NULL CHECK", "    slot          INTEGER CHECK")]),
    # ---- devices: the preconditions the database names ----
    ("v4", "an account with no role in the device's fleet can be assigned", "devices/migrations.py",
     [("    SELECT RAISE(ABORT, 'user_not_in_fleet')\n        WHERE NOT EXISTS",
       "    SELECT RAISE(ABORT, 'user_not_in_fleet')\n        WHERE 0 AND NOT EXISTS")]),
    ("v5", "a disabled account can be assigned", "devices/migrations.py",
     [("WHERE account_id = NEW.account_id AND state IN ('invited', 'active'));",
       "WHERE account_id = NEW.account_id AND state IN ('invited', 'active', 'disabled'));")]),
    ("v6", "a revoked device can be assigned", "devices/migrations.py",
     [("    SELECT RAISE(ABORT, 'device_revoked')\n        WHERE ",
       "    SELECT RAISE(ABORT, 'device_revoked')\n        WHERE 0 AND ")]),
    ("v7", "a device that is not a Companion can be assigned", "devices/migrations.py",
     [("    SELECT RAISE(ABORT, 'unsupported')\n        WHERE ", "    SELECT RAISE(ABORT, 'unsupported')\n        WHERE 0 AND ")]),
    ("v8", "a second live assignment is not named device_assigned", "devices/migrations.py",
     [("    SELECT RAISE(ABORT, 'device_assigned')\n        WHERE ",
       "    SELECT RAISE(ABORT, 'device_assigned')\n        WHERE 0 AND ")]),
    ("v9", "a sixth assignment is not named assignment_limit", "devices/migrations.py",
     [("        WHERE NEW.slot IS NULL\n           OR (SELECT count(*) FROM devices_assignments WHERE account_id = "
       "NEW.account_id AND ended_at IS NULL) >= 5;", "        WHERE 0;")]),
    ("v10", "an assignment can be inserted already ended", "devices/migrations.py",
     [("    SELECT RAISE(ABORT, 'assignment_history') WHERE NEW.ended_at IS NOT NULL OR NEW.ended_by IS NOT NULL\n"
       "        OR NEW.end_reason IS NOT NULL;", "    SELECT RAISE(ABORT, 'assignment_history') WHERE 0;")]),
    # ---- devices: an assignment is history ----
    ("v11", "an assignment can be deleted", "devices/migrations.py",
     [("BEFORE DELETE ON devices_assignments\nBEGIN\n    SELECT RAISE(ABORT, 'assignment_history');",
       "BEFORE DELETE ON devices_assignments\nBEGIN\n    SELECT RAISE(ABORT, 'assignment_history') WHERE 0;")]),
    ("v12", "an ended assignment can change", "devices/migrations.py",
     [("WHEN OLD.ended_at IS NOT NULL\nBEGIN", "WHEN 0\nBEGIN")]),
    ("v13", "a live assignment's fixed columns can change", "devices/migrations.py",
     [("WHEN NEW.assignment_id IS NOT OLD.assignment_id OR NEW.device_id IS NOT OLD.device_id\n"
       "  OR NEW.account_id IS NOT OLD.account_id OR NEW.slot IS NOT OLD.slot\n"
       "  OR NEW.started_at IS NOT OLD.started_at OR NEW.started_by IS NOT OLD.started_by\n", "WHEN 0\n")]),
    # ---- devices: audit, events, revision ----
    ("v14", "an assignment start writes no audit entry", "devices/migrations.py",
     [("    INSERT INTO devices_audit (at, actor, action, fleet_id, device_id, account_id, assignment_id)\n"
       "        VALUES (NEW.started_at, NEW.started_by, 'device_assigned',\n"
       "                (SELECT fleet_id FROM devices_devices WHERE device_id = NEW.device_id),\n"
       "                NEW.device_id, NEW.account_id, NEW.assignment_id);", "    SELECT 1;")]),
    ("v15", "an assignment end writes no audit entry", "devices/migrations.py",
     [("    INSERT INTO devices_audit (at, actor, action, fleet_id, device_id, account_id, assignment_id)\n"
       "        VALUES (NEW.ended_at, NEW.ended_by, 'device_unassigned',\n"
       "                (SELECT fleet_id FROM devices_devices WHERE device_id = NEW.device_id),\n"
       "                NEW.device_id, NEW.account_id, NEW.assignment_id);", "    SELECT 1;")]),
    ("v16", "an assignment start sends no authorization_changed", "devices/migrations.py",
     [("        VALUES ('authorization_changed', NULL, 'account', NEW.account_id, NEW.started_at);",
       "        SELECT 'authorization_changed', NULL, 'account', NEW.account_id, NEW.started_at WHERE 0;")]),
    ("v17", "an unassignment sends no authorization_changed", "devices/migrations.py",
     [("        VALUES ('authorization_changed', NULL, 'account', NEW.account_id, NEW.ended_at);",
       "        SELECT 'authorization_changed', NULL, 'account', NEW.account_id, NEW.ended_at WHERE 0;")]),
    ("v18", "an assignment does not raise the device's revision", "devices/migrations.py",
     [("    UPDATE devices_devices SET revision = revision + 1, updated_at = max(updated_at, NEW.started_at)",
       "    UPDATE devices_devices SET revision = revision, updated_at = max(updated_at, NEW.started_at)")]),
    ("v19", "a role removal sends no authorization_changed", "devices/migrations.py",
     [("        VALUES ('authorization_changed', NULL, 'account', OLD.account_id, CAST(strftime('%s', 'now') AS INTEGER));",
       "        SELECT 'authorization_changed', NULL, 'account', OLD.account_id, 0 WHERE 0;")]),
    ("v20", "a store-written audit entry (fleet, role, device) is not written", "devices/store.py",
     [('    cur = conn.execute("INSERT INTO devices_audit (at, actor, action, fleet_id, device_id, account_id, assignment_id, "\n'
       '                       "enrolment_id, job_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",\n'
       '                       (now, actor, action, fleet_id, device_id, account_id, assignment_id, enrolment_id, job_id))\n'
       '    return int(cur.lastrowid)\n',
       "    return 0\n")]),
    ("v21", "a command's change and its audit entry are not one transaction", "devices/commands.py",
     [("        with transaction(conn):\n            return fn(conn)\n", "        return fn(conn)\n")]),
    # ---- devices: disable unassigns, the last owner, members holding devices ----
    ("v22", "disabling an account ends none of its assignments", "devices/migrations.py",
     [("WHEN NEW.state = 'disabled' AND OLD.state IS NOT 'disabled'", "WHEN 0")]),
    ("v23", "the system unassignment is recorded as the operator's", "devices/migrations.py",
     [("ended_by = 'system', end_reason = 'account_disabled'",
       "ended_by = 'local operator', end_reason = 'account_disabled'")]),
    ("v24", "the last owner can be removed", "devices/migrations.py",
     [("WHEN OLD.role = 'owner' AND NOT EXISTS", "WHEN 0 AND OLD.role = 'owner' AND NOT EXISTS")]),
    ("v25", "the last owner can be demoted", "devices/migrations.py",
     [("WHEN OLD.role = 'owner' AND NEW.role IS NOT 'owner'", "WHEN 0 AND OLD.role = 'owner' AND NEW.role IS NOT 'owner'")]),
    ("v26", "a role row can move to another fleet or account", "devices/migrations.py",
     [("WHEN NEW.fleet_id IS NOT OLD.fleet_id OR NEW.account_id IS NOT OLD.account_id", "WHEN 0")]),
    ("v27", "a member who holds a device of the fleet can be removed", "devices/migrations.py",
     [("WHEN EXISTS (SELECT 1 FROM devices_assignments a JOIN",
       "WHEN 0 AND EXISTS (SELECT 1 FROM devices_assignments a JOIN")]),
    # ---- devices: the views ----
    ("v28", "the principals view counts an ended assignment", "devices/migrations.py",
     [("     WHERE a.ended_at IS NULL AND acc.state = 'active'\n", "     WHERE acc.state = 'active'\n")]),
    ("v29", "the principals view gives assigned_user to an account that is not active", "devices/migrations.py",
     [("     WHERE a.ended_at IS NULL AND acc.state = 'active'\n", "     WHERE a.ended_at IS NULL\n")]),
    ("v30", "the principals view gives assigned_user to the fleet's owners", "devices/migrations.py",
     [("    SELECT r.account_id, d.device_id, d.fleet_id, 'fleet_' || r.role\n",
       "    SELECT r.account_id, d.device_id, d.fleet_id, "
       "CASE r.role WHEN 'owner' THEN 'assigned_user' ELSE 'fleet_member' END\n")]),
    # ---- module dependencies and the check ----
    ("v31", "a module goes down under a module that depends on it", "service.py",
     [("            if above:\n", "            if False:\n")]),
    ("v32", "a module goes up before a module it depends on", "service.py",
     [("            if missing:\n", "            if False:\n")]),
    ("v33", "check does not report a fleet with no owner", "service.py",
     [("                        if spec.check is not None and M.current(conn, spec.name) > 0:\n",
       "                        if False:\n")]),
    # ---- the capability resolver (access.py) ----
    ("z1", "the route wrapper does not call the resolver", "access.py",
     [("            allowed = await identity.read(lambda c: authorize(c, ref, capability, resource_id, now=now))\n",
       "            allowed = Allowed(ref.user_id, False, capability, resource_id, frozenset({'assigned_user'}))\n")]),
    ("z2", "the route wrapper skips the service token", "access.py",
     [("        if not identity.service_token_ok(req.headers.get(\"authorization\")):\n",
       "        if False:\n")]),
    ("z3", "the resolver does not re-check the session (only the account)", "access.py",
     [("        if who is None:\n            raise Refused(\"session_ended\")\n",
       "        if who is None:\n            who = identity_api.active_account(conn, ref.user_id)\n"
       "        if who is None:\n            raise Refused(\"session_ended\")\n")]),
    ("z4", "an unknown capability is allowed", "access.py",
     [("        if row is None or not row.served:\n            raise Refused(\"unavailable\")\n",
       "        if row is None:\n            return Allowed(who.account_id, who.instance_admin, capability, resource_id, "
       "frozenset(PRINCIPALS))\n        if not row.served:\n            raise Refused(\"unavailable\")\n")]),
    ("z5", "a capability that is not served is allowed", "access.py",
     [("        if row is None or not row.served:\n", "        if row is None:\n")]),
    ("z6", "a row that allows no one is read as allowed", "access.py",
     [("    if not row.allow:\n        raise Refused(\"not_found\")\n", "")]),
    ("z7", "a relation without permission is allowed", "access.py",
     [("    if granted:\n", "    if granted or held:\n")]),
    ("z8", "forbidden is answered 403 on reader-core instead of the same 404", "access.py",
     [("    if r.reason == \"session_ended\":\n", "    if r.reason in (\"session_ended\", \"forbidden\"):\n")]),
    ("z9", "instance_admin is added to devices.list", "access.py",
     [('Capability("devices.list", "device", frozenset({"assigned_user"})',
       'Capability("devices.list", "device", frozenset({"assigned_user", "instance_admin"})')]),
    ("z10", "fleet_owner is added to devices.list", "access.py",
     [('Capability("devices.list", "device", frozenset({"assigned_user"})',
       'Capability("devices.list", "device", frozenset({"assigned_user", "fleet_owner"})')]),
    ("z11", "instance_admin is added to events.device_status", "access.py",
     [('Capability("events.device_status", "device", frozenset({"assigned_user"})',
       'Capability("events.device_status", "device", frozenset({"assigned_user", "instance_admin"})')]),
    ("z12", "fleet_owner is added to events.device_status", "access.py",
     [('Capability("events.device_status", "device", frozenset({"assigned_user"})',
       'Capability("events.device_status", "device", frozenset({"assigned_user", "fleet_owner"})')]),
    ("z13", "every caller holds instance_admin, whatever the account's flag", "access.py",
     [("    if who.instance_admin and (exists is None", "    if (exists is None")]),
    ("z14", "a read error is read as an allow", "access.py",
     [("        return dataclasses.replace(allowed, token=grant) if grant is not None else allowed\n    except sqlite3.Error as e:\n"
       "        raise CoreUnavailable(f\"the access tables cannot be read ({type(e).__name__})\") from None\n",
       "        return dataclasses.replace(allowed, token=grant) if grant is not None else allowed\n    except sqlite3.Error as e:\n"
       "        return Allowed(ref.user_id, False, capability, resource_id, frozenset())\n")]),
    ("z15", "the list scope does not bind the caller's account", "access.py",
     [("WHERE account_id = ? AND principal IN ({marks})", "WHERE ? IS NOT NULL AND principal IN ({marks})")]),
    ("z16", "areas reports a capability that is not served as available", "access.py",
     [("if who is not None and row is not None and row.served:", "if who is not None and row is not None:")]),
    ("z23", "fleet is available for every active account", "access.py",
     [('                ok = conn.execute("SELECT 1 FROM devices_v_fleet_principals WHERE account_id = ? AND "\n'
       '                                  "principal = \'fleet_owner\' LIMIT 1", (who.account_id,)).fetchone() is not None\n',
       '                ok = True\n')]),
    ("z24", "fleet is available for a member of a fleet, not only an owner", "access.py",
     [('"principal = \'fleet_owner\' LIMIT 1", (who.account_id,)).fetchone() is not None',
       '"principal IS NOT NULL LIMIT 1", (who.account_id,)).fetchone() is not None')]),
    ("z25", "admin is available for every active account", "access.py",
     [("                ok = who.instance_admin\n", "                ok = True\n")]),
    ("z26", "fleet ignores an empty fleet (it reads devices, not the fleet roles)", "access.py",
     [('conn.execute("SELECT 1 FROM devices_v_fleet_principals WHERE account_id = ? AND "\n'
       '                                  "principal = \'fleet_owner\' LIMIT 1"',
       'conn.execute("SELECT 1 FROM devices_v_principals WHERE account_id = ? AND "\n'
       '                                  "principal = \'fleet_owner\' LIMIT 1"')]),
    ("z27", "an agent token reports the role areas whether or not it holds the area", "access.py",
     [('(v if a in grant.areas else "forbidden")', '(v if (a in grant.areas or a in ROLE_AREAS) else "forbidden")')]),
    ("z17", "/lookup does not take its capabilities from the resolver", "identity/service.py",
     [("access.areas(c, v.account_id) if v is not None else None",
       "{a: 'available' for a in ('devices', 'messaging', 'send', 'events', 'observations')} if v else None")]),
    ("z18", "break_glass is true for an Instance Admin", "identity/service.py",
     [('            "break_glass": False,\n            "display_name": view.display_name,',
       '            "break_glass": view.instance_admin,\n            "display_name": view.display_name,')]),
    ("z19", "the caller check accepts an ended session", "identity/store.py",
     [("AND s.account_id = ? AND s.ended_at IS NULL AND s.expires_at > ? ",
       "AND s.account_id = ? AND s.expires_at > ? ")]),
    ("z20", "the caller check accepts an expired session", "identity/store.py",
     [("AND s.ended_at IS NULL AND s.expires_at > ? ", "AND s.ended_at IS NULL AND ? > 0 ")]),
    ("z21", "the caller check does not bind the session to user_id", "identity/store.py",
     [("\"WHERE s.session_ref = ? AND s.account_id = ? AND s.ended_at IS NULL",
       "\"WHERE s.session_ref = ? AND ? IS NOT NULL AND s.ended_at IS NULL")]),
    ("z22", "the caller check accepts a disabled account", "identity/store.py",
     [("        \"AND a.state = 'active'\", (session_ref, user_id, now)", "        \"AND 1\", (session_ref, user_id, now)")]),
    # ---- the cursor codec ----
    ("w1", "a cursor's MAC is not checked", "access.py",
     [("        if not hmac.compare_digest(self._mac(list_name, allowed.account_id, payload), presented):\n",
       "        if False:\n")]),
    ("w2", "a cursor is not bound to the account", "access.py",
     [('list_name.encode("utf-8"), account_id.encode("utf-8"), payload', 'list_name.encode("utf-8"), payload')]),
    ("w3", "a cursor is not bound to the list", "access.py",
     [('(b"cursor", list_name.encode("utf-8"), account_id', '(b"cursor", account_id')]),
    ("w4", "the cursor key is the identity key itself, not derived", "access.py",
     [('    return hmac.new(master, b"mecon-core access cursor", hashlib.sha256).digest()\n', "    return master\n")]),
    ("w5", "an over-long cursor is accepted", "access.py",
     [("len(cursor) > CURSOR_MAX or ", "")]),
    # ---- listDevices (devices/http.py, devices/store.py) ----
    ("g1", "the list scope moved from SQL to a Python filter after the page is read", "devices/store.py",
     [('    return conn.execute(\n'
       '        "SELECT d.device_id, d.role, d.label, d.updated_at FROM devices_devices d "\n'
       '        f"WHERE d.device_id IN ({scope_sql}) AND d.device_id > ? ORDER BY d.device_id LIMIT ?",\n'
       '        (*scope_params, after, n)).fetchall()\n',
       '    keep = {r[0] for r in conn.execute(scope_sql, scope_params)}\n'
       '    return [r for r in conn.execute(\n'
       '        "SELECT d.device_id, d.role, d.label, d.updated_at FROM devices_devices d "\n'
       '        "WHERE d.device_id > ? ORDER BY d.device_id LIMIT ?", (after, n)) if r[0] in keep]\n')]),
    ("g2", "the list ignores its scope", "devices/store.py",
     [('f"WHERE d.device_id IN ({scope_sql}) AND d.device_id > ?', 'f"WHERE (1 OR d.device_id IN ({scope_sql})) AND d.device_id > ?')]),
    ("g3", "listDevices does not go through the resolver (a plain route)", "devices/http.py",
     [('    return [access.core_operation(identity, PATH, LIST, capability="devices.list", request=page_request,\n'
       '                                  answer=answer)]\n',
       '    async def plain(req):\n'
       '        body = page_request(__import__("json").loads(await req.body()))\n'
       '        a = access.Allowed(body["caller"]["user_id"], False, "devices.list", None, frozenset({"assigned_user"}))\n'
       '        status, out = await answer(a, body)\n'
       '        return access._json(status, out)\n'
       '    return [Route(PATH, plain, methods=["POST"])]\n')]),
    ("g4", "a cursor is accepted across lists: listDevices signs its cursors under a shared list name", "devices/http.py",
     [('LIST = "listDevices"\n', 'LIST = "list"\n')]),
    ("g5", "a full last page carries a next_cursor", "devices/http.py",
     [("if len(rows) > limit else None", "if len(shown) == limit else None")]),
    ("g6", "a cursor that does not decode reads the first page", "devices/http.py",
     [("        except access.InvalidCursor:\n            return 422, access.INVALID_CURSOR\n",
       "        except access.InvalidCursor:\n            after = \"\"\n")]),
    ("g7", "an Instance Admin's flag alone widens a list scope to every device", "access.py",
     [('    if "instance_admin" in allowed.principals and allowed.instance_admin:\n',
       '    if allowed.instance_admin:\n')]),
    ("g8", "the caller's standing (the admin flag included) is cached across calls, not read from the tables",
     "access.py",
     [("        who = identity_api.live_caller(conn, ref.user_id, ref.session_ref, now)\n",
       "        who = authorize.__dict__.setdefault('cache', {}).get(ref) or authorize.__dict__['cache'].setdefault(\n"
       "            ref, identity_api.live_caller(conn, ref.user_id, ref.session_ref, now))\n")]),
    # ---- readEvents (messaging/http.py, messaging/store.py) and the device_status producer ----
    ("e1", "events filtered only when written: device_status addressed to the account that held the device then",
     "devices/api.py",
     [('    return messaging.append(conn, "device_status", device_id, "device", device_id, now, holder_id=held)\n',
       '    return messaging.append(conn, "device_status", device_id, "account", held or "", now)\n')]),
    ("e12", "events filtered only when read: a device_status reaches whoever holds the device at the read, even one "
            "who did not hold it when it was recorded", "messaging/store.py",
     [('"AND holder_id = ?)) "', '"AND (holder_id = ? OR 1))) "')]),
    ("e13", "a device_status is recorded with no holder, so its assignee never gets it", "devices/api.py",
     [("    held = live_holder(conn, device_id)\n", "    held = None\n")]),
    ("e2", "the feed is not filtered by the caller's devices", "messaging/store.py",
     [("AND audience_id IN ({device_scope_sql})", "AND (1 OR audience_id IN ({device_scope_sql}))")]),
    ("e3", "readEvents does not go through the resolver (a plain route)", "messaging/http.py",
     [('    return [access.core_operation(identity, PATH, "readEvents", capability="events.read", request=events_request,\n'
       '                                  answer=answer)]\n',
       '    async def plain(req):\n'
       '        body = events_request(__import__("json").loads(await req.body()))\n'
       '        a = access.Allowed(body["caller"]["user_id"], False, "events.read", None, frozenset({"self"}))\n'
       '        status, out = await answer(a, body)\n'
       '        return access._json(status, out)\n'
       '    return [Route(PATH, plain, methods=["POST"])]\n')]),
    ("e4", "the session and the device scope are read once per long poll, not on each round", "messaging/http.py",
     [("        loop = asyncio.get_running_loop()\n",
       "        once = await identity.read(lambda c: access.authorize(c, ref, \"events.device_status\", now=identity.now()))\n"
       "        loop = asyncio.get_running_loop()\n"),
      ('                mine = access.authorize(c, ref, "events.read", now=now)\n'
       '                devices = access.scope(c, access.authorize(c, ref, "events.device_status", now=now))\n',
       '                mine = allowed\n'
       '                devices = access.scope(c, once)\n')]),
    ("e5", "a cursor the core never issued is read from now", "messaging/http.py",
     [("        if after is None:\n            return 410, CURSOR_EXPIRED\n",
       "        if after is None:\n            after = await identity.read(store.newest)\n")]),
    ("e6", "a cursor above the newest position is accepted", "messaging/store.py",
     [("    if seq > hi or seq < lo - 1:\n", "    if seq < lo - 1:\n")]),
    ("e7", "a cursor whose rows were pruned is accepted", "messaging/store.py",
     [("    if seq > hi or seq < lo - 1:\n", "    if seq > hi:\n")]),
    ("e8", "pruning deletes the newest row, so positions can restart", "messaging/store.py",
     [('"AND seq < (SELECT max(seq) FROM messaging_events)", (now - retention_s,)', '"AND 1", (now - retention_s,)')]),
    ("e9", "a batch is not coalesced", "messaging/http.py",
     [('[envelope(e) for e in store.coalesce(rows)]', '[envelope(e) for e in rows]')]),
    ("e10", "coalescing keeps the oldest change, not the newest", "messaging/store.py",
     [("        last[(e.kind, e.resource_id)] = e.seq\n", "        last.setdefault((e.kind, e.resource_id), e.seq)\n")]),
    ("e11", "an event cursor that is not canonical is accepted", "messaging/store.py",
     [('_CURSOR = re.compile(r"evc_(0|[1-9][0-9]{0,18})")', '_CURSOR = re.compile(r"\\s*evc_([0-9]{1,19})\\s*")')]),
    # ---- isolation (test_isolation.py) and the route walker (walker.py, test_walker.py) ----
    ("y1", "the list scope also reaches the devices of the caller's fleets, so an owner or a member lists them",
     "access.py",
     [('WHERE account_id = ? AND principal IN ({marks}){within}"', 'WHERE account_id = ? AND (principal IN ({marks}) '
       'OR principal LIKE \'fleet_%\'){within}"')]),
    ("y2", "an admin route leaks a label: a device list for an Instance Admin, declared as listDevices, answers every "
           "device's label", "app.py",
     [("        routes += messaging_api.routes(identity)\n",
       "        routes += messaging_api.routes(identity)\n\n"
       "        async def admin_devices(allowed, body):\n"
       "            if not allowed.instance_admin:\n"
       "                return 200, {'items': [], 'next_cursor': None, 'as_of': 'x'}\n"
       "            rows = await identity.read(lambda c: c.execute('SELECT device_id, label FROM ' + 'devices_' + "
       "'devices').fetchall())\n"
       "            return 200, {'items': [{'id': d, 'label': lab} for d, lab in rows], 'next_cursor': None, "
       "'as_of': 'x'}\n"
       "        routes.append(access.core_operation(identity, '/admin/devices', 'listDevices', "
       "capability='devices.list', request=dict, answer=admin_devices))\n")]),
    ("y3", "a new route the walker cannot classify: an admin device list under its own operation name", "app.py",
     [("        routes += messaging_api.routes(identity)\n",
       "        routes += messaging_api.routes(identity)\n\n"
       "        async def admin_devices(allowed, body):\n"
       "            return 200, {'items': [], 'next_cursor': None, 'as_of': 'x'}\n"
       "        routes.append(access.core_operation(identity, '/admin/devices', 'adminListDevices', "
       "capability='devices.list', request=dict, answer=admin_devices))\n")]),
    ("y4", "the event feed's device rows reach every device the caller has a relation to (the SSE filter loosened to "
           "owners and members)", "messaging/http.py",
     [('                devices = access.scope(c, access.authorize(c, ref, "events.device_status", now=now))\n',
       '                devices = access.Scope("SELECT device_id FROM devices_v_principals WHERE account_id = ?", '
       '(mine.account_id,))\n')]),
    ("y5", "authorization_changed reaches every account (the feed's account audience not filtered)",
     "messaging/store.py",
     [("AND ((audience_kind = 'account' AND audience_id = ?) ", "AND ((audience_kind = 'account' AND (audience_id = ? "
       "OR 1)) ")]),
    ("y6", "a reassignment does not end the old holder's events: the feed's device rows count ended assignments",
     "messaging/http.py",
     [('                devices = access.scope(c, access.authorize(c, ref, "events.device_status", now=now))\n',
       '                devices = access.Scope("SELECT device_id FROM devices" + "_assignments WHERE account_id = ?", '
       '(mine.account_id,))\n')]),
    ("y7", "a reassignment does not end the old holder's list: the list scope counts ended assignments",
     "devices/http.py",
     [("            s = access.scope(c, allowed)\n",
       '            s = access.Scope("SELECT device_id FROM devices_assignments WHERE account_id = ?", '
       '(allowed.account_id,))\n')]),
    ("y8", "forbidden is a 404 with a different body from not_found (an existence oracle)", "access.py",
     [("    return _json(404, NOT_FOUND)\n",
       '    return _json(404, NOT_FOUND if r.reason != "forbidden" else {**NOT_FOUND, "retryable": True})\n')]),
    ("y9", "an Instance Admin's relation to a device is a permission (an admin bypass on a device route)", "access.py",
     [("    granted = held & row.allow\n", '    granted = held & (row.allow | {"instance_admin"})\n')]),
    ("y10", "the unassignment's authorization_changed names the device, so the former holder learns what moved where",
     "devices/migrations.py",
     [("        VALUES ('authorization_changed', NULL, 'account', NEW.account_id, NEW.ended_at);",
       "        VALUES ('authorization_changed', NEW.device_id, 'account', NEW.account_id, NEW.ended_at);")]),
    # The walker's own rules (tests/walker.py, tests/isolation_world.py), killed by its self-tests.
    ("y11", "the walker's classification widened: a route it does not know is walked as health",
     "../../tests/walker.py",
     [("            cls = UNSCOPED.get(path)\n", '            cls = UNSCOPED.get(path, "health")\n')]),
    ("y12", "the walker's classification widened: an operation it does not know is walked as a list",
     "../../tests/walker.py",
     [("            cls = OPERATIONS.get(op[0])\n", '            cls = OPERATIONS.get(op[0], "list")\n')]),
    ("y13", "the walker skips the Instance Admin", "../../tests/walker.py",
     [("        for who in CALLERS:\n            for route in rep.routes:\n",
       "        for who in CALLERS[1:]:\n            for route in rep.routes:\n")]),
    ("y14", "the walker follows no list cursor (first pages only)", "../../tests/walker.py",
     [('            if route.cls == "list" and answer.get("next_cursor"):\n',
       '            if False and answer.get("next_cursor"):\n')]),
    ("y15", "the walker reads events from now only, never from the start of the log", "../../tests/walker.py",
     [('            return [{"caller": ref, "cursor": None, "wait_s": 0},\n'
       '                    {"caller": ref, "cursor": mstore.cursor_of(oldest - 1), "wait_s": 0}]\n',
       '            return [{"caller": ref, "cursor": None, "wait_s": 0}]\n')]),
    ("y16", "a scoped route that answers no caller 200 passes the walk (a walk of refusals)", "../../tests/walker.py",
     [("                    if not any(c.who == who and c.status == 200 for c in mine):\n",
       "                    if False:\n")]),
    ("y17", "the canary check does not decode base64url values, so a cursor can carry another's device",
     "../../tests/isolation_world.py",
     [('                out.append(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)).decode("utf-8", "replace"))\n',
       "                pass\n")]),
    ("y18", "the canary check allows every canary that belongs to someone (only spare devices are forbidden)",
     "../../tests/isolation_world.py",
     [("if owner is None or owner != who}", "if owner is None}")]),
    # ---- the tokens module (contracts/access-tokens/v1): defaults and caps, refused never clamped ----
    ("at1", "an agent token's default lifetime is not 30 days", "tokens/store.py",
     [('"agent": (30 * DAY_S, 365 * DAY_S)', '"agent": (31 * DAY_S, 365 * DAY_S)')]),
    ("at2", "an agent token's cap is above 365 days", "tokens/store.py",
     [('"agent": (30 * DAY_S, 365 * DAY_S)', '"agent": (30 * DAY_S, 366 * DAY_S)')]),
    ("at3", "a bridge token's default lifetime is not 24 hours", "tokens/store.py",
     [('"bridge": (DAY_S, 7 * DAY_S)', '"bridge": (2 * DAY_S, 7 * DAY_S)')]),
    ("at4", "a bridge token's cap is above 7 days", "tokens/store.py",
     [('"bridge": (DAY_S, 7 * DAY_S)', '"bridge": (DAY_S, 8 * DAY_S)')]),
    ("at5", "a connector token's default lifetime is not 90 days", "tokens/store.py",
     [('"connector": (90 * DAY_S, 365 * DAY_S)', '"connector": (91 * DAY_S, 365 * DAY_S)')]),
    ("at6", "a connector token's cap is above 365 days", "tokens/store.py",
     [('"connector": (90 * DAY_S, 365 * DAY_S)', '"connector": (90 * DAY_S, 366 * DAY_S)')]),
    ("at7", "a lifetime outside the bounds is clamped, not refused", "tokens/store.py",
     [('            raise Refusal("invalid_expiry")\n',
       '            life = min(max(life, EXPIRY_FLOOR_S), cap_s) if _integer(life) else default_s\n')]),
    ("at8", "the lifetime floor is not 60 seconds", "tokens/store.py",
     [("EXPIRY_FLOOR_S = 60\n", "EXPIRY_FLOOR_S = 61\n")]),
    ("at9", "an agent token's rate limit defaults to something other than 120 a minute", "tokens/store.py",
     [("RATE_DEFAULT_PER_MIN = 120\n", "RATE_DEFAULT_PER_MIN = 121\n")]),
    ("at10", "an agent token's rate limit is capped above 600 a minute", "tokens/store.py",
     [("RATE_CAP_PER_MIN = 600\n", "RATE_CAP_PER_MIN = 601\n")]),
    ("at11", "a device token accepts a rate limit", "tokens/store.py",
     [('    elif "rate_limit_per_min" in body:\n        raise', '    elif False:\n        raise')]),
    ("at12", "the database accepts an agent token's rate limit above 600", "tokens/migrations.py",
     [("AND rate_limit_per_min BETWEEN 1 AND 600", "AND rate_limit_per_min BETWEEN 1 AND 100000")]),
    ("at13", "the database accepts any lifetime", "tokens/migrations.py",
     [("CHECK (expires_at - created_at BETWEEN 60 AND CASE class WHEN 'bridge' THEN 604800 ELSE 31536000 END)",
       "CHECK (1)")]),
    # ---- who mints, and the order of checks ----
    ("at14", "a presented bearer is not refused", "tokens/http.py",
     [('    if body.get("bearer_presented") is True or store.is_token_ref(ref.session_ref):\n',
       '    if store.is_token_ref(ref.session_ref):\n')]),
    ("at15", "a caller that is an agent token may mint, list and revoke", "tokens/http.py",
     [('    if body.get("bearer_presented") is True or store.is_token_ref(ref.session_ref):\n',
       '    if body.get("bearer_presented") is True:\n')]),
    ("at16", "the bearer refusal comes after the session check, not first", "access.py",
     [("        if before is not None:\n            early = before(body, ref)\n            if early is not None:\n"
       "                return _json(*early)\n", ""),
      ("            grant = allowed.token\n",
       "            if before is not None and before(body, ref) is not None:\n"
       "                return _json(*before(body, ref))\n            grant = allowed.token\n")]),
    ("at17", "an account that is not an Instance Admin mints an agent token", "tokens/store.py",
     [('        if not admin:\n            raise Refusal("forbidden")\n', '        if False:\n            raise Refusal("forbidden")\n')]),
    ("at18", "a device token names a fleet its device is not in", "tokens/store.py",
     [("        if device is not None and device[0] != fleet_id:\n", "        if False:\n")]),
    ("at19", "an Instance Admin lists every token", "tokens/store.py",
     [('WHERE {_VISIBLE} ORDER BY seq", (actor,))]', 'WHERE ({_VISIBLE} OR ?) ORDER BY seq", (actor, int(admin)))]')]),
    ("at62", "a fleet owner lists the device tokens of its fleet's devices", "tokens/store.py",
     [('WHERE {_VISIBLE} ORDER BY seq", (actor,))]',
       'WHERE ({_VISIBLE} OR device_id IN (SELECT device_id FROM devices_v_principals WHERE account_id = ? AND principal = \'fleet_owner\')) ORDER BY seq", (actor, actor))]')]),
    ("at63", "an Instance Admin revokes anyone's token by id", "tokens/store.py",
     [('WHERE seq = ? AND ({_VISIBLE})",\n                       (seq, actor)).fetchone()',
       'WHERE seq = ? AND ({_VISIBLE} OR ?)",\n                       (seq, actor, int(admin))).fetchone()')]),
    ("at64", "a fleet owner revokes a device token of its fleet by id", "tokens/store.py",
     [('WHERE seq = ? AND ({_VISIBLE})",\n                       (seq, actor)).fetchone()',
       'WHERE seq = ? AND ({_VISIBLE} OR device_id IN (SELECT device_id FROM devices_v_principals WHERE account_id = ? AND principal = \'fleet_owner\'))",\n                       (seq, actor, actor)).fetchone()')]),
    # ---- hash-only storage ----
    ("at20", "the secret is stored, not its hash", "tokens/store.py",
     [("(cls, label, digest(secret), json.dumps", "(cls, label, secret[4:], json.dumps")]),
    ("at21", "the database accepts a stored value that is not a sha256", "tokens/migrations.py",
     [("CHECK (length(secret_hash) = 64 AND secret_hash NOT GLOB '*[^0-9a-f]*')", "CHECK (1)")]),
    # ---- the live checks ----
    ("at22", "an agent token outlives its minter's Instance Admin flag", "tokens/store.py",
     [("        return _admin(conn, row.minted_by) is True\n", "        return _admin(conn, row.minted_by) is not None\n")]),
    ("at23", "a bridge token outlives its minter's hold of the device", "tokens/store.py",
     [('        return admin or bool(held & {"assigned_user", "fleet_owner"})\n', "        return True\n")]),
    ("at24", "a connector token outlives its minter's owner role", "tokens/store.py",
     [('        return admin or "fleet_owner" in held\n', "        return True\n")]),
    ("at25", "a device token's use does not re-check its minter", "tokens/store.py",
     [("    return holds_device(conn, row.minted_by, row.cls, row.device_id)  # type: ignore[arg-type]\n",
       "    return True\n")]),
    ("at26", "a token is still good at its expires_at", "tokens/store.py",
     [("    if now >= row.expires_at:\n", "    if now > row.expires_at:\n")]),
    ("at27", "a revoked token is still good", "tokens/store.py",
     [("    if row is None or row.revoked_at is not None:\n        return False\n",
       "    if row is None:\n        return False\n")]),
    ("at28", "a device that is not active keeps its tokens", "tokens/store.py",
     [('rec if rec is not None and rec[1] == "active" else None', 'rec if rec is not None else None')]),
    ("at29", "a device token keeps working after its device leaves the token's fleet", "tokens/store.py",
     [("    if row.fleet_id is not None and rec[0] != row.fleet_id:\n", "    if False:\n")]),
    ("at30", "an agent token is not re-checked on a later core operation", "tokens/api.py",
     [('    if row is None or row.cls != "agent" or not store.alive(conn, row, now):\n',
       '    if row is None or row.cls != "agent":\n')]),
    ("at31", "a bridge or connector secret is accepted as an agent token", "tokens/api.py",
     [('    if row is None or row.cls != "agent" or not store.alive(conn, row, now):\n',
       '    if row is None or not store.alive(conn, row, now):\n')]),
    ("at32", "a token id is accepted with another account as its caller", "tokens/api.py",
     [("    if row is None or row.minted_by != user_id:\n", "    if row is None:\n")]),
    ("at33", "a bridge token opens the DFU package fetch", "tokens/api.py",
     [('(purpose == "dfu" and row.cls != "connector")', '(False)')]),
    ("at34", "a device token opens another device's socket", "tokens/api.py",
     [("    if row.device_id != device_id or not store.alive(conn, row, now):\n",
       "    if not store.alive(conn, row, now):\n")]),
    # ---- session lookup draft 9 and the narrowing of a token caller ----
    ("at35", "an agent token is looked up as a cookie", "identity/service.py",
     [('        if body.get("credential_kind") == "agent_token":\n', '        if False:\n')]),
    ("at36", "a write lookup with a read token is allowed", "identity/service.py",
     [('        if body["purpose"] == "write" and grant.access != "write":\n', '        if False:\n')]),
    ("at37", "the lookup answers the account's areas outside the token", "access.py",
     [('{a: (v if a in grant.areas else "forbidden") for a, v in caps.items()}', '{a: v for a, v in caps.items()}')]),
    ("at38", "a token caller reaches a capability outside its areas", "access.py",
     [("    if row.area is None or row.area not in grant.areas:\n", "    if row.area is None:\n")]),
    ("at39", "a read token reaches a write capability", "access.py",
     [('    if row.write and grant.access != "write":\n', "    if False:\n")]),
    ("at40", "a fleet-bound token reaches a device of another fleet", "access.py",
     [('    if row.resource == "device" and not tokens_api.device_in_fleet(',
       '    if False and not tokens_api.device_in_fleet(')]),
    ("at41", "a fleet-bound token lists every fleet's devices", "access.py",
     [('(" AND fleet_id = ?", (fleet,)) if fleet is not None else ("", ())', '("", ())')]),
    # ---- the rate limit, last_used_at, the write audit ----
    ("at42", "an agent token's rate limit is not enforced", "access.py",
     [("                if wait:\n", "                if False:\n")]),
    ("at43", "the limit lets one more use through each minute", "identity/limits.py",
     [("            if entry[1] >= limit:\n", "            if entry[1] > limit:\n")]),
    ("at44", "last_used_at moves on every use", "tokens/store.py",
     [("LAST_USED_GRANULARITY_S = 60\n", "LAST_USED_GRANULARITY_S = 1\n")]),
    ("at45", "a use never moves last_used_at", "access.py",
     [("    if grant.stale:\n        tokens_api.touch(", "    if False:\n        tokens_api.touch(")]),
    ("at46", "a write with an agent token is not audited", "access.py",
     [("    if write_area is not None:\n        tokens_api.audit_write(", "    if False:\n        tokens_api.audit_write(")]),
    # ---- revocations: the feed, finality, the cascades ----
    ("at47", "a revoked agent token is not put on the revocation feed", "tokens/store.py",
     [('    if row.cls == "agent":\n        identity_api.announce_revocation(conn, row.id, "revoked", now)\n',
       '    if False:\n        identity_api.announce_revocation(conn, row.id, "revoked", now)\n')]),
    ("at48", "an expired agent token is not put on the revocation feed", "tokens/store.py",
     [('        identity_api.announce_revocation(conn, token_id(seq), "expired", now)\n', "        pass\n")]),
    ("at49", "a revocation can be changed afterwards", "tokens/migrations.py",
     [("WHEN OLD.revoked_at IS NOT NULL\n", "WHEN 0\n")]),
    ("at50", "disabling an account leaves its tokens", "tokens/migrations.py",
     [("WHEN NEW.action = 'disable'\n", "WHEN NEW.action = 'never'\n")]),
    ("at51", "the disable cascade is not audited as the disabler", "tokens/migrations.py",
     [('BEGIN{_revoke(_DISABLED, "account_disabled", "NEW.actor", "NEW.at")}',
       'BEGIN{_revoke(_DISABLED, "account_disabled", "\'system\'", "NEW.at")}')]),
    ("at52", "the disable's audit entry does not name its actor", "identity/store.py",
     [('f"{mask(acct.address)}, {ended} session(s) ended", actor)', 'f"{mask(acct.address)}, {ended} session(s) ended")')]),
    ("at53", "an owner removed keeps the device tokens it minted", "tokens/migrations.py",
     [("WHEN NEW.action IN ('fleet_role_removed', 'fleet_role_changed')", "WHEN NEW.action IN ('fleet_role_changed')")]),
    ("at54", "an owner demoted to member keeps the device tokens it minted", "tokens/migrations.py",
     [("WHEN NEW.action IN ('fleet_role_removed', 'fleet_role_changed')", "WHEN NEW.action IN ('fleet_role_removed')")]),
    ("at55", "a minter losing one fleet's owner role loses its tokens of every fleet", "tokens/migrations.py",
     [('"AND device_id IN (SELECT device_id FROM devices_devices WHERE fleet_id = NEW.fleet_id)"', '"AND 1"')]),
    ("at56", "a cascade writes no audit entry", "tokens/migrations.py",
     [("          FROM tokens_tokens WHERE {where} ORDER BY seq;\n", "          FROM tokens_tokens WHERE 0;\n")]),
    ("at57", "a cascade puts no agent token on the revocation feed", "tokens/migrations.py",
     [("WHERE {where} AND class = 'agent' ORDER BY seq;", "WHERE 0;")]),
    ("at58", "an enrolment revoked or a device retired leaves the device's tokens", "tokens/store.py",
     [('    return _end_all(conn, rows, reason, actor, now)  # type: ignore[arg-type]\n', "    return []\n")]),
    ("at59", "a device's revocation takes any reason", "tokens/store.py",
     [('    if reason not in ("enrolment_revoked", "device_retired"):\n', "    if False:\n")]),
    ("at60", "a fleet transfer leaves the fleet's device tokens", "tokens/store.py",
     [('    return _end_all(conn, rows, "fleet_transferred", actor, now)  # type: ignore[arg-type]\n',
       "    return []\n")]),
    ("at61", "a fleet transfer leaves the bridge tokens of its devices", "tokens/store.py",
     [("FROM tokens_tokens WHERE class != 'agent' \"", "FROM tokens_tokens WHERE class = 'connector' \"")]),
    # ---- the assignment cascade: an assignment's end revokes its former assignee's device tokens for the device ----
    ("at65", "an assignment's end revokes nothing", "tokens/migrations.py",
     [("WHEN NEW.action = 'device_unassigned'\n", "WHEN NEW.action = 'never'\n")]),
    ("at66", "an assignment's end revokes the former assignee's tokens of every device", "tokens/migrations.py",
     [('"AND device_id = NEW.device_id")', '"AND 1")')]),
    ("at67", "an assignment's end revokes every minter's tokens of the device", "tokens/migrations.py",
     [("_UNASSIGNED = (\"class != 'agent' AND minted_by = NEW.account_id AND", "_UNASSIGNED = (\"class != 'agent' AND 1 AND")]),
    ("at68", "a disable's own unassignments revoke the tokens as minter_lost_role, not account_disabled",
     "tokens/migrations.py",
     [("WHERE assignment_id = NEW.assignment_id AND end_reason = 'account_disabled')",
       "WHERE assignment_id = NEW.assignment_id AND 0)")]),
    # ---- a device token whose minter lost access lists with no device id; the row and the audit keep it ----
    ("at69", "a device token revoked as minter_lost_role still shows its device id", "tokens/store.py",
     [('REDACTED_REASONS = frozenset({"minter_lost_role", "fleet_transferred"})', 'REDACTED_REASONS = frozenset({"fleet_transferred"})')]),
    ("at70", "a device token revoked as fleet_transferred still shows its device id", "tokens/store.py",
     [('REDACTED_REASONS = frozenset({"minter_lost_role", "fleet_transferred"})', 'REDACTED_REASONS = frozenset({"minter_lost_role"})')]),
    ("at71", "a device token revoked by a plain revoke shows no device id", "tokens/store.py",
     [('REDACTED_REASONS = frozenset({"minter_lost_role", "fleet_transferred"})', 'REDACTED_REASONS = frozenset({"minter_lost_role", "fleet_transferred", "revoked"})')]),
    ("at72", "the redaction is written to the stored row by a cascade", "tokens/migrations.py",
     [("    UPDATE tokens_tokens SET revoked_at = {at}, revoked_reason = '{reason}' WHERE {where};",
       "    UPDATE tokens_tokens SET revoked_at = {at}, revoked_reason = '{reason}', "
       "binding = '{{\"device_id\":null}}' WHERE {where};")]),
    # ---- coverage sources (Reader API draft 22, native coverage credentials): its own tests only ----
    *[(mid, desc, f, edits, COVERAGE_TESTS) for mid, desc, f, edits in [
        ("cs1", "an Idempotency-Key is not remembered, so a replay issues a second credential and shows its value again",
         "coverage_sources/store.py",
         [("    if held is None:\n        return None\n    if held[0] != fp:", "    if True:\n        return None\n    if held[0] != fp:")]),
        ("cs2", "the same key with another request is replayed, not 409 conflict", "coverage_sources/store.py",
         [('    if held[0] != fp:\n        raise Refusal("conflict")', '    if False:\n        raise Refusal("conflict")')]),
        ("cs3", "another account's source is found, not not_found", "coverage_sources/store.py",
         [('"WHERE source_id = ? AND owner_id = ?", (source_id, account_id)).fetchone()',
           '"WHERE source_id = ? AND ? IS NOT NULL", (source_id, account_id)).fetchone()')]),
        ("cs4", "a revoke does not take effect (the credential stays active) and is answered 200", "coverage_sources/store.py",
         [("    if row[4] is None:\n        conn.execute(\"UPDATE coverage_sources_credentials SET revoked_at = ?, revoked_reason = 'revoked' \"",
           "    if False:\n        conn.execute(\"UPDATE coverage_sources_credentials SET revoked_at = ?, revoked_reason = 'revoked' \"")]),
        ("cs5", "a rotation does not revoke the previous credential", "coverage_sources/store.py",
         [("    conn.execute(\"UPDATE coverage_sources_credentials SET revoked_at = ?, revoked_reason = 'rotated' \"\n"
           "                 \"WHERE source_id = ? AND revoked_at IS NULL\", (now, src[1]))\n", "")]),
        ("cs6", "the unique live credential per source is not enforced by the schema, so a rotation that keeps the old one is silent",
         "coverage_sources/migrations.py",
         [("CREATE UNIQUE INDEX coverage_sources_one_live_credential ON coverage_sources_credentials (source_id)\n    WHERE revoked_at IS NULL;",
           "CREATE INDEX coverage_sources_one_live_credential ON coverage_sources_credentials (source_id)\n    WHERE revoked_at IS NULL;")]),
        ("cs7", "the credential's value is stored, encoded, instead of its sha256", "coverage_sources/store.py",
         [("(cred_id, source_id, digest(value), now))", "(cred_id, source_id, value.encode().hex().ljust(64, '0')[:64], now))")]),
        ("cs8", "a disable revokes no credential", "coverage_sources/migrations.py",
         [(" AND source_id IN ({mine});\n\"\"\")[0]", " AND source_id IN ({mine}) AND 0;\n\"\"\")[0]")]),
        ("cs9", "the disable trigger does not fire", "coverage_sources/migrations.py",
         [("WHEN NEW.action = 'disable'", "WHEN NEW.action = 'disable-never'")]),
        ("cs17", "a disable retires the account's sources and deletes (the deletion's statements run in the trigger)",
         "coverage_sources/migrations.py",
         [('_TRIGGER_BODY = revoke_credentials_statement("NEW.target", "NEW.at")',
           '_TRIGGER_BODY = "\\n".join(retire_account_statements("NEW.target", "NEW.at"))')]),
        ("cs18", "a disable withdraws consent with deletion", "coverage_sources/migrations.py",
         [('_TRIGGER_BODY = revoke_credentials_statement("NEW.target", "NEW.at")',
           '_TRIGGER_BODY = revoke_credentials_statement("NEW.target", "NEW.at") + retire_account_statements("NEW.target", "NEW.at")[0]')]),
        ("cs10", "the deletion (retire_account) leaves the sources active", "coverage_sources/migrations.py",
         [(" WHERE owner_id = {account} AND state = 'active';\n\"\"\")", " WHERE owner_id = {account} AND state = 'never';\n\"\"\")")]),
        ("cs11", "the view the coverage service reads hides a withdrawal of consent", "coverage_sources/migrations.py",
         [("k.granted_by, k.granted_at, k.notice_version, k.scope, k.withdrawn_at, k.withdrawn_with_deletion",
           "k.granted_by, k.granted_at, k.notice_version, k.scope, NULL AS withdrawn_at, NULL AS withdrawn_with_deletion")]),
        ("cs12", "a withdrawal with deletion leaves the credential active", "coverage_sources/store.py",
         [("revoked_reason = 'retired' \"\n                         \"WHERE source_id = ? AND revoked_at IS NULL\"",
           "revoked_reason = 'retired' \"\n                         \"WHERE source_id = ? AND revoked_at IS NULL AND 0\"")]),
        ("cs13", "recording consent again while it is granted replaces the first notice", "coverage_sources/store.py",
         [("    if current is not None and current[5] is None:\n        return 200, consent_record(current)",
           "    if False:\n        return 200, consent_record(current)")]),
        ("cs14", "an agent token with write access may write a credential", "access.py",
         [('    Capability("coverage_sources.write", "account", frozenset({"self"}), content=False, served=True, source="core",\n               write=True),',
           '    Capability("coverage_sources.write", "account", frozenset({"self"}), content=False, served=True, source="core",\n               write=True, area="observations"),')]),
        ("cs15", "with the capability off the operations are served", "coverage_sources/http.py",
         [('        return None if identity.coverage_sources else error("not_found")', "        return None")]),
        ("cs16", "the lookup reports coverage_sources available while the capability is off", "identity/service.py",
         [('"available" if self.coverage_sources else "unavailable"', '"available"')]),
    ]],
    # ---- enrolment (contracts/device-management/v1): its own tests only ----
    *[(mid, desc, f, edits, ENROL_TESTS) for mid, desc, f, edits in [
        ("en1", "the bind does not verify the device's binding", "devices/enrolment.py",
         [('        if body["binding_nonce"] != en["nonce"] \\\n'
           '                or not proofs.binding_ok(d["device_uid"], d["node_key"], en["nonce"], d["device_id_sig_nonce"]):',
           '        if body["binding_nonce"] != en["nonce"]:')]),
        ("en2", "a binding over the nonce the Reader presented, not the enrolment's, is accepted (a replayed proof)",
         "devices/enrolment.py",
         [('        if body["binding_nonce"] != en["nonce"] \\\n'
           '                or not proofs.binding_ok(d["device_uid"], d["node_key"], en["nonce"], d["device_id_sig_nonce"]):',
           '        if not proofs.binding_ok(d["device_uid"], d["node_key"], body["binding_nonce"], '
           'd["device_id_sig_nonce"]):')]),
        ("en3", "a signature by any key passes the binding check (a foreign key)", "devices/proofs.py",
         [("    except (InvalidSignature, ValueError, binascii.Error):\n        return False\n",
           "    except (InvalidSignature, ValueError, binascii.Error):\n        return True\n")]),
        ("en4", "a device id another node key holds is accepted (the foreign key's claim)", "devices/enrolment.py",
         [('        if self._id_held(c, d["device_uid"], d["node_key"]):\n            raise Refused("already_enrolled")\n',
           "")]),
        ("en5", "a node key already enrolled or bound is accepted", "devices/enrolment.py",
         [('        if d["deployment_state"] == "provisioned" or self._key_known(c, d["node_key"]):',
           '        if d["deployment_state"] == "provisioned":')]),
        ("en6", "the schema takes a second device with an enrolled device id", "devices/migrations.py",
         [('    device_uid    TEXT    NOT NULL UNIQUE CHECK', '    device_uid    TEXT    NOT NULL CHECK')]),
        ("en7", "the schema takes a second device with an enrolled node key", "devices/migrations.py",
         [('    node_key      TEXT    NOT NULL UNIQUE CHECK', '    node_key      TEXT    NOT NULL CHECK')]),
        ("en8", "two bound enrolments may hold one node key", "devices/migrations.py",
         [("CREATE UNIQUE INDEX devices_enrolments_bound_key ON", "CREATE INDEX devices_enrolments_bound_key ON")]),
        ("en9", "a bound enrolment is bound again (its nonce used twice)", "devices/enrolment.py",
         [('        if en["state"] != "open" and not repeat:\n            raise Refused("enrolment_state")\n', "")]),
        ("en10", "the schema lets a spent enrolment go back to open or bind again", "devices/migrations.py",
         [("WHEN OLD.state != 'open' AND NOT (OLD.state = 'bound'", "WHEN 0 AND NOT (OLD.state = 'bound'")]),
        ("en11", "a read by an owner or the opener carries the nonce", "devices/enrolment.py",
         [("        if enrolee:\n            live =", "        if True:\n            live =")]),
        ("en12", "the enrolee reads the nonce after the bind", "devices/enrolment.py",
         [('            live = en["state"] == "open" and self._owns(', '            live = True and self._owns(')]),
        ("en13", "the enrolee reads the nonce after its opener lost the fleet", "devices/enrolment.py",
         [('            live = en["state"] == "open" and self._owns(c, en["created_by"], en["fleet_id"])',
           '            live = en["state"] == "open"')]),
        ("en14", "a replay of the create carries the nonce after the enrolment left open", "devices/enrolment.py",
         [('"binding_nonce": en["nonce"] if en["state"] == "open" else None,', '"binding_nonce": en["nonce"],')]),
        ("en15", "an account the enrolment does not name binds or confirms it", "devices/enrolment.py",
         [('        if en is None or en["enrolee_id"] != actor or not self._of_fleet(',
           '        if en is None or not self._of_fleet(')]),
        ("en16", "the read-back's signature is not checked", "devices/proofs.py",
         [("    if not _verify(node_key, result_message(text), m.group(1)):\n        return None\n", "")]),
        ("en17", "a read-back for another Deployment proves the provisioning", "devices/enrolment.py",
         [('rb.get("deployment_id") != self.deployment["deployment_id"]', 'False')]),
        ("en18", "an enrolment outlives its opener's ownership of the fleet", "devices/enrolment.py",
         [('        if self._owns(c, en["created_by"], en["fleet_id"]):\n            return None\n',
           "        return None\n")]),
        ("en19", "a first provisioning is bound over BLE", "devices/enrolment.py",
         [('        if body["connection"]["transport"] != "usb":', '        if False:')]),
        ("en20", "the topic ids list a revoked device", "devices/api.py",
         [("\"WHERE d.lifecycle = 'active' ORDER BY i.device_id\")}", "\"ORDER BY i.device_id\")}")]),
        ("en21", "the device ports give no node key for an enrolled device", "jobs/device_ports.py",
         [('"node_key": None if ident is None else ident["node_key"],', '"node_key": None,')]),
        ("en23", "the broker steps and broker_roles go to a device that lists no mqtt.profile.anchor",
         "devices/enrolment.py",
         [('        mqtt = MQTT_CAPABILITY in json.loads(en["hello"])["capabilities"]\n', '        mqtt = True\n')]),
        ("en24", "a device that lists mqtt.profile.anchor is given no broker steps and no broker_roles",
         "devices/enrolment.py",
         [('        mqtt = MQTT_CAPABILITY in json.loads(en["hello"])["capabilities"]\n', '        mqtt = False\n')]),
        ("en22", "the verifier opens an answer with no device signature check", "jobs/device_ports.py",
         [('        env = devices_api.open_signed_result(raw, ident["node_key"])',
           '        env = json.loads(raw[:raw.rindex(\',"usig":\')] + "}")')]),
    ]],
    # ---- the device-request signer (the firmware's authority contract, sections 3.3, 7 and 8): its own tests only ----
    *[(mid, desc, f, edits, SIGNER_TESTS) for mid, desc, f, edits in [
        ("sg1", "the signed bytes carry another domain string", "jobs/signer.py",
         [('DOMAIN = b"MECON-DEVMSG-v1"', 'DOMAIN = b"MECON-DEVMSG-v2"')]),
        ("sg2", "the NUL between the domain and the suffix is missing", "jobs/signer.py",
         [(r'    return DOMAIN + b"\x00" + SUFFIX + b"\x00" + body.encode("utf-8")',
           r'    return DOMAIN + SUFFIX + b"\x00" + body.encode("utf-8")')]),
        ("sg3", "the signed bytes carry another suffix", "jobs/signer.py",
         [('SUFFIX = b"iface"', 'SUFFIX = b"result"')]),
        ("sg4", "the target_public_key is this manager's key, not the device's node key", "jobs/signer.py",
         [('"target_public_key": target}', '"target_public_key": self._key.public_key}')]),
        ("sg5", "a device with no node key is signed for (an empty target_public_key)", "jobs/signer.py",
         [('        if not isinstance(target, str) or not HEX64.fullmatch(target):\n'
           '            raise SignerRefused("unknown_device", device)\n', "")]),
        ("sg6", "a job number is not increased (the device's last number used again)", "jobs/store.py",
         [("        n = (row[0] if row else 0) + 1\n", "        n = row[0] if row else 1\n")]),
        ("sg7", "a replay refusal's mark is not wired into the next number", "jobs/store.py",
         [('                self.raise_number(j.device, r["mark"])\n', "")]),
        ("sg8", "a retry hands over newly signed bytes, not the stored ones", "jobs/store.py",
         [("""a["request_seq"], a["job_number"], a["bytes"],\n                  a["deliveries"])""",
           """a["request_seq"], a["job_number"],\n                  self.s.signer.sign(j.device, f"rq-{a['request_seq']}", a["job_number"], j.command),\n                  a["deliveries"])""")]),
        ("sg9", "a key file with any mode is accepted", "keyfile.py",
         [("        if st.st_mode & 0o177:\n", "        if False:\n")]),
        ("sg10", "a key file that the owner may execute is accepted (group and other only)", "keyfile.py",
         [("        if st.st_mode & 0o177:\n", "        if st.st_mode & 0o077:\n")]),
        ("sg11", "a key file owned by another user is accepted", "keyfile.py",
         [("        if st.st_uid != uid:\n", "        if False:\n")]),
        ("sg12", "a key file reached through a symbolic link is accepted", "keyfile.py",
         [("        if stat.S_ISLNK(os.lstat(path).st_mode):\n", "        if False:\n"),
          ("os.O_RDONLY | os.O_NOFOLLOW | ", "os.O_RDONLY | ")]),
        ("sg13", "the manager key's repr shows the private key", "jobs/signer.py",
         [('        return f"ManagerKey(instance_id={self.instance_id}, public_key={self.public_key})"',
           '        return f"ManagerKey(instance_id={self.instance_id}, seed={self._key.private_bytes_raw().hex()})"')]),
        ("sg14", "a request over the broker bound is signed (or truncated) instead of refused", "jobs/signer.py",
         [("        if size > self.bound:\n", "        if False:\n")]),
        ("sg15", "a sensitive operation is signed with no channel nonce", "jobs/signer.py",
         [('            if not isinstance(nonce, str) or not nonce:\n'
           '                raise SignerRefused("no_channel_nonce", device)\n', "")]),
        ("sg16", "job id 4294967295 is signed", "jobs/signer.py",
         [("not JOB_ID_MIN <= job_number <= JOB_ID_MAX:", "not JOB_ID_MIN <= job_number:")]),
        ("sg17", "an operation that needs a job id is signed without one", "jobs/signer.py",
         [('            if op not in PLAIN_READS and not (op == "sub.start" and is_sensitive):\n',
           "            if False:\n")]),
        ("sg18", "a generated key file is created readable by others", "keyfile.py",
         [('getattr(os, "O_CLOEXEC", 0), 0o600)', 'getattr(os, "O_CLOEXEC", 0), 0o644)'),
          ("        os.fchmod(fd, 0o600)\n", "        os.fchmod(fd, 0o644)\n")]),
        ("sg19", "a core with [broker] and [signer] builds no signer (the start is refused)", "app.py",
         [("            envelopes = jobs_api.device_envelopes(signer, read, clock=core.clock)\n", "            pass\n")]),
        ("sg20", "a refused signing stops the worker's round", "jobs/worker.py",
         [("            except SignerRefused as e:", "            except ZeroDivisionError as e:")]),
        ("sg21", "the instance id is cut to another length (15 bytes of the hash)", "jobs/signer.py",
         [("hashlib.sha256(raw).digest()[:16].hex()", "hashlib.sha256(raw).digest()[:15].hex()")]),
        ("sg22", "the instance id is derived from another input (the hex text of the public key)", "jobs/signer.py",
         [("hashlib.sha256(raw).digest()[:16].hex()", "hashlib.sha256(raw.hex().encode()).digest()[:16].hex()")]),
        ("sg23", "a config that still sets signer.instance_id is accepted", "config.py",
         [('        if table == "signer" and "instance_id" in section:\n', '        if False:\n')]),
        ("sg24", "keygen takes a key whose id shares an avoided id's first 6 bytes", "jobs/signer.py",
         [("        if key.instance_id[:INSTANCE_PREFIX_HEX] not in taken:\n", "        if True:\n")]),
        ("sg25", "keygen tries once, not 16 times", "jobs/signer.py",
         [("GENERATE_TRIES = 16\n", "GENERATE_TRIES = 1\n")]),
    ]],
    # ---- the Deployment authority (Issue #520): its own tests only ----
    # ---- the Backend import (import-backend): all or nothing, the checks, idempotence, the skip rules, the limit ----
    *[(mid, desc, f, edits, BI_TESTS) for mid, desc, f, edits in [
        ("bi1", "a record the core refuses at write time commits the others", "backend_import.py",
         [('        if fails:\n            conn.execute("ROLLBACK")', '        if fails:\n            conn.execute("COMMIT")')]),
        ("bi2", "a file with failures is written anyway", "backend_import.py",
         [("    if p.failures:\n        return None, p.failures", "    if False:\n        return None, p.failures")]),
        ("bi3", "a dry run commits", "backend_import.py",
         [('conn.execute("ROLLBACK" if dry_run else "COMMIT")', 'conn.execute("COMMIT")')]),
        ("bi4", "the per-type sha256 is not compared", "backend_import.py",
         [('        elif t in actual and meta.get("sha256") != digests[t].hexdigest():', "        elif False:")]),
        ("bi5", "the header's counts are not compared with the records", "backend_import.py",
         [('    if h["counts"] != actual:', "    if False:")]),
        ("bi6", "the per-type count in records is not compared", "backend_import.py",
         [('        elif meta.get("count") != actual.get(t, 0):', "        elif False:")]),
        ("bi7", "the sha256 leaves out each line's newline", "backend_import.py",
         [('.update(raw + b"\\n")', ".update(raw)")]),
        ("bi8", "the idempotence lookup never finds a record", "backend_import.py",
         [("    hit = operations.import_lookup(conn, key)\n", "    hit = None\n")]),
        ("bi9", "an imported user is not recorded in the map", "backend_import.py",
         [('            operations.import_record(conn, key, "user", acct, now)\n', "")]),
        ("bi10", "a test account is imported", "backend_import.py",
         [('            if r["is_test"]:', "            if False:")]),
        ("bi11", "a soft-deleted fleet is imported", "backend_import.py",
         [('            if r["deleted_at"] is not None:', "            if False:")]),
        ("bi12", "a fleet whose owner was skipped is attempted", "backend_import.py",
         [('            if owner is None:\n                return ("skipped", "owner_not_imported")',
           '            if False:\n                return ("skipped", "owner_not_imported")')]),
        ("bi13", "a record the core refuses is dropped without a failure", "backend_import.py",
         [("            fails.append(Failure(line, t, why))", "            pass")]),
        ("bi14", "a revoked assignment stays live", "devices/store.py",
         [("        if ended_at is not None:\n            conn.execute(\"UPDATE devices_assignments SET ended_at = ?",
           "        if False:\n            conn.execute(\"UPDATE devices_assignments SET ended_at = ?")]),
        ("bi15", "an assignment of a user with no role in the fleet is not skipped", "devices/store.py",
         [("    if role_of(conn, row[0], account_id) is None:\n        return \"user_not_in_fleet\"",
           "    if False:\n        return \"user_not_in_fleet\"")]),
        ("bi16", "an assignment of a device that is not a Companion is not skipped", "devices/store.py",
         [('    if row[1] != "companion":\n        return "unsupported"', '    if False:\n        return "unsupported"')]),
        ("bi17", "a device with a revoked enrolment stays active", "backend_import.py",
         [('            if r["enrolment_state"] == "revoked":', "            if False:")]),
        ("bi18", "an unassigned device is imported as a skip of another name", "backend_import.py",
         [('            tally.skipped(t, "no_fleet")', '            tally.skipped(t, "skipped")')]),
        ("bi19", "an assignment with no user is not skipped", "backend_import.py",
         [('            if r["user"] is None:\n                return ("skipped", "no_user")',
           '            if False:\n                return ("skipped", "no_user")')]),
        ("bi20", "a refusal reason carries the address", "backend_import.py",
         [('                out.append("email is not an address")', '                out.append(f"email {r[\'email\']} is not an address")')]),
        ("bi21", "the format name is not compared", "backend_import.py",
         [('    if h.get("format") != expect_format:', "    if False:")]),
        ("bi22", "the format version is not checked", "backend_import.py",
         [('    if h.get("version") != FORMAT_VERSION or not _int(h.get("version")):', "    if False:")]),
        ("bi23", "a reference to a record not in the file is accepted", "backend_import.py",
         [("            if k not in keys.get(to, ()):", "            if False:")]),
        ("bi24", "a source key repeated in the file is accepted", "backend_import.py",
         [("        if k in seen:", "        if False:")]),
        ("bi25", "two users with one address are accepted", "backend_import.py",
         [("            if a in addresses:", "            if False:")]),
        ("bi26", "the schema block is not required", "backend_import.py",
         [("    schema = h.get(\"schema\")\n    if (not isinstance(schema, dict)", "    schema = h.get(\"schema\")\n    if (False and not isinstance(schema, dict)")]),
        ("bi27", "the import's audit summary leaves out the schema block", "backend_import.py",
         [('"file_sha256": p.file_sha256, "schema": h.get("schema"),', '"file_sha256": p.file_sha256,')]),
        ("bi28", "an imported account is created invited, not active", "identity/store.py",
         [('display_name, instance_admin, state, "\n                 "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",\n                 (acct.account_id, acct.address, acct.display_name, int(admin), "active", created_at, created_at))',
           'display_name, instance_admin, state, "\n                 "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",\n                 (acct.account_id, acct.address, acct.display_name, int(admin), "invited", created_at, created_at))')]),
        ("bi29", "a device without a label is not given the fallback label", "backend_import.py",
         [('    return UNNAMED\n', '    return label\n')]),
        ("bi30", "a label longer than the core keeps is accepted", "backend_import.py",
         [('len(r["label"].strip()) > devices.NAME_MAX', 'len(r["label"].strip()) > 10 * devices.NAME_MAX')]),
        ("bi31", "a null fleet_since refuses the file", "backend_import.py",
         [('            _opt_time(r, "fleet_since", out)\n', '            _opt_time(r, "fleet_since", out, True)\n')]),
    ]],

    # ---- the device reads (contracts/device-management/v1: getDevice, listFleetDevices): its own tests only ----
    *[(mid, desc, f, edits, READS_TESTS) for mid, desc, f, edits in [
        ("dr1", "the inventory page is not filtered by fleet (another fleet's devices are on it)", "devices/store.py",
         [("WHERE fleet_id = ? AND device_id > ? ORDER BY device_id LIMIT ?", "WHERE (fleet_id = ? OR 1) AND device_id > ? ORDER BY device_id LIMIT ?")]),
        ("dr2", "a member of the fleet may read its inventory", "access.py",
         [('_dm("fleet.inventory", "fleet", "fleet_owner"),', '_dm("fleet.inventory", "fleet", "fleet_owner", "fleet_member"),')]),
        ("dr3", "a member of the fleet may read a device that is not theirs", "access.py",
         [('_dm("device.read", "device", "assigned_user", "fleet_owner"),', '_dm("device.read", "device", "assigned_user", "fleet_owner", "fleet_member"),')]),
        ("dr4", "a relation without the right is answered not_found, and no relation forbidden (the codes swapped)", "devices/http.py",
         [('code = {"session_ended": "unauthenticated", "forbidden": "forbidden"}.get(r.reason, "not_found")',
           'code = {"session_ended": "unauthenticated", "forbidden": "not_found"}.get(r.reason, "forbidden")')]),
        ("dr5", "a firmware version nobody reported is estimated", "devices/reads.py",
         [('"assigned_user_id": facts["assigned"], "firmware_version": None,', '"assigned_user_id": facts["assigned"], "firmware_version": "0.0.0",')]),
        ("dr6", "a device never heard has a last-heard time (its record's)", "devices/reads.py",
         [('"last_heard_at": None if held is None else held["live_at"]', '"last_heard_at": view["presence"]["since"] if held is None else held["live_at"]')]),
        ("dr7", "a device whose credentials are revoked or lost is shown online", "devices/reads.py",
         [('    online = facts["online"] and facts["lifecycle"] == "active"\n', '    online = facts["online"]\n')]),
        ("dr8", "a page starts at its cursor's device, so it is on two pages", "devices/store.py",
         [("WHERE fleet_id = ? AND device_id > ? ORDER BY device_id LIMIT ?", "WHERE fleet_id = ? AND device_id >= ? ORDER BY device_id LIMIT ?")]),
        ("dr9", "an Instance Admin who does not own the fleet may read its inventory", "access.py",
         [('_dm("fleet.inventory", "fleet", "fleet_owner"),', '_dm("fleet.inventory", "fleet", "fleet_owner", "instance_admin"),')]),
        ("dr10", "a limit of 0 is accepted", "devices/reads.py",
         [("not 1 <= limit <= LIMIT_MAX", "not 0 <= limit <= LIMIT_MAX")]),
        ("dr11", "a full last page carries a next_cursor", "devices/reads.py",
         [("len(ids) > limit", "len(ids) >= limit")]),
        ("dr12", "getDevice does not go through the caller's relation to the device", "devices/reads.py",
         [('answer=device, resource=lambda b: b["device_id"], refuse=_refused),', 'answer=device, resource=None, refuse=_refused),')]),
        ("dr13", "listFleetDevices does not go through the caller's relation to the fleet", "devices/reads.py",
         [('request=_inventory_request, answer=inventory, resource=lambda b: b["fleet_id"], refuse=_refused),', 'request=_inventory_request, answer=inventory, resource=None, refuse=_refused),')]),
        ("dr14", "a cursor that is not a device id is accepted", "devices/reads.py",
         [('(cursor != "" and ID.fullmatch(cursor) is None)', "False")]),
        ("dr15", "an inventory item carries the device's label", "devices/reads.py",
         [('"uptime": None, "packets": None}', '"uptime": None, "packets": None, "label": conn.execute("SELECT label FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()[0]}')]),
    ]],

    *[(mid, desc, f, edits, DA_TESTS) for mid, desc, f, edits in [
        ("da1", "the authority set is signed under another domain", "federation/authority.py",
         [('AUTHSET_DOMAIN = b"MECON-AUTHSET-v1"', 'AUTHSET_DOMAIN = b"MECON-AUTHSET-v2"')]),
        ("da2", "the NUL after the authority set's domain is missing", "federation/authority.py",
         [(r'    return AUTHSET_DOMAIN + b"\x00" + text.encode("utf-8")', '    return AUTHSET_DOMAIN + text.encode("utf-8")')]),
        ("da3", "a root key file with any mode is accepted", "keyfile.py",
         [("        if st.st_mode & 0o177:\n", "        if False:\n")]),
        ("da4", "a root key file owned by another user is accepted", "keyfile.py",
         [("        if st.st_uid != uid:\n", "        if False:\n")]),
        ("da5", "a root key file reached through a symbolic link is accepted", "keyfile.py",
         [("        if stat.S_ISLNK(os.lstat(path).st_mode):\n", "        if False:\n"),
          ("os.O_RDONLY | os.O_NOFOLLOW | ", "os.O_RDONLY | ")]),
        ("da6", "the root key's repr shows its seed", "federation/authority.py",
         [('        return f"RootKey(public_key={self.public_key})"',
           '        return f"RootKey(public_key={self.public_key}, seed={self._key.private_bytes_raw().hex()})"')]),
        ("da7", "the root key can be pickled", "federation/authority.py",
         [('        raise TypeError("a root key is not copied or pickled")',
           '        return (RootKey, (self._key.private_bytes_raw(),))')]),
        ("da8", "the first set is signed at another epoch", "federation/authority.py",
         [("        text = set_text(firmware_id(deployment_id), FIRST_EPOCH, FIRST_REVISION, now, [manager])",
           "        text = set_text(firmware_id(deployment_id), 2, FIRST_REVISION, now, [manager])")]),
        ("da9", "a start does not check the held set's revision", "federation/authority.py",
         [("    if held.authority_revision != signer_revision:\n", "    if False:\n")]),
        ("da10", "a start does not check that the held set lists this manager", "federation/authority.py",
         [('        raise AuthorityRefused("manager_not_member", "the held set does not list the manager key of [signer]")\n',
           "        pass\n")]),
        ("da11", "a start accepts a root key that is not the Deployment's current root", "federation/authority.py",
         [("    if root_row is None or root_row[1] != root.public_key:\n", "    if root_row is None:\n")]),
        ("da12", "the set is stored as text, not its exact bytes", "federation/authority.py",
         [('"VALUES (?, ?, ?, ?, ?)", (FIRST_EPOCH, FIRST_REVISION, text.encode("utf-8"),',
           '"VALUES (?, ?, ?, ?, ?)", (FIRST_EPOCH, FIRST_REVISION, text,')]),
        ("da13", "the recovery file replaces an existing file", "federation/recovery.py",
         [("os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW", "os.O_WRONLY | os.O_CREAT | os.O_TRUNC")]),
        ("da14", "the passphrase is taken from the environment", "cli.py",
         [("    return getpass.getpass(prompt)\n",
           '    return os.environ.get("MECON_RECOVERY_PASSPHRASE") or getpass.getpass(prompt)\n')]),
        ("da15", "the Deployment id is cut to another length", "federation/recovery.py",
         [('    return "dep_" + hashlib.sha256(genesis_public).digest()[:16].hex()',
           '    return "dep_" + hashlib.sha256(genesis_public).digest()[:15].hex()')]),
        ("da16", "the manager signs an authority update", "jobs/signer.py",
         [('        if op in ROOT_SIGNED_OPS:\n            raise SignerRefused("not_manager_signed", device)\n', "")]),
        ("da17", "[deployment] accepts a [signer] of another Deployment", "config.py",
         [("    if signer.deployment_id != dep[4:]:\n", "    if False:\n")]),
        ("da18", "the Montgomery map is inverted", "federation/rootseal.py",
         [("    u = (1 + y) * pow((1 - y) % P, P - 2, P) % P", "    u = (1 - y) * pow((1 + y) % P, P - 2, P) % P")]),
        ("da19", "the genesis scalar is not clamped", "federation/rootseal.py",
         [("    h[31] |= 64\n", "")]),
        ("da20", "the HKDF info carries another domain", "federation/rootseal.py",
         [('DOMAIN = b"MECON-JR-ROOTSEAL-v1"', 'DOMAIN = b"MECON-JR-ROOTSEAL-v2"')]),
        ("da21", "the HKDF info has no NUL after the domain", "federation/rootseal.py",
         [(r'    return DOMAIN + b"\x00" + bytes.fromhex(deployment_id[4:])', '    return DOMAIN + bytes.fromhex(deployment_id[4:])')]),
        ("da22", "the HKDF info carries the epoch little-endian", "federation/rootseal.py",
         [('epoch.to_bytes(4, "big")', 'epoch.to_bytes(4, "little")')]),
        ("da23", "the HKDF salt takes the keys in the other order", "federation/rootseal.py",
         [("salt=ephemeral + recipient,", "salt=recipient + ephemeral,")]),
        ("da24", "the associated data leaves out the root public key", "federation/rootseal.py",
         [("    return context(deployment_id, epoch) + root_public\n", "    return context(deployment_id, epoch)\n")]),
        ("da25", "an all-zero shared secret is accepted", "federation/rootseal.py",
         [("    if shared == ZERO_SHARED:\n", "    if False:\n")]),
        ("da26", "a backup with [deployment] carries no sealed root", "service.py",
         [("clock=self.clock, sealed_root=self._sealed_root())", "clock=self.clock)")]),
    ]],
    # ---- revocation and root rotation (Issue #512): its own tests only ----
    *[(mid, desc, f, edits, RT_TESTS) for mid, desc, f, edits in [
        ("rt1", "the rotation statement is signed by the new root, not the old", "federation/rotation.py",
         [("old_root.sign_rotation(text)", "new_root.sign_rotation(text)")]),
        ("rt2", "the statement's to_epoch is not from_epoch + 1", "federation/rotation.py",
         [('"to_epoch": from_epoch + 1,', '"to_epoch": from_epoch + 2,')]),
        ("rt3", "a new member whose first 6 bytes collide is admitted", "federation/rotation.py",
         [("        if prefix in prefixes or prefix in others:\n", "        if False:\n")]),
        ("rt4", "a revoked key is admitted again", "federation/rotation.py",
         [("        if key in revoked_keys or ids[key] in revoked_ids:\n", "        if False:\n")]),
        ("rt5", "the set carries the oldest 16 revoked, not the newest", "federation/rotation.py",
         [('[r["manager_id"] for r in reg][-MAX_REVOKED:]', '[r["manager_id"] for r in reg][:MAX_REVOKED]')]),
        ("rt6", "the window is one statement too wide", "federation/rotation.py",
         [("    if behind > MAX_STATEMENTS:\n", "    if behind > MAX_STATEMENTS + 1:\n")]),
        ("rt7", "a rotation is not one transaction", "federation/rotation.py",
         [("        # one transaction: the statement, the new root, the chain and the set, or nothing\n        with transaction(c):\n",
           "        if True:\n")]),
        ("rt8", "the next set is signed under another domain", "federation/authority.py",
         [('AUTHSET_DOMAIN = b"MECON-AUTHSET-v1"', 'AUTHSET_DOMAIN = b"MECON-AUTHSET-v0"')]),
        ("rt9", "the rotation statement is signed under the set's domain", "federation/authority.py",
         [('DAKROT_DOMAIN = b"MECON-DAKROT-v1"', 'DAKROT_DOMAIN = b"MECON-AUTHSET-v1"')]),
        ("rt10", "the rotation statement has no NUL after its domain", "federation/authority.py",
         [(r'    return DAKROT_DOMAIN + b"\x00" + text.encode("utf-8")', '    return DAKROT_DOMAIN + text.encode("utf-8")')]),
        ("rt11", "a revocation does not enter the register", "federation/rotation.py",
         [('        c.execute("INSERT INTO federation_revoked (manager_id, public_key, revoked_at, revoked_revision) "\n',
           '        c.execute("SELECT ?, ?, ?, ? -- INSERT INTO federation_revoked (manager_id, public_key, revoked_at, revoked_revision) "\n')]),
        ("rt12", "the next set keeps the held revision", "federation/rotation.py",
         [("    revision = held.authority_revision + 1\n    reg = register(c)", "    revision = held.authority_revision\n    reg = register(c)")]),
        ("rt13", "a new member is admitted at revision 1 and a kept one is re-admitted", "federation/rotation.py",
         [("Member(ids[k], k, admitted.get(k, revision))", "Member(ids[k], k, revision)")]),
        ("rt14", "the window does not check the device's key against the statements", "federation/rotation.py",
         [("    if device_dak is not None and device_dak != continues:\n", "    if False:\n")]),
        ("rt16", "the statements come newest first", "federation/rotation.py",
         [('"WHERE epoch > ? ORDER BY epoch"', '"WHERE epoch > ? ORDER BY epoch DESC"')]),
        ("rt17", "the update request puts the statements after the set", "federation/authority.py",
         [('    args: dict = {}\n    if statements:\n        args["rotations"] = [{"rotation": st["rotation"], "sig": st["sig"]} for st in statements]\n    args.update(authority_set=held.authority_set, authority_set_sig=held.authority_set_sig)\n',
           '    args: dict = dict(authority_set=held.authority_set, authority_set_sig=held.authority_set_sig)\n    if statements:\n        args["rotations"] = [{"rotation": st["rotation"], "sig": st["sig"]} for st in statements]\n')]),
        ("rt18", "the update request sends the old key with each statement", "federation/authority.py",
         [('[{"rotation": st["rotation"], "sig": st["sig"]} for st in statements]', '[dict(st) for st in statements]')]),
        ("rt19", "a rotation reuses a root of the chain", "federation/rotation.py",
         [('            if c.execute("SELECT 1 FROM federation_roots WHERE public_key = ?", (new_root.public_key,)).fetchone():\n',
           "            if False:\n")]),
        ("rt20", "a rotation past 16 epochs is accepted", "federation/rotation.py",
         [("            if from_epoch + 1 > MAX_CHAIN_EPOCH:\n", "            if False:\n")]),
        ("rt21", "the new root key never replaces the root key file",
         "federation/rotation.py", [("    os.replace(pending, root_key_file)\n", "    os.replace(pending, pending)\n")]),
        ("rt22", "a root key file that is a mount point is rotated", "federation/rotation.py",
         [("    if mounted:\n", "    if False:\n")]),
        ("rt23", "a root key file in a directory the core cannot write is rotated", "federation/rotation.py",
         [("    if not os.access(directory, os.W_OK | os.X_OK):\n", "    if False:\n")]),
        ("rt24", "a rotation skips the replace check", "federation/rotation.py",
         [("    pending = root_key_file + NEW_ROOT_SUFFIX\n    _require_replaceable(root_key_file)\n",
           "    pending = root_key_file + NEW_ROOT_SUFFIX\n")]),
        ("rt25", "finish-rotation moves a new file that is not the stored root", "federation/rotation.py",
         [('    if state != "current":\n', "    if False:\n")]),
        ("rt26", "a waiting file is read as the current root whatever it holds", "federation/rotation.py",
         [('    return "current" if root is not None and root[1] == key.public_key else "not_current"\n',
           '    return "current"\n')]),
        ("rt27", "the start refusal does not name a waiting rotation", "app.py",
         [('        if e.code == "root_not_held":\n', "        if False:\n")]),
    ]],
    # ---- taking over a running Deployment by rotation (Issue #17): its own tests only ----
    *[(mid, desc, f, edits, HO_TESTS) for mid, desc, f, edits in [
        ('ho1', 'a statement is accepted whatever its signature', 'federation/handover.py', [('    if not verify_rotation(signer_key, text, sig):\n', '    if False:\n')]),
        ('ho2', "a chain row's statement is verified under its own row's key, not the previous one's", 'federation/handover.py', [('doc = _statement(text, sig, rows[-1]["key"], fw_id, epoch - 1)', 'doc = _statement(text, sig, key, fw_id, epoch - 1)')]),
        ('ho3', 'the handover is verified under the first chain key, not the newest', 'federation/handover.py', [('doc = _statement(h["rotation_text"], h["rotation_sig"], newest["key"], fw_id, newest["epoch"])', 'doc = _statement(h["rotation_text"], h["rotation_sig"], rows[0]["key"], fw_id, newest["epoch"])')]),
        ('ho4', 'a statement of another version is accepted', 'federation/handover.py', [('or doc["v"] != 1 or not _int(doc["v"])', 'or not _int(doc["v"])')]),
        ('ho5', "a statement's v may be true", 'federation/handover.py', [('or doc["v"] != 1 or not _int(doc["v"])', 'or doc["v"] != 1')]),
        ('ho6', "a statement's issued_at need not be an integer", 'federation/handover.py', [('            or not _int(doc["issued_at"]) or not 0 <= doc["issued_at"] <= 2 ** 63 - 1 \\\n', '            or False \\\n')]),
        ('ho7', 'a statement may carry other fields than the six', 'federation/handover.py', [('set(doc) != STATEMENT_FIELDS or ', 'False or ')]),
        ('ho8', 'a statement of another Deployment is accepted', 'federation/handover.py', [('    if doc["deployment_id"] != fw_id:\n', '    if False:\n')]),
        ('ho9', "a statement's from_epoch is not checked", 'federation/handover.py', [('or doc["from_epoch"] != from_epoch \\\n', 'or False \\\n')]),
        ('ho10', "a statement's to_epoch is not checked", 'federation/handover.py', [('            or doc["to_epoch"] != from_epoch + 1:\n', '            or False:\n')]),
        ('ho11', "a statement's to_epoch is one too far", 'federation/handover.py', [('            or doc["to_epoch"] != from_epoch + 1:\n', '            or doc["to_epoch"] != from_epoch + 2:\n')]),
        ('ho12', 'the epochs may skip', 'federation/handover.py', [('        if epoch != index + 1:\n', '        if False:\n')]),
        ('ho13', 'epoch 1 may carry a statement', 'federation/handover.py', [('            if text is not None or sig is not None:\n', '            if False:\n')]),
        ('ho14', 'a later epoch may lack its statement', 'federation/handover.py', [('        if text is None or sig is None:\n', '        if False:\n')]),
        ('ho15', 'a root key may appear twice in the chain', 'federation/handover.py', [('        if key in {r["key"] for r in rows}:\n', '        if False:\n')]),
        ('ho16', "a statement may rotate to another key than its row's", 'federation/handover.py', [('        if doc["new_public_key"] != key:\n', '        if False:\n')]),
        ('ho17', 'a handover to a key this core does not hold is accepted', 'federation/handover.py', [('    if doc["new_public_key"] != new_root.public_key:\n', '    if False:\n')]),
        ('ho18', 'the new root may be a key the chain had', 'federation/handover.py', [('    if new_root.public_key in {r["key"] for r in rows}:\n', '    if False:\n')]),
        ('ho19', 'a chain may reach 17 epochs', 'federation/handover.py', [('    if len(chain) + 1 > MAX_CHAIN_EPOCH:\n', '    if len(chain) > MAX_CHAIN_EPOCH:\n')]),
        ('ho20', "the handover is not counted in the chain's length", 'federation/handover.py', [('    if len(chain) + 1 > MAX_CHAIN_EPOCH:\n', '    if len(chain) + 1 > MAX_CHAIN_EPOCH + 1:\n')]),
        ('ho21', "the authority set's signature is not verified", 'federation/handover.py', [('    if not verify_set(newest_key, text, sig):\n', '    if False:\n')]),
        ('ho22', 'the authority set is verified under the first chain key', 'federation/handover.py', [('_verify_set(bundle, newest["epoch"], newest["key"])', '_verify_set(bundle, newest["epoch"], rows[0]["key"])')]),
        ('ho23', 'the authority set may be of another Deployment or epoch', 'federation/handover.py', [('        if doc["deployment_id"] != bundle["deployment_id"] or doc["authority_epoch"] != newest_epoch:\n', '        if False:\n')]),
        ('ho24', 'the authority set may be of another epoch', 'federation/handover.py', [('or doc["authority_epoch"] != newest_epoch:', 'or False:')]),
        ('ho26', "the authority set is not held to the firmware's limits", 'federation/handover.py', [('        set_text(doc["deployment_id"], doc["authority_epoch"], doc["authority_revision"], doc["issued_at"], members,\n                 doc["revoked"])\n', '        pass\n')]),
        ('ho27', 'the genesis key need not be the epoch 1 root', 'federation/handover.py', [('    if bundle["genesis_public_key"] != chain[0]["public_key_hex"]:\n', '    if False:\n')]),
        ('ho28', "the configured Deployment is not compared with the bundle's", 'federation/handover.py', [('    if expected_deployment_id is not None and expected_deployment_id != dep_id:\n', '    if False:\n')]),
        ('ho29', 'a Deployment already held is not refused', 'federation/handover.py', [('        if held is not None:\n            if held["deployment_id"] == dep_id:', '        if False:\n            if held["deployment_id"] == dep_id:')]),
        ('ho30', 'the same Deployment held again is named as another', 'federation/handover.py', [('            if held["deployment_id"] == dep_id:\n', '            if False:\n')]),
        ('ho31', 'the import is not one transaction', 'federation/handover.py', [('    with transaction(c):\n        held = deployment_row(c)\n', '    if True:\n        held = deployment_row(c)\n')]),
        ('ho32', 'a statement is stored re-serialised, not as received', 'federation/handover.py', [('row["text"].encode("utf-8"), row["sig"], now))', 'json.dumps(json.loads(row["text"]), separators=(",", ":")).encode("utf-8"), row["sig"], now))')]),
        ('ho33', 'the handover statement is not stored', 'federation/handover.py', [('"text": bundle["handover"]["rotation_text"], "sig": bundle["handover"]["rotation_sig"]}]:', '"text": None, "sig": None}]:')]),
        ('ho34', "the chain rows' old key is the row's own", 'federation/handover.py', [('(row["epoch"], previous, row["key"],', '(row["epoch"], row["key"], row["key"],')]),
        ('ho35', "the old peer's set is stored at revision 1", 'federation/handover.py', [('(newest["epoch"], old_doc["authority_revision"],', '(newest["epoch"], 1,')]),
        ('ho36', "the old peer's set is not stored as received", 'federation/handover.py', [('bundle["authority_set"].encode("utf-8"), bundle["authority_set_sig"],', 'json.dumps(json.loads(bundle["authority_set"]), indent=1).encode("utf-8"), bundle["authority_set_sig"],')]),
        ('ho37', 'the members given are ignored', 'federation/handover.py', [('        keys = [m.public_key for m in old_members] if members is None else list(members)\n', '        keys = [m.public_key for m in old_members]\n')]),
        ('ho38', 'the next set is signed at the old epoch', 'federation/handover.py', [('        return _issue(c, new_root, new_epoch, keys, now)\n', '        return _issue(c, new_root, newest["epoch"], keys, now)\n')]),
        ('ho39', "the bundle's shape is not checked on import", 'federation/handover.py', [('    bundle = parse_bundle(data)\n    dep_id =', '    bundle = json.loads(data.decode("utf-8"))\n    dep_id =')]),
        ('ho40', "the bundle's size is not bounded", 'federation/handover.py', [('    if not isinstance(data, bytes) or len(data) > MAX_BUNDLE_BYTES:\n', '    if not isinstance(data, bytes):\n')]),
        ('ho41', "a statement's size is not bounded", 'federation/handover.py', [('    if len(text.encode("utf-8", "replace")) > MAX_STATEMENT_BYTES:\n', '    if False:\n')]),
        ('ho42', "the new root's public key is not the one printed", 'federation/handover.py', [('    public_key = RootKey(seed).public_key\n', '    public_key = RootKey(bytes(32)).public_key\n')]),
        ('ho43', 'new-root draws a seed of zeros', 'federation/handover.py', [('    seed = Ed25519PrivateKey.generate().private_bytes_raw()\n    write_seed_file(path, seed)', '    seed = bytes(32)\n    write_seed_file(path, seed)')]),
        ('ho44', 'import-handover does not compare the configured Deployment', 'cli.py', [('expected_deployment_id=dep_cfg.deployment_id)', 'expected_deployment_id=None)')]),
        ('ho45', 'import-handover ignores --member', 'cli.py', [('members=args.member,', 'members=None,')]),
        ('ho46', "import-handover signs with a key other than [deployment]'s root key file", 'cli.py', [('        root = federation_api.load_root_key(dep_cfg.root_key_file)\n        with open(args.bundle', '        root = federation_api.RootKey(bytes(32))\n        with open(args.bundle')]),
        ('ho47', 'the imported marker is not stored', 'federation/handover.py', [('        c.execute("INSERT INTO federation_deployment_given (singleton, imported_at) VALUES (1, ?)", (now,))\n', '        pass\n')]),
        ('ho48', 'a Deployment is never reported as imported', 'federation/authority.py', [('"id_given": bool(r[3])}', '"id_given": False}')]),
        ('ho49', "an imported Deployment's root is sealed to its genesis key", 'federation/api.py', [('    if dep["id_given"]:\n        raise AuthorityRefused("genesis_not_held"', '    if False:\n        raise AuthorityRefused("genesis_not_held"')]),
        ('ho50', "a created Deployment's id need not be the hash of its genesis key in the seal", 'federation/api.py', [('    if deployment_id_of(genesis) != dep["deployment_id"]:\n', '    if False:\n')]),
        ('ho51', 'a backup that cannot seal its root is made without the seal, whatever the reason', 'service.py', [('            if e.code == "genesis_not_held":\n', '            if True:\n')]),
        ('ho52', "an imported Deployment's catalogue may name another genesis key", 'federation/discovery.py', [('        if genesis.hex() != given_genesis_hex:\n', '        if False:\n')]),
        ('ho53', "an imported Deployment's catalogue is held to the hash rule", 'federation/discovery.py', [('    if given_genesis_hex is not None:\n        if genesis.hex()', '    if False:\n        if genesis.hex()')]),
        ('ho54', "a created Deployment's catalogue is not held to the hash rule", 'federation/discovery.py', [('    elif deployment_id_of_genesis(genesis) != spec["deployment_id"]:\n', '    elif False:\n')]),
        ('ho55', 'the app never gives the imported genesis key to the catalogue check', 'app.py', [('        given = row["genesis_public_key"] if row is not None and row["id_given"] else None\n', '        given = None\n')]),
        # ho56 (the app passes the stored genesis key to the catalogue check of a created Deployment too) is equivalent and
        # not listed: a created Deployment's id is the hash of its genesis key, so a spec genesis key that passes the hash
        # rule is the stored one (a SHA-256 preimage), and the stored-key comparison can never refuse what the hash passed.
        ('ho57', "the revoked register may differ from the set's revoked ids", 'federation/handover.py', [('        if doc["revoked"] != [r["manager_id"] for r in register]:\n', '        if False:\n')]),
        ('ho58', "the revoked register's order is not compared", 'federation/handover.py', [('        if doc["revoked"] != [r["manager_id"] for r in register]:\n', '        if sorted(doc["revoked"]) != sorted(r["manager_id"] for r in register):\n')]),
        ('ho60', 'the revoked register is not stored', 'federation/handover.py', [('        for r in bundle["revoked"]:\n            c.execute("INSERT INTO federation_revoked', '        for r in []:\n            c.execute("INSERT INTO federation_revoked')]),
        ('ho61', 'a revoked entry is stored at revision 1', 'federation/handover.py', [('old_doc["authority_revision"]))\n        keys', '1))\n        keys')]),
        ('ho62', "a revoked entry's time is the import's", 'federation/handover.py', [('(r["manager_id"], r["public_key"], r["revoked_at"],', '(r["manager_id"], r["public_key"], now,')]),
        ('ho63', 'a revoked entry may have other members than the three', 'federation/handover.py', [('set(r) != REVOKED_FIELDS or ', 'False or ')]),
        ('ho64', "a revoked entry's time may be anything", 'federation/handover.py', [('or not _int(r["revoked_at"]) \\\n                or not 0 <= r["revoked_at"] <= 2 ** 63 - 1:', 'or False:')]),
        ('ho65', "a revoked entry's id may be any string", 'federation/handover.py', [('or not HEX32.fullmatch(r["manager_id"]) or not isinstance(r["public_key"], str) \\\n', 'or not isinstance(r["public_key"], str) \\\n')]),
        ('ho66', 'deployment show does not say that the id was given', 'cli.py', [('            if dep["id_given"]:\n', '            if False:\n')]),
        ('ho80', 'a revoked key may be listed twice', 'federation/handover.py', [('        if len({r["public_key"] for r in register}) != len(register):  # the set text itself lists an id once\n', '        if False:\n')]),
        ('ho81', "the bundle's digest is not compared with the expected one", 'federation/handover.py', [('    if not hmac.compare_digest(bundle_sha256(data).encode("ascii"), expect_sha256.encode("ascii")):\n', '    if False:\n')]),
        ('ho82', "only a prefix of the digest is compared", 'federation/handover.py', [('bundle_sha256(data).encode("ascii"), expect_sha256.encode("ascii")', 'bundle_sha256(data)[:8].encode("ascii"), expect_sha256[:8].encode("ascii")')]),
        ('ho83', 'the digest is checked after the bundle is parsed and verified, not first', 'federation/handover.py', [('    _check_digest(data, expect_sha256)\n    bundle = parse_bundle(data)\n', '    bundle = parse_bundle(data)\n'), ('    new_epoch = newest["epoch"] + 1\n    with transaction(c):\n', '    new_epoch = newest["epoch"] + 1\n    _check_digest(data, expect_sha256)\n    with transaction(c):\n')]),
        ('ho84', 'the digest is checked inside the write transaction, after the rows are written', 'federation/handover.py', [('    _check_digest(data, expect_sha256)\n    bundle = parse_bundle(data)\n', '    bundle = parse_bundle(data)\n'), ('        c.execute("INSERT INTO federation_deployment_given (singleton, imported_at) VALUES (1, ?)", (now,))\n', '        c.execute("INSERT INTO federation_deployment_given (singleton, imported_at) VALUES (1, ?)", (now,))\n        _check_digest(data, expect_sha256)\n')]),
        ('ho85', 'a missing digest passes', 'federation/handover.py', [('    if expect_sha256 is None:\n        raise AuthorityRefused("digest_required"', '    if expect_sha256 is None and False:\n        raise AuthorityRefused("digest_required"')]),
        ('ho86', 'a malformed digest is not refused as such', 'federation/handover.py', [('    if not isinstance(expect_sha256, str) or not HEX64.fullmatch(expect_sha256):\n', '    if not isinstance(expect_sha256, str):\n')]),
        ('ho87', 'import-handover does not pass the given digest', 'cli.py', [('expect_sha256=args.expect_sha256,', 'expect_sha256=federation_api.bundle_sha256(data),')]),
        ('ho69', 'a revoked key may also be a member', 'federation/handover.py', [('        if {r["public_key"] for r in register} & {m.public_key for m in members}:\n', '        if False:\n')]),
        ('ho70', "a member's id is the hash of its key, not the one the set lists", 'federation/rotation.py', [('    members = [Member(ids[k], k, admitted.get(k, revision)) for k in keys]', '    members = [Member(instance_id_of(k), k, admitted.get(k, revision)) for k in keys]')]),
        ('ho71', "a key new to the set has no derived id (it is given the first member's)", 'federation/rotation.py', [('    return {k: listed.get(k) or instance_id_of(k) for k in keys if isinstance(k, str) and HEX64.fullmatch(k)}', '    return {k: listed.get(k) or next(iter(listed.values()), "0" * 32) for k in keys if isinstance(k, str) and HEX64.fullmatch(k)}')]),
        ('ho72', "the held set's ids are not used: every member is given its derived id", 'federation/rotation.py', [('    return {k: listed.get(k) or instance_id_of(k) for k in keys if isinstance(k, str) and HEX64.fullmatch(k)}', '    return {k: instance_id_of(k) for k in keys if isinstance(k, str) and HEX64.fullmatch(k)}')]),
        ('ho73', 'the revoked check uses the derived id of a key', 'federation/rotation.py', [('        if key in revoked_keys or ids[key] in revoked_ids:\n', '        if key in revoked_keys or instance_id_of(key) in revoked_ids:\n')]),
        ('ho74', 'the revoked id check is dropped', 'federation/rotation.py', [('        if key in revoked_keys or ids[key] in revoked_ids:\n', '        if key in revoked_keys:\n')]),
        ('ho75', 'the collision rule uses the derived id of the key', 'federation/rotation.py', [('        prefix = ids[key][:ID_PREFIX_HEX]\n', '        prefix = instance_id_of(key)[:ID_PREFIX_HEX]\n')]),
        ('ho76', 'the collision rule uses the derived ids of the others', 'federation/rotation.py', [('        others = {ids[k][:ID_PREFIX_HEX] for k in keys if k != key}\n', '        others = {instance_id_of(k)[:ID_PREFIX_HEX] for k in keys if k != key}\n')]),
        ('ho77', 'the effective ids are not passed to the member checks', 'federation/rotation.py', [('    _check_members(keys, reg, ids)\n', '    _check_members(keys, reg)\n')]),
        ('ho78', 'revoke-manager compares the own manager by its derived id only', 'cli.py', [('                if listed.get(own.public_key, own.instance_id) == args.manager_id:', '                if own.instance_id == args.manager_id:')]),
        ('ho79', "revoke-manager takes the own manager's id from the set even when the key is not listed", 'cli.py', [('                if listed.get(own.public_key, own.instance_id) == args.manager_id:', '                if listed.get(own.public_key, "") == args.manager_id:')]),
    ]],
    # ---- endpoint discovery (Issue #177, slice 1b): its own tests only ----
    *[(mid, desc, f, edits, DISC_TESTS) for mid, desc, f, edits in [
        ("ed1", "an identity answer is signed for any host", "federation/discovery.py",
         [("        if host not in self.hosts:\n", "        if False:\n")]),
        ("ed2", "the host allowlist takes every instance's hosts, not this one's", "federation/discovery.py",
         [("for e in checked.endpoints if e[\"instance_id\"] == instance_id)", "for e in checked.endpoints)")]),
        ("ed3", "the host allowlist keeps the port in the host", "federation/discovery.py",
         [("    return m.group(1).lower()\n", "    return m.group(1).lower() + (\":\" + m.group(3) if m.group(3) else \"\")\n")]),
        ("ed4", "the host allowlist keeps the origin's case", "federation/discovery.py",
         [("    return m.group(1).lower()\n", "    return m.group(1)\n")]),
        ("ed5", "a root-chain link's signature is not verified", "federation/discovery.py",
         [("            Ed25519PublicKey.from_public_bytes(src).verify(sig, jcs({\"from\": link[\"from\"], \"to\": link[\"to\"]}))",
           "            pass")]),
        ("ed6", "a root-chain link is verified over the wrong text", "federation/discovery.py",
         [("verify(sig, jcs({\"from\": link[\"from\"], \"to\": link[\"to\"]}))", "verify(sig, jcs({\"from\": link[\"from\"]}))")]),
        ("ed7", "a chain that does not leave the key reached is accepted", "federation/discovery.py",
         [("        if src != at:\n", "        if False:\n")]),
        ("ed8", "a chain that does not end at the root key is accepted", "federation/discovery.py",
         [("    if at != root:\n", "    if False:\n")]),
        ("ed9", "the Deployment id is not derived from the genesis key", "federation/discovery.py",
         [("    elif deployment_id_of_genesis(genesis) != spec[\"deployment_id\"]:\n", "    elif False:\n")]),
        ("ed10", "the derivation takes 31 hex digits", "federation/discovery.py",
         [("hashlib.sha256(genesis_raw).hexdigest()[:32]", "hashlib.sha256(genesis_raw).hexdigest()[:31]")]),
        ("ed11", "a catalogue of another Deployment than the configured one is accepted", "federation/discovery.py",
         [("    if spec[\"deployment_id\"] != deployment_id:\n", "    if False:\n")]),
        ("ed12", "a loaded root key that is not the catalogue's root key is accepted", "federation/discovery.py",
         [("    if root.hex() != root_public_hex:\n", "    if False:\n")]),
        ("ed13", "an instance key file that is not the listed key is accepted", "federation/discovery.py",
         [("    if _raw(keys[instance_id], KEY_TEXT, 32, \"instance_key\") != instance_public:\n", "    if False:\n")]),
        ("ed14", "an instance_id that no endpoint lists is accepted", "federation/discovery.py",
         [("    if instance_id not in keys:\n", "    if False:\n")]),
        ("ed15", "two keys for one instance_id are accepted", "federation/discovery.py",
         [("        if keys.setdefault(e[\"instance_id\"], e[\"instance_key\"]) != e[\"instance_key\"]:\n", "        if False:\n")]),
        ("ed16", "the public form keeps every endpoint", "federation/discovery.py",
         [("    return [e for e in endpoints if is_public_endpoint(e)]\n", "    return list(endpoints)\n")]),
        ("ed17", "the public form keeps an endpoint at an address literal", "federation/discovery.py",
         [("    return ep[\"tls\"][\"mode\"] == \"public_ca\" and not is_address_literal(host_of(ep[\"origin\"]))\n",
           "    return ep[\"tls\"][\"mode\"] == \"public_ca\"\n")]),
        ("ed18", "the public form keeps a pinned endpoint at a name", "federation/discovery.py",
         [("    return ep[\"tls\"][\"mode\"] == \"public_ca\" and not is_address_literal(host_of(ep[\"origin\"]))\n",
           "    return not is_address_literal(host_of(ep[\"origin\"]))\n")]),
        ("ed19", "a name whose last label is digits is not an address literal", "federation/discovery.py",
         [("        return host.rsplit(\".\", 1)[-1].isdigit()\n", "        return False\n")]),
        ("ed20", "an empty public form is accepted", "federation/discovery.py",
         [("        if not public:\n", "        if False:\n")]),
        ("ed21", "the catalogue is served in the full form whatever is asked", "federation/discovery.py",
         [("        return self._docs[form]\n", "        return self._docs[\"full\"]\n")]),
        ("ed22", "a validity over 30 days is accepted", "federation/discovery.py",
         [("    if not issued < expires <= issued + MAX_VALIDITY_S:\n", "    if not issued < expires:\n")]),
        ("ed23", "the signed text is not RFC 8785 order (UTF-16 code units)", "federation/discovery.py",
         [("for k in sorted(v, key=_utf16_units))", "for k in sorted(v))")]),
        ("ed24", "the signature text is padded base64url", "federation/discovery.py",
         [("    return base64.urlsafe_b64encode(raw).rstrip(b\"=\").decode(\"ascii\")\n",
           "    return base64.urlsafe_b64encode(raw).decode(\"ascii\")\n")]),
        ("ed25", "the catalogue is signed with the signature field inside", "federation/discovery.py",
         [("        return {**doc, \"signature\": b64u(root.sign_catalogue(jcs(doc)))}",
           "        return {**doc, \"signature\": b64u(root.sign_catalogue(jcs({**doc, \"signature\": \"\"})))}")]),
        ("ed26", "an identity answer carries another nonce than asked", "federation/discovery.py",
         [("               \"host\": host, \"nonce\": nonce, \"authz_age_s\"", "               \"host\": host, \"nonce\": nonce[::-1], \"authz_age_s\"")]),
        ("ed27", "an identity answer is signed over another id_scope than it names", "federation/discovery.py",
         [("\"catalogue_version\": self.version}\n        return {**doc, \"signature\": b64u(self._instance.sign(jcs(doc)))}",
           "\"catalogue_version\": self.version}\n        return {**doc, \"signature\": b64u(self._instance.sign(jcs({**doc, \"id_scope\": \"deployment\"})))}")]),
        ("ed28", "the root key signs a text that is not a JSON object", "federation/authority.py",
         [("        if not isinstance(message, bytes) or not message.startswith(b\"{\"):\n", "        if not isinstance(message, bytes):\n")]),
        ("ed29", "the catalogue route skips the service token", "federation/discovery_http.py",
         [("    async def catalogue(request: Request) -> JSONResponse:\n        if not token_ok(request.headers.get(\"authorization\")):\n",
           "    async def catalogue(request: Request) -> JSONResponse:\n        if False:\n")]),
        ("ed30", "the identity route skips the service token", "federation/discovery_http.py",
         [("    async def identity(request: Request) -> JSONResponse:\n        if not token_ok(request.headers.get(\"authorization\")):\n",
           "    async def identity(request: Request) -> JSONResponse:\n        if False:\n")]),
        ("ed31", "a host this instance does not serve is answered 200", "federation/discovery_http.py",
         [("        if doc is None:\n", "        if False:\n")]),
        ("ed32", "the identity request may carry other members", "federation/discovery_http.py",
         [("    if not isinstance(b, dict) or set(b) != {\"nonce\", \"host\"}:\n", "    if not isinstance(b, dict):\n")]),
        ("ed33", "the catalogue request accepts any form", "federation/discovery_http.py",
         [("set(b) != {\"form\"} or b[\"form\"] not in FORMS", "set(b) != {\"form\"}")]),
        ("ed34", "the start does not build the discovery service", "app.py",
         [("    if discovery is None:\n        discovery = build_discovery(core)\n", "")]),
        ("ed36", "a core with no discovery answers the catalogue route 200 instead of 404 not_found", "federation/discovery_http.py",
         [("        if discovery is None:\n            return json_answer(404, NOT_FOUND)\n        form =",
           "        if discovery is None:\n            return json_answer(200, {})\n        form =")]),
        ("ed37", "a core with no discovery answers the identity route with another code", "federation/discovery_http.py",
         [("        if discovery is None:\n            return json_answer(404, NOT_FOUND)\n        asked =",
           "        if discovery is None:\n            return json_answer(404, {\"code\": \"unavailable\", \"retryable\": False})\n        asked =")]),
        ("ed38", "a core with no discovery answers the catalogue route before the service token", "federation/discovery_http.py",
         [("    async def catalogue(request: Request) -> JSONResponse:\n        if not token_ok(request.headers.get(\"authorization\")):\n            return json_answer(401, {\"code\": \"service_unauthorized\"})\n        if discovery is None:\n            return json_answer(404, NOT_FOUND)\n",
           "    async def catalogue(request: Request) -> JSONResponse:\n        if discovery is None:\n            return json_answer(404, NOT_FOUND)\n        if not token_ok(request.headers.get(\"authorization\")):\n            return json_answer(401, {\"code\": \"service_unauthorized\"})\n")]),
        ("ed39", "the discovery routes are left out when discovery is not configured", "app.py",
         [("    if identity is not None:  # always routes", "    if identity is not None and discovery is not None:  # always routes")]),
        ("ed35", "[endpoints] does not need [deployment]", "config.py",
         [("    if deployment is None:\n        raise ConfigError(\"[endpoints] needs [deployment]", "    if False:\n        raise ConfigError(\"[endpoints] needs [deployment]")]),
    ]],
    # ---- endpoint discovery, the session exchange (Issue #177, slice 2): its own tests only ----
    *[(mid, desc, f, edits, EXCH_TESTS) for mid, desc, f, edits in [
        ('xg1', 'a grant of another Deployment is not refused', 'federation/discovery.py',
         [('if grant["deployment_id"] != self.deployment_id:',
           'if False:')]),
        ('xg2', "an unknown issuer is checked against this instance's own key", 'federation/discovery.py',
         [('key = self._keys.get(grant["iss"])\n',
           'key = self._keys.get(grant["iss"], self._keys[self.instance_id])\n')]),
        ('xg3', 'the signature is not verified', 'federation/discovery.py',
         [('            Ed25519PublicKey.from_public_bytes(key).verify(\n                sig, jcs({k: v for k, v in grant.items() if k != "signature"}))\n',
           '            pass\n')]),
        ('xg4', "the signature is verified under this instance's key, not the issuer's", 'federation/discovery.py',
         [('            Ed25519PublicKey.from_public_bytes(key).verify(',
           '            Ed25519PublicKey.from_public_bytes(self._keys[self.instance_id]).verify(')]),
        ('xg5', 'a grant for another audience is accepted', 'federation/discovery.py',
         [('if grant["aud"] != self.instance_id:',
           'if False:')]),
        ('xg6', 'the clock skew is 500 seconds', 'federation/discovery.py',
         [('GRANT_SKEW_S = 5 ',
           'GRANT_SKEW_S = 500 ')]),
        ('xg7', 'the skew is allowed one second more', 'federation/discovery.py',
         [('if now > exp + GRANT_SKEW_S or',
           'if now > exp + GRANT_SKEW_S + 1 or')]),
        ('xg8', 'an expired grant is accepted', 'federation/discovery.py',
         [('if now > exp + GRANT_SKEW_S or',
           'if False or')]),
        ('xg9', 'a grant that lives longer than its 60 seconds is accepted', 'federation/discovery.py',
         [(' or exp > now + GRANT_TTL_S + GRANT_SKEW_S or',
           ' or')]),
        ('xg10', 'a grant whose source session has ended is accepted', 'federation/discovery.py',
         [(' or grant["session_exp"] <= now:',
           ':')]),
        ('xg11', 'the jti is 32 bits', 'federation/discovery.py',
         [('JTI_BYTES = 24 ',
           'JTI_BYTES = 4 ')]),
        ('xg12', 'a grant lives ten minutes', 'federation/discovery.py',
         [('"exp": now + GRANT_TTL_S,',
           '"exp": now + 600,')]),
        ('xg13', 'a grant for an instance outside the catalogue is issued', 'federation/discovery.py',
         [(' or audience not in self._keys:',
           ':')]),
        ('xg14', "the grant carries a 30 day session_exp, not its session's end", 'federation/discovery.py',
         [('"session_exp": session_exp, "deployment_id"',
           '"session_exp": now + 30 * 86400, "deployment_id"')]),
        ('xg15', 'an instance with no peers can be stale', 'federation/discovery.py',
         [('if not self.has_peers or self.convergence is None:',
           'if self.convergence is None:')]),
        ('xg16', 'exactly an hour without convergence is stale', 'federation/discovery.py',
         [('return at is None or now - at > STALE_AFTER_S',
           'return at is None or now - at >= STALE_AFTER_S')]),
        ('xg17', 'an instance that never converged is not stale', 'federation/discovery.py',
         [('return at is None or now - at > STALE_AFTER_S',
           'return at is not None and now - at > STALE_AFTER_S')]),
        ('xg18', 'a stale instance issues a grant', 'federation/discovery.py',
         [('        if self.stale(now):\n            raise GrantRefused("authorization_stale")\n',
           '')]),
        ('xg19', 'a boolean is an integer time in a grant', 'federation/discovery.py',
         [('if type(g[k]) is not int:',
           'if not isinstance(g[k], int):')]),
        ('xg20', 'a grant with an extra member is well formed', 'federation/discovery.py',
         [('set(g) != GRANT_MEMBERS:',
           'not set(g) >= GRANT_MEMBERS:')]),
        ('xg21', 'a grant seen before is accepted again', 'identity/store.py',
         [('    if conn.execute("SELECT 1 FROM identity_grants_seen WHERE issuer = ? AND jti = ?", (issuer, jti)).fetchone():\n        return ("grant_replayed",)\n',
           '')]),
        ('xg22', 'the replay record ignores the issuer', 'identity/store.py',
         [('"SELECT 1 FROM identity_grants_seen WHERE issuer = ? AND jti = ?", (issuer, jti)',
           '"SELECT 1 FROM identity_grants_seen WHERE jti = ? AND ? IS NOT NULL", (jti, "x")')]),
        ('xg23', 'an accepted grant is not recorded', 'identity/store.py',
         [('    conn.execute("INSERT INTO identity_grants_seen (issuer, jti, expires_at) VALUES (?, ?, ?)",\n                 (issuer, jti, grant_exp + skew_s))\n',
           '')]),
        ('xg24', 'a grant is recorded only until exp, not exp plus the skew', 'identity/store.py',
         [('(issuer, jti, grant_exp + skew_s))',
           '(issuer, jti, grant_exp))')]),
        ('xg25', 'the sweep drops a record on the last second its grant can be accepted', 'identity/store.py',
         [('DELETE FROM identity_grants_seen WHERE expires_at < ?',
           'DELETE FROM identity_grants_seen WHERE expires_at <= ?')]),
        ('xg26', 'the sweep never drops a replay record', 'identity/store.py',
         [('    conn.execute("DELETE FROM identity_grants_seen WHERE expires_at < ?", (now,))',
           '    pass; (now,)')]),
        ('xg27', 'a user who does not exist here is given a session', 'identity/store.py',
         [('    if active_account(conn, user_id) is None:\n        return ("user_not_authorized",)\n',
           '')]),
        ('xg28', 'a stale instance accepts a grant', 'identity/store.py',
         [('    if stale:\n        return ("authorization_stale",)\n',
           '')]),
        ('xg29', 'an exchanged session has no 12 hour limit', 'identity/store.py',
         [('expires_at=min(session_exp, now + max_s), exchanged=True',
           'expires_at=session_exp, exchanged=True')]),
        ('xg30', 'an exchanged session ignores the end of the session it came from', 'identity/store.py',
         [('expires_at=min(session_exp, now + max_s), exchanged=True',
           'expires_at=now + max_s, exchanged=True')]),
        ('xg31', 'an exchanged session is not marked', 'identity/store.py',
         [('expires_at=min(session_exp, now + max_s), exchanged=True',
           'expires_at=min(session_exp, now + max_s), exchanged=False')]),
        ('xg32', 'the lookup does not say a session is exchanged', 'identity/service.py',
         [('        if view.exchanged:\n            caller["exchanged"] = True\n',
           '')]),
        ('xg33', 'a write on an exchanged session is never denied for staleness', 'identity/service.py',
         [('if body["purpose"] == "write" and view.exchanged and self.stale_check is not None and self.stale_check(now):',
           'if False:')]),
        ('xg34', 'every session is denied while stale, not only an exchanged one', 'identity/service.py',
         [('and view.exchanged and self.stale_check is not None',
           'and self.stale_check is not None')]),
        ('xg35', 'a read on an exchanged session is denied while stale', 'identity/service.py',
         [('if body["purpose"] == "write" and view.exchanged and self.stale_check',
           'if view.exchanged and self.stale_check')]),
        ('xg36', 'the Origin rule is not applied to an exchange', 'endpoint_exchange.py',
         [('if not origin_listed(body["origin"], identity.cfg.origins):',
           'if False:')]),
        ('xg37', 'an exchange with no Origin is allowed', 'endpoint_exchange.py',
         [('    if origin is None:\n        return False\n',
           '    if origin is None:\n        return True\n')]),
        ('xg38', 'the Origin is matched by prefix', 'endpoint_exchange.py',
         [('return (origin[:-1] if origin.endswith("/") else origin) in allow',
           'return any(origin.startswith(a) for a in allow)')]),
        ('xg39', 'staleness is not passed to the accept', 'endpoint_exchange.py',
         [('grant["session_exp"], federation_api.EXCHANGED_MAX_S, discovery.stale(now))',
           'grant["session_exp"], federation_api.EXCHANGED_MAX_S, False)')]),
        ('xg40', 'the replay record is kept without the skew', 'endpoint_exchange.py',
         [('federation_api.GRANT_SKEW_S, grant["user"]',
           '0, grant["user"]')]),
        ('xg41', "a grant carries a month, not the end of the caller's session", 'endpoint_exchange.py',
         [('end = await identity.session_end(allowed.account_id, body["caller"]["session_ref"])',
           'end = now + 30 * 86400')]),
        ('xg42', 'an agent token can ask for a grant', 'access.py',
         [('Capability("endpoints.grant", "account", frozenset({"self"}), content=False, served=True, source="core")',
           'Capability("endpoints.grant", "account", frozenset({"self"}), content=False, served=True, source="core", area="devices")')]),
    ]],
    # ---- the broker administration port (Issue #19): the scope of a device's role, the one-writer guard and the
    # ---- password's redaction; its own unit tests only ----
    *[(mid, desc, f, edits, BA_TESTS) for mid, desc, f, edits in [
        ("ba1", "the role publishes on a wildcard device level, not the device's own id", "devices/broker_admin.py",
         [('    pub = [t.replace("<device_id>", topic_id) for t in DEVICE_PUBLISH]',
           '    pub = [t.replace("<device_id>", "+") for t in DEVICE_PUBLISH]')]),
        ("ba2", "the role subscribes on a wildcard device level, not the device's own id", "devices/broker_admin.py",
         [('    sub = [t.replace("<device_id>", topic_id) for t in DEVICE_SUBSCRIBE]',
           '    sub = [t.replace("<device_id>", "+") for t in DEVICE_SUBSCRIBE]')]),
        ("ba3", "a subscribed topic is not also receivable", "devices/broker_admin.py",
         [('        acls.append({"acltype": "publishClientReceive", "topic": t})\n', '')]),
        ("ba4", "a device id that is not 32 hex is accepted into the topic patterns", "devices/broker_admin.py",
         [('    if not TOPIC_ID.fullmatch(topic_id):\n        raise BrokerAdminError("bad_device_id"',
           '    if False:\n        raise BrokerAdminError("bad_device_id"')]),
        ("ba5", "the role's grants are deny rules", "devices/broker_admin.py",
         [('    return [{**a, "priority": 0, "allow": True} for a in acls]',
           '    return [{**a, "priority": 0, "allow": False} for a in acls]')]),
        ("ba6", "every device shares one role", "devices/broker_admin.py",
         [('    return ROLE_PREFIX + topic_id', '    return ROLE_PREFIX')]),
        ("ba7", "a create is not checked for the writer setting", "devices/broker_admin.py",
         [('        self._require_writer()\n        _check_login(login)\n        if not isinstance(password',
           '        _check_login(login)\n        if not isinstance(password')]),
        ("ba8", "a delete is not checked for the writer setting", "devices/broker_admin.py",
         [('        self._require_writer()\n        _check_login(login)\n        commands = [{"command": "deleteClient"',
           '        _check_login(login)\n        commands = [{"command": "deleteClient"')]),
        ("ba9", "the writer guard never refuses", "devices/broker_admin.py",
         [('        if not self.writer:\n            raise AdminWriterRefused()',
           '        if False:\n            raise AdminWriterRefused()')]),
        ("ba10", "the writer setting is on unless set off", "config.py",
         [('writer=bool(b.get("writer", False)))', 'writer=bool(b.get("writer", True)))')]),
        ("ba11", "the built port always holds the writer setting", "app.py",
         [('devices_api.DynsecAdmin(transport, writer=cfg.writer)', 'devices_api.DynsecAdmin(transport, writer=True)')]),
        ("ba12", "a command is logged with its password", "devices/broker_admin.py",
         [('    return {k: ("<redacted>" if k == "password" else v) for k, v in command.items()}',
           '    return dict(command)')]),
        ("ba13", "the logging path sends the raw command, not the redacted one", "devices/broker_admin.py",
         [('json.dumps(redact(c), sort_keys=True)', 'json.dumps(c, sort_keys=True)')]),
        ("ba14", "the read-back returns every field the broker sent", "devices/broker_admin.py",
         [('        out = {"login": client.get("username"),', '        out = {**client, "login": client.get("username"),')]),
        ("ba15", "a refusal carries the whole command, password included", "devices/broker_admin.py",
         [('                return f"{c[\'command\']} refused: {r[\'error\']}"', '                return f"{c} refused: {r[\'error\']}"')]),
        ("ba16", "a failed create is not undone", "devices/broker_admin.py",
         [('            self._undo(role, login)\n', '            pass\n')]),
        ("ba17", "a create over an existing client or role is attempted", "devices/broker_admin.py",
         [('        if any("error" not in r for r in found):', '        if False:')]),
        ("ba18", "a device's login is not derived from its node key's first four bytes", "devices/broker_admin.py",
         [('        return "mecon-" + node_key[:8]', '        return "mecon-" + node_key[:7]')]),
        ("ba19", "a response for another command is accepted", "devices/broker_admin.py",
         [('            if r.get("command") != c["command"] or r.get("correlationData") != token:',
           '            if False:')]),
        ("ba23", "the read-back before the orphan delete takes a login held for another role as present", "devices/broker_admin.py",
         [('                if role_name(device_uid) in held["roles"]:\n                    return "present"',
           '                if True:\n                    return "present"')]),
        ("ba22", "every getClient error reads as a missing client", "devices/broker_admin.py",
         [('            if got_client["error"] == CLIENT_NOT_FOUND:\n                return None',
           '            if got_client["error"] == CLIENT_NOT_FOUND or True:\n                return None')]),
        ("ba21", "the repair deletes an orphan role without reading the client back first", "devices/broker_admin.py",
         [('            held = self.admin.get_device(device_uid, login)\n            if held is not None:\n                if role_name(device_uid) in held["roles"]:\n                    return "present"',
           '            held = None\n            if held is not None:\n                if role_name(device_uid) in held["roles"]:\n                    return "present"')]),
        ("ba20", "a broker target is named for an enrolment that did not complete", "devices/enrolment.py",
         [(' or answer.get("state") != "completed" \\\n                or answer.get("device_id") is None:',
           ' \\\n                or answer.get("device_id") is None:')]),
    ]],
    # ---- broker administration of enrolled devices (Issue #196): the repair's refusals, the one ensure step, the
    # ---- sweep's scope ----
    *[(mid, desc, f, edits, BO_TESTS) for mid, desc, f, edits in [
        ("bo1", "a revoked device is accepted for a broker client", "devices/broker_ops.py",
         [('        if lifecycle != "active":\n            raise DevicesRefused("device_revoked")',
           '        if False:\n            raise DevicesRefused("device_revoked")')]),
        ("bo2", "an unknown device is accepted", "devices/broker_ops.py",
         [('        if row is None:\n            raise DevicesRefused("not_found")',
           '        if False:\n            raise DevicesRefused("not_found")')]),
        ("bo3", "a node key prefix another device holds is accepted", "devices/broker_ops.py",
         [('        if other is not None:\n            raise DevicesRefused("client_id_collision"',
           '        if False:\n            raise DevicesRefused("client_id_collision"')]),
        ("bo4", "a login held on the broker with another role is treated as present", "devices/broker_admin.py",
         [('        if held is not None:\n            if role_name(device_uid) in held["roles"]:',
           '        if held is not None:\n            if True:')]),
        ("bo5", "a second run creates again: the present branch is removed", "devices/broker_admin.py",
         [('        if held is not None:\n            if role_name', '        if False:\n            if role_name')]),
        ("bo6", "the sweep counts revoked devices too", "devices/store.py",
         [('"WHERE d.lifecycle = \'active\' AND NOT EXISTS (SELECT 1 FROM devices_broker_logins b "',
           '"WHERE NOT EXISTS (SELECT 1 FROM devices_broker_logins b "')]),
        ("bo7", "a missing client is created with no password source", "devices/broker_admin.py",
         [('        if self.password_for is None:\n            raise BrokerAdminError("no_password_source"',
           '        if False:\n            raise BrokerAdminError("no_password_source"')]),
        ("bo8", "a device that was never enrolled is accepted", "devices/broker_ops.py",
         [('        if uid is None:\n            raise DevicesRefused("not_enrolled")',
           '        if False:\n            raise DevicesRefused("not_enrolled")')]),
        ("bo9", "the sweep counts a login that is not in state created", "devices/store.py",
         [('"WHERE b.device_id = d.device_id AND b.state = \'created\')', '"WHERE b.device_id = d.device_id)')]),
        ("bo10", "a no-op run writes an audit entry", "devices/broker_ops.py",
         [('        if result == "created":\n            audit(', '        if True:\n            audit(')]),
        ("bo11", "the repaired login is not recorded", "devices/broker_ops.py",
         [('        record_broker_login(c, device_id, login, "created", now)\n', '        pass\n')]),
        ("bo12", "an orphan role is not deleted before the second create", "devices/broker_admin.py",
         [('                self.admin.delete_device(device_uid, login)\n            except', '                pass\n            except')]),
        ("bo13", "a confirmed enrolment does not record the login", "devices/http.py",
         [('        await identity.write(lambda c: store.record_broker_login(c, device_id, login, "created", now))',
           '        pass')]),
    ]],
]


# One suite run's limit in seconds. MUTATION_TIMEOUT_S raises it where the runner is slow (a shared runner under load);
# 300 is the floor, so the variable can never lower it.
RUN_TIMEOUT_S = max(300, int(os.environ.get("MUTATION_TIMEOUT_S") or 0))


def base_targets(own=None):
    """The test selection a mutant has without the coverage map: MUTATION_TESTS (test files to run instead of the whole
    suite, space-separated, for a targeted run); a mutant's own test files (its fifth member) win over it."""
    return list(own) if own else os.environ.get("MUTATION_TESTS", "").split()


def run_tests(own=None, tests=None):
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    try:
        targets = list(tests) if tests else base_targets(own)
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", *targets],
                           cwd=ROOT, capture_output=True, text=True, env=env, timeout=RUN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return 124, "FAILED (timeout: the suite hung under this mutant)"
    return p.returncode, p.stdout + p.stderr


def mutant_tests(m, cmap, own):
    """(node ids to run, None) for a mutant from the coverage map, or (None, why it keeps its old selection)."""
    default_file = m[2]
    locations = []
    for e in m[3]:
        f = e[2] if len(e) > 2 else default_file
        text = (SRC / f).read_text("utf-8")
        if text.count(e[0]) != 1:
            return None, f"fallback: the text to replace is not found once in {f}"
        first, last = mutation_cov.locate(text, e[0])
        locations.append((mutation_cov.rel_key(f), first, last))
    tests, note = mutation_cov.select_tests(cmap, locations)
    if tests is not None and own:  # a mutant with its own test files keeps to them: the mapped tests inside them
        tests = [t for t in tests if t.split("::")[0] in own]
        if not tests:
            return None, "fallback: no mapped test is in the mutant's own test files"
    return tests, note


def main(argv):
    if hasattr(sys.stdout, "reconfigure"):  # a test may pass a StringIO
        sys.stdout.reconfigure(line_buffering=True)  # each mutant's line as it ends: a job killed at its time limit keeps its log
    argv, all_tests = mutation_cov.all_tests_wanted(argv)
    count_only = "--count" in argv
    wanted = set(a for a in argv if a != "--count")
    unknown = wanted - {m[0] for m in MUTANTS}
    if unknown:
        print(f"unknown mutant ids: {sorted(unknown)}")
        return 2
    todo = mutation_select.select([m for m in MUTANTS if not wanted or m[0] in wanted], spans, ALWAYS, narrow=NARROW)
    if count_only:
        mutation_select.report_count(len(todo))
        return 0
    shard = os.environ.get("MUTATION_SHARD", "")  # "i/n": run every n-th selected mutant from the i-th (CI splits the run)
    if shard:
        todo, err = mutation_select.shard_of(todo, shard)
        if err:
            print(f"{err}, not {shard!r}")
            return 2
        print(f"shard {shard}: {len(todo)} mutants")
    if not todo:
        print("no mutant selected for this run: nothing to try, no control run")
        return 0
    survived = []
    with tempfile.TemporaryDirectory() as tmp:
        cmap = None
        if all_tests:
            rc, out = run_tests()
        else:  # the control run is the same suite run, under the plugin that records which tests reach which lines
            rc, out, cmap, why = mutation_cov.control_run(ROOT, SRC, base_targets(), RUN_TIMEOUT_S, tmp)
            if cmap is None and rc == 0:
                print(f"fallback: every mutant keeps its old test selection ({why})")
        if rc != 0:
            print("control run FAILED; no mutant was tried\n" + out[-3000:])
            return 1
        print("control run passed" + ("" if all_tests else f"; coverage map of {len(cmap or {})} source files"))
        for m in todo:
            mid, desc, default_file, edits = m[:4]
            own = m[4] if len(m) > 4 else None
            files = sorted({e[2] if len(e) > 2 else default_file for e in edits})
            backups = {}
            tests, note = (None, None) if all_tests else mutant_tests(m, cmap, own)  # read before any edit is made
            if note:
                print(f"{mid}: {note}")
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
                t0 = time.monotonic()
                rc, out = run_tests(own, tests)
                killed, how, rc = mutation_cov.settle(tests is not None, rc, lambda: run_tests(own)[0])
                took = time.monotonic() - t0
            finally:
                for f, b in backups.items():
                    shutil.copy2(b, SRC / f)
                    if not filecmp.cmp(SRC / f, b, shallow=False):
                        raise SystemExit(f"{mid}: {f} was not restored")
            if not killed:
                survived.append(mid)
                print(f"SURVIVED {mid}: {desc} [{mutation_cov.describe(tests)}; {took:.1f}s]")
            elif how:
                print(f"killed   {mid}: {desc} (on re-run: {len(tests)} tests did not reach it) [{took:.1f}s]")
                print(f"{mid}: map gap, the narrowed tests that missed the kill: {' '.join(tests)}")
            else:
                print(f"killed   {mid}: {desc} [{mutation_cov.describe(tests)}; {took:.1f}s]")
    if survived:
        print(f"{len(survived)} mutant(s) survived: {' '.join(survived)}")
        return 1
    print("every mutant was killed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
