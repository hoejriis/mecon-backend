#!/usr/bin/env python3
"""Mutation check for the jobs module (contracts/job-lifecycle/v1): its send-safety rules (an attempt's bytes signed
once and re-delivered only as a transport retry, never after an answer that may mean it ran; one new attempt, only after
a replay to one delivery), the ``unknown`` outcome (the abandon deadline, a lost job, a device-reported unknown: never
``failed``, never sent again), late and forged answers (ignored and counted, a terminal job never moves), the lease
(void after a restart, a lapsed lease delivers nothing), cancel ordering, the authority re-check before every
delivery and signing and the caller-scoped reads, idempotency, expiry, and the schema's own guards.

Each mutant breaks one rule in the source; the tests must then fail. A control run of the unmutated tree comes first
and must pass. Each edit must match its text exactly once; the file is compared with its backup to prove the edit
changed it, and restored afterwards (and compared again) whatever happens.
Run from core/:   python3 scripts/mutation-jobs.py [mutant ids...]
MUTATION_TESTS="tests/a.py tests/b.py" runs those test files instead of the jobs tests.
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
TESTS = ["tests/test_jobs_lifecycle_cases.py"]
S, D, G = "jobs/store.py", "jobs/dispatch.py", "jobs/migrations.py"

MUTANTS = [
    # ---- send safety: an attempt is delivered at most once (one run per job number, identical bytes) ----
    ("d1", "re-delivery is allowed after an answer opened the job or may mean it ran", S,
     [('        if j.state == "dispatched" and not cur["read_only"] \\\n                and self.now',
       '        if True \\\n                and self.now')]),
    ("d2", "re-delivery is allowed after a duplicate", S,
     [('            a["read_only"] = True\n            j.read_wanted = True\n        elif kind == "replay":',
       '            j.read_wanted = True\n        elif kind == "replay":')]),
    ("d3", "re-delivery ignores the 60 s cadence", S,
     [('>= self.cfg.redeliver_s:', '>= 0:')]),
    ("d4", "a re-delivery signs new bytes", S,
     [('            self.send_attempt(j, cur)\n', '            cur = self.make_attempt(j)\n            self.send_attempt(j, cur)\n')]),
    ("d5", "a replay to an attempt delivered twice makes a new attempt", S,
     [('            if a["deliveries"] == 1 and not j.replay_retried:', '            if not j.replay_retried:')]),
    ("d6", "a second replay makes another new attempt", S,
     [('            if a["deliveries"] == 1 and not j.replay_retried:', '            if a["deliveries"] == 1:')]),
    ("d7", "a message.get that found nothing allows the message to be delivered again", S,
     [('            a["answered_at"] = self.now\n            a["read_only"] = True\n            return {"outcome": "applied"}',
       '            a["answered_at"] = self.now\n            return {"outcome": "applied"}')]),
    ("d8", "the new attempt is not numbered above the device's mark", S,
     [('                self.raise_number(j.device, r["mark"])\n', '')]),
    # ---- an uncertain outcome stays unknown, never failed, never sent again ----
    ("u1", "the abandon deadline ends a job failed", S,
     [('self.set_state(j, "unknown", "abandon_deadline")', 'self.set_state(j, "failed", "device_final")')]),
    ("u2", "an unanswered job is never abandoned (kept open, re-sent)", S,
     [('            elif not undelivered and self.now >= cur["signed_at"] + self.cfg.abandon_s:',
       '            elif False:')]),
    ("u3", "the abandon deadline counts from the latest answer, not the signing", S,
     [('self.now >= cur["signed_at"] + self.cfg.abandon_s',
       'self.now >= max(cur["signed_at"], cur["answered_at"] or 0) + self.cfg.abandon_s')]),
    ("u4", "unknown-job ends the job failed", S,
     [('self.set_state(j, "unknown", "device_lost_job")', 'self.set_state(j, "failed", "device_final", "failed")')]),
    ("u5", "a device-reported unknown ends the job failed", S,
     [('self.set_state(j, "unknown", "device_reported_unknown", "unknown")',
       'self.set_state(j, "failed", "device_final", "unknown")')]),
    ("u6", "a terminal job can be claimed again", S,
     [('        if j.state in TERMINAL:\n            return {"outcome": "not_claimable"}',
       '        if False:\n            return {"outcome": "not_claimable"}')]),
    # ---- late and forged answers ----
    ("l1", "a late answer is applied to a terminal job", S,
     [('        if kind is None or j.state in TERMINAL or a["nothing_ran"]', '        if kind is None or a["nothing_ran"]'),
      ('        if to not in TRANSITIONS.get(j.state, ()):\n            raise', '        if False:\n            raise'),
      ('WHEN OLD.state IN ({_TERMINAL})\n AND', 'WHEN 0\n AND', G),
      ("WHEN NEW.state IS NOT OLD.state AND (OLD.state", "WHEN 0 AND (OLD.state", G)]),
    ("l2", "an answer to a replaced attempt is applied", S,
     [(' or a["nothing_ran"] or a is not j.attempts[-1]:', ':')]),
    ("l3", "a result signed by another device correlates", D,
     [('    return (isinstance(signed_by, str) and signed_by == device and result.get', '    return (result.get')]),
    ("l4", "a result's job number is not checked", D,
     [('request_id") == request_id\n            and _same_number(result.get("job_number"), job_number))',
       'request_id") == request_id)')]),
    ("l5", "a malformed answer is applied", S,
     [('        if kind is None or j.state in TERMINAL', '        if j.state in TERMINAL'),
      ('        kind = dispatch.classify(r, j.command)\n', '        kind = dispatch.classify(r, j.command) or "open"\n')]),
    ("l6", "a cancelled state the caller did not ask for is applied", S,
     [('(kind == "cancelled" and j.cancel_requested_at is None)', '(False)')]),
    ("l7", "busy, replay, duplicate or job-open act on a running job", S,
     [('or (kind in _READ_ONCE_KINDS and j.state != "dispatched")', 'or False')]),
    # ---- the lease and the restart ----
    ("r1", "a lease survives a restart (claim held by a gone worker)", S,
     [('        if j.claimed_by is not None and j.claimed_by != worker and j.lease_boot == self.s.boot \\\n',
       '        if j.claimed_by is not None and j.claimed_by != worker \\\n')]),
    ("r2", "a lease from before a restart still delivers", S,
     [('        return (j.claimed_by == worker and j.lease_boot == self.s.boot and j.lease_until is not None',
       '        return (j.claimed_by == worker and j.lease_until is not None')]),
    ("r3", "opening the store is not a new boot", S,
     [('            self.boot = _bump(conn, "boot")',
       '            self.boot = conn.execute("SELECT value FROM jobs_counters WHERE name = \'boot\'").fetchone()[0]')]),
    ("r4", "a lapsed lease still delivers", S,
     [('                and j.lease_until > self.now)\n', '                )\n')]),
    ("r5", "a delivery needs no lease", S,
     [('        if not self.has_lease(j, worker):\n            return {"outcome": "not_leased"}\n        if j.halted:',
       '        if j.halted:')]),
    # ---- cancel ordering ----
    ("c1", "a cancel after delivery is treated as nothing ran (cancelled at once)", S,
     [('        if j.state == "accepted" or j.need_attempt:\n            self.set_state(j, "cancelled"',
       '        if True:\n            self.set_state(j, "cancelled"')]),
    ("c2", "a job.cancel is sent before the device acknowledged the job", S,
     [('                and answer is not None and answer["status"] == "ok"\n                and dispatch.cancellable(j.command["op"], answer["state"])',
       '                and True')]),
    ("c3", "a job.cancel is sent while another request to the device is open", S,
     [(' and not self.other_open(j)):', '):')]),
    ("c4", "a second cancel is accepted", S,
     [('        if j.state in TERMINAL or j.cancel_requested_at is not None:\n            return error("conflict")',
       '        if j.state in TERMINAL:\n            return error("conflict")')]),
    ("c5", "a cancel goes out behind the status read", S,
     [('            return self.send_control(j, cur, "job.cancel")\n', '            pass\n')]),
    # ---- authority, re-checked, and caller-scoped reads ----
    ("a1", "the authority is not checked before a delivery", S,
     [('        if not self.authority_ok(j):\n            if first:', '        if False:\n            if first:')]),
    ("a2", "the authority is not checked at signing", S,
     [('        if not self.authority_ok(j):\n            self.set_state(j, "refused", "authority")\n'
       '            return {"outcome": "refused"}\n        return {"outcome": "signed"',
       '        if False:\n            self.set_state(j, "refused", "authority")\n'
       '            return {"outcome": "refused"}\n        return {"outcome": "signed"')]),
    ("a3", "the authority is not checked at create", S,
     [('        if role is None or not self.s.authority.allowed(caller, device):', '        if role is None:')]),
    ("a4", "a halted re-delivery starts again when the authority returns", S,
     [('        if j.halted:\n            return {"outcome": "halted"}', '        if False:\n            return {"outcome": "halted"}')]),
    ("a5", "an event keeps its data after the device left the caller's reach", S,
     [('"data": data if self.authority_ok(j) else None', '"data": data')]),
    ("a6", "a job is read by someone other than its creator", S,
     [('        if j is None or j.caller != caller:\n            return error("not_found")\n        return {"outcome": "read"',
       '        if j is None:\n            return error("not_found")\n        return {"outcome": "read"')]),
    ("a7", "a list holds other callers' jobs", S,
     [('"SELECT seq FROM jobs_jobs WHERE caller = ? ORDER BY seq"', '"SELECT seq FROM jobs_jobs WHERE caller = ? OR 1 ORDER BY seq"')]),
    ("a8", "a job is cancelled by someone other than its creator", S,
     [('        if j is None or j.caller != caller:\n            return error("not_found")\n        if j.state in TERMINAL',
       '        if j is None:\n            return error("not_found")\n        if j.state in TERMINAL')]),
    ("a9", "a command is checked against the device before the authority (an existence oracle)", S,
     [('        role = self.s.authority.role(device)\n        if role is None',
       '        role = self.s.authority.role(device)\n'
       '        if dispatch.validate_command(command, role, "caller") is not None:\n'
       '            return error("invalid")\n        if role is None')]),
    # ---- idempotency and expiry ----
    ("i1", "a conflicting reuse of a key is replayed", S,
     [('if prior[1] == normal else error("conflict")', 'if True else error("conflict")')]),
    ("i2", "the key is not per caller", S,
     [('"SELECT seq, request_body FROM jobs_jobs WHERE caller = ? AND idempotency_key = ?"',
       '"SELECT seq, request_body FROM jobs_jobs WHERE (caller = ? OR 1) AND idempotency_key = ?"')]),
    ("e1", "expiry ends a dispatched job", S,
     [('            undelivered = j.need_attempt or cur is None or cur["deliveries"] == 0',
       '            undelivered = True')]),
    ("e2", "a job never delivered does not expire", S,
     [('            if undelivered and self.now >= j.expires_at:', '            if False:')]),
    # ---- the schema's own guards ----
    ("s1", "an attempt's bytes can be changed", G,
     [("WHEN NEW.bytes IS NOT OLD.bytes OR NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number\n  OR NEW.job_seq",
       "WHEN NEW.request_seq IS NOT OLD.request_seq OR NEW.job_number IS NOT OLD.job_number\n  OR NEW.job_seq")]),
    ("s2", "an attempt's delivery count can go down", G,
     [("  OR NEW.deliveries < OLD.deliveries OR", "  OR")]),
    ("s3", "job numbers of a device need not increase", G,
     [("WHEN NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)\n  OR",
       "WHEN 0 AND NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)\n  AND")]),
    ("s4", "the schema lets a job move outside the transition table", G,
     [("WHEN NEW.state IS NOT OLD.state AND (OLD.state", "WHEN 0 AND (OLD.state")]),
    ("s5", "the schema lets a terminal job change", G,
     [("WHEN OLD.state IN ({_TERMINAL})\n AND", "WHEN 0\n AND")]),
]


def run_tests():
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    targets = os.environ.get("MUTATION_TESTS", "").split() or TESTS
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", *targets],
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
    survived, tried = [], 0
    with tempfile.TemporaryDirectory() as tmp:
        for mid, desc, default_file, edits in MUTANTS:
            if wanted and mid not in wanted:
                continue
            files = sorted({e[2] if len(e) > 2 else default_file for e in edits})
            backups = {}
            try:
                for f in files:
                    b = pathlib.Path(tmp) / f"{mid}-{f.replace('/', '_')}"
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
            tried += 1
            if rc == 0:
                survived.append(mid)
                print(f"SURVIVED {mid}: {desc}")
            else:
                print(f"killed   {mid}: {desc}")
    if survived:
        print(f"{len(survived)} of {tried} mutant(s) survived: {' '.join(survived)}")
        return 1
    print(f"every mutant was killed ({tried} of {tried})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
