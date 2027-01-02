#!/usr/bin/env python3
"""Mutation check for the jobs module (contracts/job-lifecycle/v1): its send-safety rules (an attempt's bytes signed
once and re-delivered only as a transport retry, never after an answer that may mean it ran; one new attempt, only after
a replay to one delivery), the ``unknown`` outcome (the abandon deadline, a lost job, a device-reported unknown: never
``failed``, never sent again), late and forged answers (ignored and counted, a terminal job never moves), the lease
(void after a restart, a lapsed lease delivers nothing), cancel ordering, the authority re-check before every
delivery and signing and the caller-scoped reads, idempotency, expiry, and the schema's own guards. And the routes of
contracts/device-dispatch/v1 (section 7): no second route while a delivery is open, relay answers never device results,
identical bytes on a route change, eligibility per delivery (fleet, state, online, relay role, the target itself, the
Reader's account and node key), the named gateway never replaced, relay ops only, the relay wait and the hourly budget,
deadlines and the ineligible settlement, correlation, the origin profile, and the store's routed deliveries. And the
ports read from the devices module: who has a right, the blocked flag, the fleet read live at every delivery, a
revoked or offline gateway, and the presence rule. And the broker transport of the ``direct`` route
(contracts/broker/v1): a retained status never a sighting, acceptance never a device answer, a publish never retained,
never published again by itself, one broker per request (the one the device is online on), a lost broker ending only
its own sightings, the unknown state, duplicates counted once, nothing counted for a device no broker can reach. And a
handover the transport refused before anything was transmitted: settled as never transmitted, only before any
acceptance or answer, never for a publish lost in flight, and handed over again as the identical bytes. And the
device-management operations over the store (``jobs/dm.py``, contracts/device-management/v1): the caller's right on
the device (the resolver's row, and again at the apply), a job read, listed and cancelled only by the caller who made
it, a preview's expiry to the second and its lifetime, a preview used once, the device's revision (a preview stale
after a change, the apply raising it), the confirmation, the key's replay (the first answer, a conflict for another
preview, one caller's own), the order of the apply, a reboot's busy rule, what is cancellable (nothing sent, nothing
to a revoked device), the audit of a cancel and of an expiry, and the schema's guards under the preview, the apply and
the job. And a job through a gateway (``jobs/relay.py``, contracts/device-dispatch/v1 section 7): the stored bytes in one
``rf.request`` per delivery, only through an eligible gateway that can be reached, its answer read only from it and never
as the device's, and nothing sent again that may have been transmitted.
And a reboot's confirmation (``jobs/returns.py``, ``dm-reboot``): only a signed hello from its own device, asked
for after the acknowledgement, with a higher boot counter. Those mutants name their own test files (a fifth member), so
they do not rerun the whole suite.

Each mutant breaks one rule in the source; the tests must then fail. A control run of the unmutated tree comes first
and must pass. Each edit must match its text exactly once; the file is compared with its backup to prove the edit
changed it, and restored afterwards (and compared again) whatever happens.
Run from core/:   python3 scripts/mutation-jobs.py [mutant ids...]
MUTATION_TESTS="tests/a.py tests/b.py" runs those test files instead of the jobs tests.
MUTATION_BASE=<commit> runs only the mutants on lines changed since that commit (see scripts/mutation_select.py); a
change to this script, the tests or the fixtures selects every mutant. --count prints the number selected (and writes
count=<n> to $GITHUB_OUTPUT) without running anything; with nothing selected the run exits 0 at once.
A mutant runs only the tests that reach the lines it edits: the control run records, per test, the source lines it runs
(scripts/mutation_cov.py), and a mutant is tried with those node ids. An edit no test is recorded to reach falls back to
the jobs tests and prints "fallback: no coverage for <file>:<lines>". Every result line names the tests run (their count
and the first few). --all-tests (or MUTATION_ALL_TESTS=1) runs all the jobs tests for every mutant instead.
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
TESTS = ["tests/test_jobs_lifecycle_cases.py", "tests/test_jobs_dispatch_cases.py", "tests/test_jobs_device_ports.py",
         "tests/test_jobs_broker.py", "tests/test_jobs_hold.py", "tests/test_jobs_holdsocket.py",
         "tests/test_jobs_authority_update.py", "tests/test_jobs_hold_delivery.py", "tests/test_jobs_relay.py",
         "tests/test_jobs_returns.py", "tests/test_jobs_authority_delivery.py"]
S, D, G = "jobs/store.py", "jobs/dispatch.py", "jobs/migrations.py"
R, O = "jobs/routes.py", "jobs/origins.py"
P, V = "jobs/device_ports.py", "devices/store.py"
B, W = "jobs/broker.py", "jobs/worker.py"
H = "jobs/hold.py"
L = "jobs/authority_delivery.py"
K, T, TS = "jobs/holdsocket.py", "tokens/api.py", "tokens/store.py"
M, A = "jobs/dm.py", "access.py"
DA = "jobs/dm_args.py"
DM_TESTS = ["tests/test_jobs_dm_routes.py", "tests/test_device_lifecycle.py", "tests/test_device_offers.py",
            "tests/test_device_move.py", "tests/test_device_offer_address.py"]
DA_TESTS = ["tests/test_jobs_dm_args.py"]
SC = "jobs/scrub.py"
SC_TESTS = ["tests/test_jobs_dm_scrub.py"]
OF = "devices/offers.py"
OA = "devices/offer_answers.py"  # the offered account's list and answer
OA_TESTS = ["tests/test_offer_answers.py"]
IS, IT = "identity/service.py", "identity/store.py"
VERIFIER_TESTS = ["tests/test_devices_enrolment.py"]
FED = "federation/authority.py"
RT = "federation/rotation.py"
C = "jobs/catalogue.py"
Y = "jobs/relay.py"
RF_TESTS = ["tests/test_jobs_relay.py"]
RF_PORT = ["tests/test_devices_enrolment.py"]
N = "jobs/returns.py"
RB_TESTS = ["tests/test_jobs_returns.py"]
RB_PORT = ["tests/test_devices_enrolment.py"]
RB_CASES = ["tests/test_devices_enrolment_cases.py"]

sys.path.insert(0, str(ROOT.parent / "scripts"))
import mutation_select  # noqa: E402  (the selection of the mutants a pull request has to run; standard library only)
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import mutation_cov  # noqa: E402  (the tests that reach a mutant's line)

# MUTATION_BASE (a commit) restricts the run to the mutants whose edit lies on a line changed since it (a pull request);
# unset, every mutant runs. A change to any path here selects every mutant: this script, the selection, and what the
# mutants' tests run against (the tests, their helpers and fixtures, the pytest configuration).
ALWAYS = ["core/scripts/mutation-jobs.py",
          "core/scripts/mutation_cov.py",
          "scripts/mutation_select.py",
          "core/tests/",
          "core/pyproject.toml",
          # the contract directories the jobs tests read (Issue #237); the rest of contracts/ concerns no jobs test
          "contracts/device-dispatch/v1/",
          "contracts/job-lifecycle/v1/"]


def spans(m):
    """The (repository path, text to replace) of each edit of a mutant, for the selection."""
    return [(mutation_select.repo_path(SRC / (e[2] if len(e) > 2 else m[2])), e[0]) for e in m[3]]

MUTANTS = [
    # ---- a broker session that ends while its client is stopped is still lost and retried ----
    ("bl1", "a broker link is not retried when paho's thread ends during the stop", "jobs/mqtt.py",
     [("            except AttributeError:  # paho's thread ended", "            except KeyError:  # paho's thread ended")],
     ["tests/test_jobs_broker.py"]),
    # ---- send safety: an attempt is delivered at most once (one run per job number, identical bytes) ----
    ("d1", "re-delivery is allowed after an answer opened the job or may mean it ran", S,
     [('        if j.state == "dispatched" and not cur["read_only"] \\\n                and self.now',
       '        if True \\\n                and self.now')]),
    ("d2", "re-delivery is allowed after a duplicate", S,
     [('            a["read_only"] = True\n            j.read_wanted = True\n        elif kind == "replay":',
       '            j.read_wanted = True\n        elif kind == "replay":')]),
    ("d3", "re-delivery ignores the 60 s cadence", S,
     [('>= self.cfg.redeliver_s \\\n', '>= 0 \\\n')]),
    ("d4", "a re-delivery signs new bytes", S,
     [('            held = self.send_attempt(j, cur, over)\n', '            cur = self.make_attempt(j)\n            held = self.send_attempt(j, cur, over)\n')]),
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
     [('    same = isinstance(signed_by, str) and signed_by == device and result.get', '    same = result.get')]),
    ("l4", "a result's job number is not checked", D,
     [('    return same and _same_number(result.get("job_number"), job_number)\n', '    return same\n')]),
    ("l5", "a malformed answer is applied", S,
     [('        if kind is None or j.state in TERMINAL', '        if j.state in TERMINAL'),
      ('        kind = dispatch.classify(r, j.command, _sent(a))\n',
       '        kind = dispatch.classify(r, j.command, _sent(a)) or "open"\n')]),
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
     [("WHEN (NEW.bytes IS NOT OLD.bytes AND NOT (NEW.bytes = 'redacted' AND {_ENDED}))\n  OR NEW.request_seq",
       "WHEN NEW.request_seq")]),
    ("s2", "an attempt's delivery count can go down", G,
     [("  OR NEW.deliveries < OLD.deliveries OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)\nBEGIN\n    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');\nEND;\nDROP TRIGGER jobs_request_is_fixed;",
       "  OR (OLD.nothing_ran = 1 AND NEW.nothing_ran = 0)\nBEGIN\n    SELECT RAISE(ABORT, 'jobs_attempt_is_fixed');\nEND;\nDROP TRIGGER jobs_request_is_fixed;")]),
    ("s3", "job numbers of a device need not increase", G,
     [("WHEN NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)\n  OR",
       "WHEN 0 AND NEW.job_number <= COALESCE((SELECT max(job_number) FROM jobs_attempts WHERE device = NEW.device), 0)\n  AND", G, 3)]),
    ("s4", "the schema lets a job move outside the transition table", G,
     [("WHEN NEW.state IS NOT OLD.state AND (OLD.state", "WHEN 0 AND (OLD.state")]),
    ("s5", "the schema lets a terminal job change", G,
     [("WHEN OLD.state IN ({_TERMINAL})\n AND", "WHEN 0\n AND")]),
    # ---- routes (device-dispatch/v1, section 7) ----
    ("t1", "a second route is tried while a delivery is open", R,
     [('        if self.open_delivery(u["request_seq"]) is not None:\n            return {"outcome": "waiting", "reason": "delivery_open"}\n',
       ''),
      ("CREATE UNIQUE INDEX jobs_deliveries_one_open ON jobs_deliveries (request_seq) WHERE settled IS NULL;\n", "", G)]),
    ("t2", "a relay answer is counted as a device result", R,
     [('            self.accepted(self.request(d["request_seq"]))\n',
       '            u = self.request(d["request_seq"])\n            u["dispositions"]["device_answered"] = {"status": "ok", "error": None, "state": "applied", "outcome": None, "duty_held": False, "at": iso(self.now)}\n            u["ended"] = "device_final"\n            self.save(u)\n            self.accepted(u)\n')]),
    ("t3", "a relay_refused or relay_busy ends the request as nothing ran", R,
     [('        else:\n            return {"outcome": "invalid"}\n        return {"outcome": "recorded"}',
       '        else:\n            return {"outcome": "invalid"}\n        if answer != "relay_accepted":\n            u = self.request(d["request_seq"])\n            u["ended"] = "nothing_ran"\n            self.save(u)\n        return {"outcome": "recorded"}')]),
    ("t4", "a route change re-signs the request", R,
     [('        seq = _bump(self.c, "dlv")\n',
       '        if self.deliveries(u["request_seq"]):\n            u["bytes"] = self.signer.sign(u["device"], f"rq-{u[\'request_seq\']}", u["job_number"], u["command"])\n            self.c.execute("UPDATE jobs_requests SET bytes = ? WHERE request_seq = ?", (u["bytes"], u["request_seq"]))\n        seq = _bump(self.c, "dlv")\n'),
      ("  OR (OLD.bytes IS NOT NULL AND (NEW.signed_at IS NOT OLD.signed_at\n      OR (NEW.bytes IS NOT OLD.bytes AND NOT (NEW.bytes = 'redacted' AND OLD.job_seq IS NOT NULL AND {_ENDED}))))\n", "", G)]),
    ("t5", "a gateway of another fleet is accepted", R,
     [('    if gw.get("fleet") is None or gw.get("fleet") != d.get("fleet"):\n        return False\n', '')]),
    ("t6", "a non-relayable op is relayed (route choice and create)", R,
     [('        if not relayable(u["command"]["op"]):\n            return None, None, None\n', ''),
      ('        if via is not None and not relayable(command["op"]):\n            return {"outcome": "refused", "reason": "not_relayable"}\n', '')]),
    ("t7", "a non-relayable op is offered a relay route (route choice only)", R,
     [('        if not relayable(u["command"]["op"]):\n            return None, None, None\n', '')]),
    ("t8", "a named gateway is refused at create for nothing: not_relayable is not checked", R,
     [('        if via is not None and not relayable(command["op"]):\n            return {"outcome": "refused", "reason": "not_relayable"}\n', '')]),
    ("t9", "a named gateway that is not eligible is replaced by another", R,
     [('            if not relay_eligible(self.reach, u["via"], device):\n                return None, None, "ineligible"\n            if self.relay_free(u["via"]) and u["via"] not in refused:\n                return {"kind": "lora_relay", "via": u["via"]}, None, None\n            return None, None, None\n',
       '            if relay_eligible(self.reach, u["via"], device) and self.relay_free(u["via"]) and u["via"] not in refused:\n                return {"kind": "lora_relay", "via": u["via"]}, None, None\n')]),
    ("t10", "a relay's wait_s is ignored", R,
     [('        if until is not None and self.now < until:\n            return False\n', '')]),
    ("t11", "the hourly relay budget is ignored", R,
     [('        return used < self.cfg.relay_budget_per_hour', '        return True')]),
    ("t12", "eligibility is checked once per job: a later delivery reuses the first route", R,
     [('next round takes it\n        if direct_up(self.reach, device):',
       'next round takes it\n        prev = self.deliveries(u["request_seq"])\n        if prev:\n            return {"kind": prev[0]["kind"], "via": prev[0]["via"]}, prev[0]["reader"], None\n        if direct_up(self.reach, device):')]),
    ("t13", "a gateway that refused the request is asked again", R,
     [(' and g not in refused:\n                return {"kind": "lora_relay", "via": g}', ':\n                return {"kind": "lora_relay", "via": g}')]),
    ("t14", "a revoked gateway relays", R,
     [('    if gw.get("state") != "active":\n        return False\n', '')]),
    ("t15", "an offline gateway relays", R,
     [('    if gw.get("online") is not True:\n        return False\n    return gw.get("role")', '    return gw.get("role")')]),
    ("t16", "a Repeater relays though the relay roles are Companions only", R,
     [('    return gw.get("role") in CATALOGUE["relay_roles"]', '    return True')]),
    ("t17", "the target itself is its own relay", R,
     [('    if gateway == device:\n        return False\n    gw, d', '    gw, d')]),
    ("t18", "a stranger's Reader session is a bridge", R,
     [('    if account is None or (account not in owners', '    if False and (account not in owners')]),
    ("t19", "a Reader session whose link proved another node key is a bridge", R,
     [('    return d.get("node_key") is not None and session.get("link_node_key") == d.get("node_key")', '    return True')]),
    ("t20", "a relay is preferred to the target's own link", R,
     [('        if direct_up(self.reach, device):\n            return {"kind": "direct"', '        if False:\n            return {"kind": "direct"')]),
    ("t21", "a delivery is never settled at its deadline", R,
     [("SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND deadline <= ? ", "SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND deadline < 0 AND ? ")]),
    ("t22", "a delivery is settled before its deadline", R,
     [("SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND deadline <= ? ", "SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND deadline - 1 <= ? ")]),
    ("t23", "a route that turned ineligible before a transport took it stays open", R,
     [('            if not self.still_eligible(d, self.request(d["request_seq"])):\n                self.settle(d, "ineligible")', '            pass')]),
    ("t24", "a route that turned ineligible after a transport took it is settled", R,
     [('"SELECT seq FROM jobs_deliveries WHERE settled IS NULL AND transport_accepted IS NULL "', '"SELECT seq FROM jobs_deliveries WHERE settled IS NULL "')]),
    ("t25", "the relay deadline is the direct one", R,
     [('                "lora_relay": self.relay_deadline_s}[kind]', '                "lora_relay": self.direct_deadline_s}[kind]')]),
    ("t26", "a device answer does not settle the open delivery", R,
     [('            if d["settled"] is None:\n                self.settle(d, "device_answered")', '            pass')]),
    ("t27", "a result signed by the gateway is applied", R,
     [('                or not dispatch.correlates(u["device"], f"rq-{u[\'request_seq\']}", u["job_number"], r,\n                                           None if u["job_number"] is not None else u["command"]["op"])):', '):')]),
    ("t28", "a result out of range (rf_count 0, epoch below 0) is applied", R,
     [('        if (u is None or u["bytes"] is None or not well_formed(r)\n', '        if (u is None or u["bytes"] is None\n')]),
    ("t29", "a plain busy ends the request", R,
     [('ENDS = {"nothing_ran": "nothing_ran",', 'ENDS = {"busy": "nothing_ran", "nothing_ran": "nothing_ran",')]),
    ("t30", "a request is delivered again after an answer that may mean it ran", R,
     [('        if self.closed(u):\n            return {"outcome": "closed", "reason": "answered"}\n', '')]),
    ("t31", "relay_busy does not settle the delivery", R,
     [('"settled = \'relay_busy\', settled_at = ? WHERE seq = ?",\n                           (answer, wait_s, self.now, self.now, d["seq"]))',
       '"relay_at = relay_at WHERE seq = ? AND ? IS NOT NULL",\n                           (answer, wait_s, self.now, d["seq"], self.now))')]),
    ("t32", "relay_accepted does not set transport_accepted", R,
     [('            self.accepted(self.request(d["request_seq"]))\n', '')]),
    ("t33", "the transport acceptance of a request is taken before it was signed", "jobs/dispatcher.py",
     [('            if u is None or u["bytes"] is None:\n                return {"outcome": "not_signed"}', '            if u is None:\n                return {"outcome": "not_signed"}')]),
    ("t34", "the first transport acceptance is overwritten by a later one", R,
     [('        if u["dispositions"]["transport_accepted"] is None:\n            u["dispositions"]["transport_accepted"] = iso(self.now)',
       '        if True:\n            u["dispositions"]["transport_accepted"] = iso(self.now)')]),
    ("t35", "the first end of a request is overwritten by a later answer", R,
     [('        if u["ended"] is None:\n            u["ended"] = ENDS.get(kind)', '        u["ended"] = ENDS.get(kind) or u["ended"]')]),
    ("t36", "a job.get takes a job number of its own", R,
     [('        if op == "job.get":\n            number = args["target_job_number"]', '        if False:\n            number = args["target_job_number"]')]),
    # ---- the origin profile (section 6) ----
    ("o1", "an origin is chosen twice", O,
     [('        pick = next((n for n in setup["order"] if not any(o["gateway"] == n for o in origins)\n                     and not',
       '        pick = next((n for n in setup["order"] if True\n                     and not')]),
    ("o2", "a native ACK cancels the Companion", O,
     [('if gws[o["gateway"]]["kind"] == "repeater" and o["result"] in CANCELLABLE)', 'if o["result"] in CANCELLABLE)')]),
    ("o3", "a native ACK on a channel message closes the scheduling", O,
     [('        if setup["message_kind"] != "direct" or not live():', '        if not live():')]),
    ("o4", "a refused cancel is retried past 300 s", O,
     [('        elif t < state["acked_at"] + CANCEL_RETRY_S:', '        elif True:')]),
    ("o5", "the next round starts at once after a transmission (no window)", O,
     [('                    state["next_round"] = t + setup["window_s"]', '                    state["next_round"] = t')]),
    ("o6", "a gateway no longer authorised is chosen", O,
     [('    return (g["eligible"] and g["reachable"] and g["authorized"]', '    return (g["eligible"] and g["reachable"]')]),
    ("o7", "the send's lifetime is not enforced", O,
     [('            if t >= state["begun"] + setup["lifetime_s"]:', '            if False:')]),
    # ---- the job store with routes ----
    ("q1", "the store counts and hands over a delivery the route rules held back", S,
     [('        held = self.route(j, a["request_seq"])\n        if held is not None:\n            return held\n        a["deliveries"] += 1',
       '        held = self.route(j, a["request_seq"])\n        a["deliveries"] += 1')]),
    ("q2", "the store takes a named gateway for an op that is not relayable", S,
     [('        if via is not None and not relayable(command["op"]):\n            return {**error("invalid"), "_reason": "not_relayable"}', '        if False:\n            return {**error("invalid"), "_reason": "not_relayable"}')]),
    ("q3", "the store does not pass device answers to the routes", S,
     [('            self.rt.result(r, None if hit is None or hit[2] is not None else _sent(hit[1]))\n',
       '            pass\n')]),
    ("q4", "the store's relay answer does not set the attempt's transport acceptance", S,
     [('                if a["request_seq"] == u["request_seq"] and a["dispositions"]["transport_accepted"] is None:', '                if False:')]),
    ("q5", "the store signs a status read no route can carry", S,
     [('            if route is None:\n                return {"outcome": "waiting", "reason": "no_route"}\n        seq, req = self.next_id("ctl")', '        seq, req = self.next_id("ctl")')]),
    ("q6", "the store's transport acknowledgement is not passed to the route", S,
     [('            if d is not None and d["kind"] != "lora_relay":\n                self.rt.transport_accept(d)', '            pass')]),
    # ---- the Authority and Reach ports read from the devices module (device_ports) ----
    ("p1", "a stranger has a right on the device", P,
     [('        return self.conn.execute(\n            "SELECT 1 FROM devices_v_principals',
       '        return True or self.conn.execute(\n            "SELECT 1 FROM devices_v_principals')]),
    ("p2", "a fleet member with no assignment has a right", P,
     [('AND principal IN (?, ?) "', 'AND principal IN (?, ?, \'fleet_member\') "')]),
    ("p3", "a blocked (revoked or lost) device does not halt re-delivery", P,
     [('        if rec is None or rec["lifecycle"] != "active":\n            return False',
       '        if rec is None:\n            return False')]),
    ("p4", "the Backend's own job reaches a blocked device", P,
     [('        if rec is None or rec["lifecycle"] != "active":\n            return False\n        if caller == BACKEND:\n'
       '            return True\n',
       '        if caller == BACKEND and rec is not None:\n            return True\n'
       '        if rec is None or rec["lifecycle"] != "active":\n            return False\n')]),
    ("p5", "a fleet move is not seen by the authority (the right is read once and kept)", P,
     [('        return self.conn.execute(\n            "SELECT 1 FROM devices_v_principals',
       '        seen = self.__dict__.setdefault("_seen", {})\n        if (caller, device) in seen:\n'
       '            return seen[caller, device]\n        seen[caller, device] = self.conn.execute(\n'
       '            "SELECT 1 FROM devices_v_principals'),
      ('"LIMIT 1", (caller, device, *RIGHTS)).fetchone() is not None',
       '"LIMIT 1", (caller, device, *RIGHTS)).fetchone() is not None\n        return seen[caller, device]')]),
    ("p6", "a fleet move is not seen by the reach (a device's facts are read once and kept)", P,
     [('        rec = devices_api.device_facts(self.conn, device, int(self.clock()))\n        if rec is None:\n'
       '            return None\n        owners',
       '        rec = self.__dict__.setdefault("_kept", {}).setdefault(\n'
       '            device, devices_api.device_facts(self.conn, device, int(self.clock())))\n        if rec is None:\n'
       '            return None\n        owners')]),
    ("p7", "a revoked or lost device is reported active (eligible as a gateway)", P,
     [('"state": "active" if rec["lifecycle"] == "active" else "revoked"', '"state": "active"')]),
    ("p8", "another fleet's gateway is eligible (every device reported in one fleet)", P,
     [('        return {"fleet": rec["fleet"], "role"', '        return {"fleet": "one", "role"')]),
    ("p9", "a device with no live status is reported online", P,
     [('"online": rec["online"],', '"online": True,')]),
    ("p10", "the gateway order includes the target itself", P,
     [('if d != device]', ']')]),
    ("p11", "a device's own status never goes stale", V,
     [('    return row[1] == "connector" or now - row[2] <= PRESENCE_STALE_S', '    return True')]),
    ("p12", "a Connector's status goes stale like a device's", V,
     [('    return row[1] == "connector" or now - row[2] <= PRESENCE_STALE_S',
       '    return now - row[2] <= PRESENCE_STALE_S')]),
    ("p13", "a late offline from the old broker overrides the new online", V,
     [('        if not online and held[0] == 1 and held[1] != broker:\n            return "ignored"\n', '')]),
    ("p14", "an older status overrides a newer one", V,
     [('        if now < held[2]:\n            return "ignored"\n', '')]),
    ("p15", "the facts' fleet owners include members", V,
     [("WHERE fleet_id = ? AND principal = 'fleet_owner' ", "WHERE fleet_id = ? ")]),
    ("p16", "an ended assignment still names the assigned user", V,
     [('"SELECT account_id FROM devices_v_principals WHERE device_id = ? AND principal = "\n'
       '                        "\'assigned_user\'"',
       '"SELECT account_id FROM devices_assignments WHERE device_id = ? AND "\n'
       '                        "account_id IS NOT NULL"')]),
    # ---- the broker transport of the direct route (contracts/broker/v1) ----
    ("b1", "a retained status is counted as a sighting", B,
     [('        if retained:\n            # Rule retained-not-fresh', '        if False:\n            # Rule retained-not-fresh')]),
    ("b2", "the broker's acceptance is counted as a device answer", W,
     [('        self._store(lambda s: s.transport_ack(job_id, target))',
       '        def both(s):\n'
       '            s.transport_ack(job_id, target)\n'
       '            v = next(x for x in s.views() if x["id"] == job_id)\n'
       '            a = v["attempts"][-1]\n'
       '            s.device_answer({"signed_by": v["device"], "request_id": a["request_id"],\n'
       '                             "job_number": a["job_number"], "status": "ok", "state": "accepted"})\n'
       '        self._store(both)')]),
    ("b3", "a request is published retained", B,
     [('qos=REQ_QOS, retain=False)', 'qos=REQ_QOS, retain=True)')]),
    ("b4", "an unanswered request is re-sent by itself (after a reconnect, on the store's cadence)", W,
     [('WORKER_SETTINGS = Settings(redeliver_unanswered=False)', 'WORKER_SETTINGS = Settings(redeliver_unanswered=True)')]),
    ("b5", "the transport publishes a request id again with no explicit retry", B,
     [('            if request_id in self.sent and not retry:', '            if False:')]),
    ("b6", "a lost broker ends the device's online on another broker", W,
     [('                if row is not None and row["said_online"] and row["broker"] == broker:\n'
       '                    self._record(c, d, False, row["source"], broker, now)',
       '                if row is not None and row["said_online"]:\n'
       '                    self._record(c, d, False, row["source"], row["broker"], now)')]),
    ("b7", "a request is sent to every attached broker", B,
     [('            mid = self.links[broker].publish(f"mecon/{topic_id}/req", payload, qos=REQ_QOS, retain=False)',
       '            for other in sorted(self.attached):\n'
       '                if other != broker:\n'
       '                    self.links[other].publish(f"mecon/{topic_id}/req", payload, qos=REQ_QOS, retain=False)\n'
       '            mid = self.links[broker].publish(f"mecon/{topic_id}/req", payload, qos=REQ_QOS, retain=False)')]),
    ("b8", "the request goes to any attached broker, not the one the device is online on", B,
     [('                    return row["broker"], None', '                    return sorted(self.attached)[0], None')]),
    ("b9", "a device seen only through a retained online is refused as offline, not unknown", B,
     [('            unknown = any(d == device', '            unknown = False and any(d == device')]),
    ("b10", "a duplicate envelope is applied again", B,
     [('            if key in self.seen:', '            if False:')]),
    ("b11", "the worker delivers to a device no broker can reach (a delivery counted that never leaves)", W,
     [('            if over is None:\n                if self.held', '            if False:\n                if self.held')]),
    ("b12", "acceptance is recorded at publish, before the broker took it", B,
     [('            taken = mid in self.early.get(broker, set())', '            taken = True')]),
    ("b13", "the store re-delivers an unanswered request even when told not to", S,
     [('                and (self.cfg.redeliver_unanswered or _asked_again(cur)):', '                and True:')]),
    ("b14", "a plain busy does not bring the identical bytes out again", S,
     [('    return answer is not None and answer["status"] == "busy" and (answer["error"] is None or a["job_number"] is None)',
       '    return False')]),
    ("b15", "a retained online is not cleared by the link loss (unknown outlives the subscription)", B,
     [('            for key in [k for k in self.retained if k[1] == broker]:\n                del self.retained[key]\n', '')]),
    # ---- a handover the transport refused before anything was transmitted ----
    ("h1", "a refusal is settled after a transport accepted the bytes", S,
     [('else (d["transport_accepted"] is not None or d["settled"]', 'else (d["settled"]'),
      ("(d.transport_accepted IS NOT NULL OR d.settled IS NOT NULL AND", "(d.settled IS NOT NULL AND", G)]),
    ("h2", "a refused handover still counts as delivered (a false unknown)", S,
     [('    return a["deliveries"] - a["untransmitted"]', '    return a["deliveries"]')]),
    ("h3", "a publish lost in flight with its broker is settled as refused", B,
     [('        for _, (request_id, _ack) in uncertain:\n            self.count("uncertain")\n',
       '        for _, (request_id, _ack) in uncertain:\n'
       '            self.sink._store(lambda s, a=_ack: s.handover_refused(\n'
       '                a[0], a[1], next(x for x in s.views() if x["id"] == a[0])["attempts"][-1]["deliveries"]))\n'
       '            self.count("uncertain")\n')]),
    ("x1", "a signed request's id has an underscore, outside the device's id alphabet", S,
     [('        rid = f"rq-{req}"\n', '        rid = f"rq_{req}"\n')]),
    ("x2", "a view names a request id outside the device's id alphabet", S,
     [('"request_id": f"rq-{a[\'request_seq\']}", "job_number": a["job_number"],\n                      "bytes"',
       '"request_id": f"rq_{a[\'request_seq\']}", "job_number": a["job_number"],\n                      "bytes"')]),
    ("h4", "the second handover after a refusal signs new bytes", S,
     [('            a = self.make_attempt(j) if j.need_attempt else j.attempts[-1]', '            a = self.make_attempt(j)')]),
    # ---- the hold transport (contracts/connector-hold/v1) ----
    ("hd1", "a second agent takes over the device's hold", H,
     [('            if device in self.by_device:\n                taken = True', '            if False:\n                taken = True')]),
    ("hd2", "a second agent is refused but its socket is left open", H,
     [('            socket.close(POLICY_CLOSE, "refused")\n', '')]),
    ("hd3", "a hold is routed before iface_relay", H,
     [('            if hold is None or not hold.armed:\n                return None, "no_hold"',
       '            if hold is None:\n                return None, "no_hold"')]),
    ("hd4", "a request is sent again without an explicit retry", H,
     [('                if not retry:\n                    return {"outcome": "refused", "reason": "already_sent"}\n', '')]),
    ("hd5", "a retry sends the bytes it is given, not the ones first sent", H,
     [('                payload = self.sent.d[request_id]\n', '                pass\n')]),
    ("hd6", "a second request goes while one is in flight", H,
     [('int(self.clock()) - hold.inflight[1] < REQ_GAP_S', 'int(self.clock()) - hold.inflight[1] < 0')]),
    ("hd7", "a hold closed after a send reports the request as failed", H,
     [('            if hold.inflight is not None:\n                self.count("closed_unanswered")\n',
       '            if hold.inflight is not None:\n                self.count("closed_unanswered")\n'
       '                if self.sink is not None:\n'
       '                    self.sink.answer({"request_id": hold.inflight[0], "status": "failed"})\n')]),
    ("hd8", "a revoked hold is not closed", H,
     [('        hold.socket.close(POLICY_CLOSE, "revoked")\n', '')]),
    ("hd10", "acceptance is recorded for a frame never queued", H,
     [('            if not hold.socket.send_text(frame):\n                return {"outcome": "refused", "reason": "hold_closed"}\n',
       '            if not hold.socket.send_text(frame):\n                self.sink.accepted(ack)\n                return {"outcome": "refused", "reason": "hold_closed"}\n')]),
    ("hd11", "a hello for another device is recorded", H,
     [('claimed.lower() != enrolled.lower()', 'False')]),
    ("hd12", "a result on a hold not armed is recorded", H,
     [('        if not hold.armed:\n            return self._refuse("refused: not relaying")\n', '')]),
    ("hd13", "an answer is handed to the store twice", H,
     [('            if key in self.seen:\n                return "duplicate"\n', '')]),
    # ---- one transport per delivery: the armed hold, else the broker (jobs/worker.py) ----
    ("hw1", "a device with an armed hold is sent to over the broker", W,
     [('        if self.hold is not None:\n            held, why = self.hold.route(device)', '        if False:\n            held, why = self.hold.route(device)')]),
    ("hw2", "a busy hold turns the job to the broker", W,
     [('            if why != "no_hold":\n                return None, why\n', '')]),
    ("hw3", "a refusal by the hold is followed by the broker in the same round", W,
     [('                r = self.hold.send(*args, retry=retry, hold_id=over.rpartition(":")[2])\n',
       '                r = self.hold.send(*args, retry=retry, hold_id=over.rpartition(":")[2])\n'
       '                if r["outcome"] == "refused":\n                    r = self.transport.send(*args, retry=retry)\n')]),
    ("hw4", "a handover the hold never took is left uncertain", W,
     [(' \\\n    | HOLD_NEVER_SENT', '')]),
    ("hw5", "a held device a broker calls offline is not recorded online again", W,
     [('        self.keep_held_online()\n', '')]),
    ("hw6", "an online written after the hold ended stays", W,
     [('            if online and broker == HOLD_BROKER and', '            if False and')]),
    ("hw7", "a start keeps the sightings of a stopped core's holds", W,
     [('        self.write(lambda c: devices_api.end_sightings(c, HOLD_BROKER, int(clock())))', '        pass')]),
    ("hw8", "a repeat goes out on the other transport", S,
     [('            if over is not None and pin != over:', '            if False:')]),
    ("hw9", "a request is sent on a revoked token's socket", H,
     [('        if not ok:\n            self.revoke(hold.id)\n            return "no_hold"\n', '')]),
    ("hw10", "a failed token check lets the request out", H,
     [('            return "token_unchecked"\n', '            return None\n')]),
    ("hw11", "the socket gives the hold no token check", K,
     [('lambda: live(grant.token_id, grant.device_id))', 'None)')]),
    ("hw12", "bytes the hold sent are settled as never sent", H,
     [('"bad_bytes", "token_unchecked"))', '"bad_bytes", "token_unchecked", "already_sent"))')]),
    ("hw13", "a refusal before sending ends the job unknown", S,
     [('                if self.nothing_left(cur):', '                if False:')]),
    ("hw14", "a repeat that may have left counts as nothing sent", S,
     [('        return all(n in unsent or d["settled"] == "device_answered"\n                   for', '        return all(True\n                   for')]),
    ("hw22", "a job whose hold is gone for good after a busy ends unknown", S,
     [('        if not _asked_again(a):\n', '        if not a["untransmitted"] or not _asked_again(a):\n')]),
    ("hw23", "one busy settles two deliveries when they cannot be told apart", S,
     [('            return _sent(a) == 1 and', '            return')]),
    ("hw24", "a busy to the status read counts as the attempt's", S,
     [('(a["seq"],)).fetchone() is None\n', '(-1,)).fetchone() is None\n')]),
    ("hw15", "a hold of a new start is taken for the one with its number before", W,
     [('f"hold:{self.store.boot}:{hold_id}"', 'f"hold:0:{hold_id}"')]),
    ("hw16", "a hold that took the place of the chosen one gets the request", H,
     [(' or hold_id not in (None, hold.id):', ':')]),
    ("hw17", "the schema lets a request onto a second transport", G,
     [('h.attempt_seq = NEW.attempt_seq AND h.transport IS NOT NEW.transport\n', 'h.attempt_seq = NEW.attempt_seq AND 0\n')]),
    ("hw18", "a refused repeat is not kept as unsent", S,
     [('else (d["transport_accepted"] is not None or', 'else (a["answered_at"] is not None or d["transport_accepted"] is not None or')]),
    ("hw19", "the schema lets a sent repeat be recorded as unsent", G,
     [("AND (d.transport_accepted IS NOT NULL OR d.settled IS NOT NULL AND d.settled IS NOT 'ineligible'))", "AND 0)")]),
    ("hw20", "a request sent over the broker is not repeated there while a hold is armed", W,
     [('a.response["outcome"] == "pinned" and self', 'False and self')]),
    ("hw21", "a request sent before its transport was kept repeats on any", S,
     [('return ("broker" if row is None else row[0]), unsent', 'return (None if row is None else row[0]), unsent')]),
    # ---- a job through a gateway (contracts/device-dispatch/v1, section 7) ----
    ("rf1", "the relayed bytes are not the stored ones", Y,
     [('"message": u["bytes"]', '"message": u["bytes"] + " "')], RF_TESTS),
    ("rf2", "the request is addressed to the gateway itself", Y,
     [('"to": target["node_key"]', '"to": rt.reach.device(gateway)["node_key"]')], RF_TESTS),
    ("rf3", "a gateway that no link reaches is chosen", R,
     [("if self.links is not None and gateway not in self.links:", "if False:")], RF_TESTS),
    ("rf4", "a gateway of any fleet, state or role is offered", R,
     [("if relay_eligible(self.reach, g, device) and self.relay_free(g)]", "if self.relay_free(g)]"),
      ("            if relay_eligible(self.reach, g, device) and self.relay_free(g) and g not in refused:",
       "            if self.relay_free(g) and g not in refused:")], RF_TESTS),
    ("rf5", "a command that is not relayable is numbered and signed for a gateway", S,
     [(" or not relayable(j.command[\"op\"]):\n            return []", ":\n            return []"),
      ('"via": j.via})[0] is None:', '"via": j.via})[0] == 0:')], RF_TESTS),
    ("rf6", "an open rf.request is settled as never sent when its gateway goes away", R,
     [('"AND seq NOT IN (SELECT delivery_seq FROM jobs_relays) ORDER BY seq"', '"ORDER BY seq"')], RF_TESTS),
    ("rf7", "anyone answers a gateway's rf.request", S,
     [("if not relay.correlates(gateway, int(m.group(1)), number, r):", "if False:")], RF_TESTS),
    ("rf8", "a failed rf.request counts as not transmitted", Y,
     [('if status in ("refused",', 'if status in ("failed", "refused",')], RF_TESTS),
    ("rf9", "an ok without its result counts as taken", Y,
     [('if r.get("relayed") is True else None', '')], RF_TESTS),
    ("rf10", "a gateway that took the bytes is asked again", S,
     [('elif r["outcome"] == "recorded" and answer != "relay_accepted"', 'if r["outcome"] == "recorded"')], RF_TESTS),
    ("rf11", "a busy gateway ends the attempt's deliveries", S,
     [('elif r["outcome"] == "recorded" and answer != "relay_accepted"', 'elif False')], RF_TESTS),
    ("rf12", "the gateway's link taking the frame counts as transmitted", W,
     [('(h["job"], h["route_delivery"]))', '(h["job"], h["target"]))')], RF_TESTS),
    ("rf13", "a relay starts while the device's presence is unknown", W,
     [('frozenset(("no_online_broker", "unknown_device"))', 'frozenset(("no_online_broker", "unknown_device", "presence_unknown"))')],
     RF_TESTS),
    ("rf14", "the gateway's mark does not raise its next number", S,
     [('            self.raise_number(gateway, r["mark"])', '            pass')], RF_TESTS),
    ("rf15", "a busy gateway without a wait is asked again at once", Y,
     [("BUSY_S = 30", "BUSY_S = 1"), ("WAIT_MAX_S = 3600", "WAIT_MAX_S = 90000")], RF_TESTS),
    ("rf16", "an event counts as a gateway's answer", S,
     [("said = None if is_event else self.gateway_answer(r)", "said = self.gateway_answer(r)")], RF_TESTS),
    ("rf17", "the schema lets an rf.request change", G,
     [("CREATE TRIGGER jobs_relay_is_fixed BEFORE UPDATE ON jobs_relays\nBEGIN",
       "CREATE TRIGGER jobs_relay_is_fixed BEFORE UPDATE ON jobs_relays WHEN 0\nBEGIN")], RF_TESTS),
    ("rf18", "the schema takes an rf.request for a direct delivery", G,
     [("AND d.kind = 'lora_relay'\n                 AND d.via = NEW.gateway AND d.settled IS NULL",
       "AND d.settled IS NULL")], RF_TESTS),
    ("rf19", "a job state in a gateway's answer is read", P,
     [('for k in ("wait_s", "mark") if k in inner', 'for k in ("wait_s", "mark", "state") if k in inner')], RF_PORT),
    ("rf20", "any ok of a gateway says that it took the bytes", P,
     [('if status == "ok" and all(type(inner.get(k)) is int for k in ("xid", "frames")):', 'if status == "ok":')], RF_PORT),
    ("rf21", "the device's link coming back in between still relays", R,
     [("if self.links is not None and (direct_up(self.reach, device) or", "if False and (direct_up(self.reach, device) or")],
     RF_TESTS),
    # ---- a reboot is confirmed by the device's return (contracts/device-management/v1, dm-reboot) ----
    ("rb1", "a reconnect in the same start confirms a reboot", N,
     [("boot <= row[1]:", "boot < row[1]:")], RB_TESTS),
    ("rb2", "a result of the device confirms a reboot", S,
     [('if kind == "final_success" and returns', 'if False and returns')], RB_TESTS),
    ("rb3", "another device's hello confirms a reboot", N,
     [('r.get("signed_by") != j.device or ', '')], RB_TESTS),
    ("rb4", "a hello after the job ended changes it", N,
     [('j.device or j.state != "running":', 'j.device:')], RB_TESTS),
    ("rb5", "a revoked device is asked for its hello", N,
     [("    if not tx.authority_ok(j):", "    if False:")], RB_TESTS),
    ("rb6", "a halted reboot is asked again once the right returns", N,
     [("        j.halted = True\n", "")], RB_TESTS),
    ("rb7", "the hello is asked for before the device can have restarted", N,
     [("? >= b.acked_at + ? ", "? + ? >= b.acked_at ")], RB_TESTS),
    ("rb8", "the hello is asked for in every round", N,
     [("OR ? >= b.asked_at + ?)", "OR ? + ? >= b.asked_at)")], RB_TESTS),
    ("rb9", "an acknowledgement without a boot counter counts as the first start", N,
     [("boot if is_boot(boot) else None", "boot if is_boot(boot) else 0")], RB_TESTS),
    ("rb10", "a later answer moves the baseline", S,
     [('            if j.state == "dispatched":\n                self.set_state(j, "running")\n                returns',
       '            if j.state == "dispatched":\n                self.set_state(j, "running")\n            returns')], RB_TESTS),
    ("rb11", "a hello signed under another counter than it names is opened", P,
     [(' or inner.get("epoch") != boot:', ':')], RB_PORT),
    ("rb12", "an empty result acknowledges any operation", P,
     [('env.get("op") == "device.reboot" and status', 'status')], RB_PORT),
    ("rb13", "an applied reboot does not wait for the device's return", M,
     [("            returns.expect(c, job_seq)", "            pass")], RB_CASES),
    ("rb14", "the schema lets a reboot succeed without a return", G,
     [("WHEN NEW.state = 'succeeded' AND EXISTS (SELECT 1 FROM jobs_reboots", "WHEN 0 AND EXISTS (SELECT 1 FROM jobs_reboots")],
     RB_TESTS),
    ("rb15", "the schema lets the baseline move", G,
     [("WHEN OLD.acked_at IS NOT NULL\n", "WHEN 0\n")], RB_TESTS),
    ("rb16", "a returned device keeps its revision", W,
     [('if r["outcome"] == "returned":', 'if False:')], RB_TESTS),
    ("rb17", "a confirmed reboot still shows as rebooting", M,
     [('"succeeded": "confirmed"}', '"succeeded": "rebooting"}')], RB_CASES),
    # ---- the hold socket (contracts/connector-hold/v1, 2 to 7) ----
    ("hs1", "a token in the Authorization header is not looked at", K,
     [('    header = ws.headers.get("authorization")\n    if header is not None:',
       '    header = ws.headers.get("authorization")\n    if False:')]),
    ("hs2", "bearer.<token> is a credential without mecon-bridge", K,
     [('    if SUBPROTOCOL not in offered:\n        return None\n', '')]),
    ("hs3", "the bearer.<token> entry is echoed", K,
     [('subprotocol=SUBPROTOCOL if SUBPROTOCOL in offered else None',
       'subprotocol=next((p for p in offered if p.startswith(BEARER_PREFIX)), None)')]),
    ("hs4", "an agent token opens a hold", K,
     [('    if row is None or row.cls not in ("bridge", "connector") or row.device_id is None:\n        return None\n',
       '    if row is None:\n        return None\n', T),
      ('row is None or row.cls == "agent" or (purpose', 'row is None or (purpose', T)]),
    ("hs5", "a revoked token opens a hold", TS,
     [('    if row is None or row.revoked_at is not None:\n        return False', '    if row is None:\n        return False')]),
    ("hs6", "a bad token is refused after accept, not before", K,
     [('await ws.send_denial_response(Response(status_code=403))', 'await ws.accept()\n        await ws.close(1008)')]),
    ("hs7", "the recheck never revokes an open socket", K,
     [('            if not ok:\n                await run_in_threadpool(transport.revoke, hold_id)', '            if False:\n                await run_in_threadpool(transport.revoke, hold_id)')]),
    ("hs8", "the token is not touched on accept", K,
     [('        if grant.stale:\n', '        if False:\n')]),
    ("hs9", "a frame that is not JSON closes the socket", K,
     [('                LOG.info("hold %s: a frame that is not JSON was skipped", hold_id,\n                         extra={"hold": hold_id, "device": device})\n                continue',
       '                LOG.info("hold %s: a frame that is not JSON was skipped", hold_id,\n                         extra={"hold": hold_id, "device": device})\n                return')]),
    ("hs10", "an upload's ack is not sent back", K,
     [('            if ack is not None:\n                adapter.send_text', '            if False:\n                adapter.send_text')]),
    ("hs11", "the hold is not released when the socket closes", K,
     [('            await asyncio.shield(asyncio.ensure_future(run_in_threadpool(transport.detach, hold_id)))', '            pass')]),
    # ---- the device-management operations over the store (jobs/dm.py) ----
    ("dm-m1", "an apply does not check the caller's right on the device again", M,
     [('        access.authorize(c, ref, "device.change", device_id, now=now)\n', '        pass\n')], DM_TESTS),
    ("dm-m2", "the resolver lets the assigned user preview and apply a change of the device", A,
     [('Capability("device.change", "device", frozenset({"fleet_owner"})',
       'Capability("device.change", "device", frozenset({"fleet_owner", "assigned_user"})')], DM_TESTS),
    ("dm-m3", "a job is read and cancelled by any caller", M,
     [('"j.caller = ? AND (? IS NULL OR d.fleet_id = ?)"', '"(j.caller = ? OR 1) AND (? IS NULL OR d.fleet_id = ?)"')], DM_TESTS),
    ("dm-m4", "the list shows every caller's jobs", M,
     [('ON d.job_seq = j.seq WHERE j.caller = ? "\n            "AND (? IS NULL OR j.device = ?) AND (?',
       'ON d.job_seq = j.seq WHERE (j.caller = ? OR 1) "\n            "AND (? IS NULL OR j.device = ?) AND (?')],
     DM_TESTS),
    ("dm-m5", "a job's outcome is still shown once its creator is no owner of the fleet", M,
     [('        if facts is not None and caller in facts["owners"]:', '        if True:')], DM_TESTS),
    ("dm-m6", "an apply of a preview made by another caller is found", M,
     [('        if row is None or row[1] != actor:\n            raise Refused("preview_not_found")',
       '        if row is None:\n            raise Refused("preview_not_found")')], DM_TESTS),
    ("dm-i1", "the same key for another preview replays the first answer", M,
     [('        if seen[0] != seq:\n            raise Refused("idempotency_conflict")\n', '')], DM_TESTS),
    ("dm-i2", "an idempotency key is shared by every caller", M,
     [('"SELECT preview_seq, body FROM jobs_dm_applies WHERE actor = ? AND idem_key = ?",\n                         (actor, idem)',
       '"SELECT preview_seq, body FROM jobs_dm_applies WHERE idem_key = ? AND ? IS NOT NULL",\n                         (idem, actor)')],
     DM_TESTS),
    ("dm-i3", "a replay of the key is not answered before the preview is found used", M,
     [('        if seen is not None:\n            return self._replay(seen, seq)\n        if consumed:',
       '        if False:\n            return self._replay(seen, seq)\n        if consumed:')], DM_TESTS),
    ("dm-i4", "a replay answers 202 as the first apply did, not 200", M,
     [('        return 200, json.loads(seen[1])', '        return 202, json.loads(seen[1])')], DM_TESTS),
    ("dm-i5", "a preview is not marked used by its apply", M,
     [('        c.execute("UPDATE jobs_dm_previews SET consumed = 1 WHERE seq = ?", (seq,))',
       '        c.execute("SELECT 1")')], DM_TESTS),
    ("dm-i6", "a used preview is applied again under a new key", M,
     [('        if consumed:\n            raise Refused("preview_consumed")', '        if False:\n            raise Refused("preview_consumed")')],
     DM_TESTS),
    ("dm-e1", "a preview is still good at its expiry second", M,
     [('        if now >= expires_at:', '        if now > expires_at:')], DM_TESTS),
    ("dm-e2", "a preview never expires", M,
     [('        if now >= expires_at:', '        if False:')], DM_TESTS),
    ("dm-e3", "a preview lives ten times as long", M,
     [('PREVIEW_TTL_S = 300', 'PREVIEW_TTL_S = 3000')], DM_TESTS),
    ("dm-e4", "a preview of a device that changed since is applied", M,
     [('        if devices_api.device_revision(c, device_id) != rev:', '        if False:')], DM_TESTS),
    ("dm-e5", "an apply does not raise the device's revision", M,
     [('        new_rev = devices_api.bump_revision(c, device_id, now)', '        new_rev = rev')], DM_TESTS),
    ("dm-e6", "an apply without the confirmation is made", M,
     [('        if token is None:\n            raise Refused("confirmation_required")', '        if False:\n            raise Refused("confirmation_required")')],
     DM_TESTS),
    ("dm-e7", "an apply with another preview's confirmation is made", M,
     [('        if not isinstance(token, str) or not hmac.compare_digest(token.encode("utf-8"), expected.encode("utf-8")):',
       '        if not isinstance(token, str):')], DM_TESTS),
    ("dm-e8", "the confirmation is checked before the preview's expiry and revision", M,
     [('        if consumed:\n            raise Refused("preview_consumed")',
       '        if token is not None and token != expected:\n            raise Refused("confirmation_invalid")\n'
       '        if consumed:\n            raise Refused("preview_consumed")')], DM_TESTS),
    ("dm-e9", "a reboot is previewed while another has not ended", M,
     [('        if self._busy(c, device_id):', '        if False:')], DM_TESTS),
    ("dm-e10", "a device that does not advertise a reboot is previewed", M,
     [('        if capability is not None and capability not in devices_api.device_capabilities(c, device_id):',
       '        if False:')], DM_TESTS),
    ("dm-e11", "an operation the core cannot carry is previewed as a reboot", M,
     [('        if op not in SERVED:\n            raise Refused("not_enabled")\n        if op == OFFER:\n            args, change',
       '        if op == OFFER:\n            args, change')], DM_TESTS),
    ("dm-e12", "a device whose credentials ended is previewed", M,
     [('        self._ended(op, facts)\n        self._available(c, op, device_id, facts)\n        args = {',
       '        self._available(c, op, device_id, facts)\n        args = {')], DM_TESTS),
    ("dm-e13", "an apply to a device whose credentials ended is made", M,
     [('        self._ended(op, facts)\n        self._available(c, op, device_id, facts)\n        if op not in SERVED:\n            raise Refused("not_enabled")\n        if seen is not None:',
       '        self._available(c, op, device_id, facts)\n        if op not in SERVED:\n            raise Refused("not_enabled")\n        if seen is not None:')], DM_TESTS),
    ("dm-c1", "a job that was sent is cancelled", M,
     [('        if cancel_at is not None or state != "accepted":\n            raise Refused("not_cancellable")\n        if self.store(c).cancel(actor, f"job_{seq}").response.get("outcome") != "cancelled":',
       '        if cancel_at is not None:\n            raise Refused("not_cancellable")\n        if self.store(c).cancel(actor, f"job_{seq}").response.get("outcome") == "error":')],
     DM_TESTS),
    ("dm-c2", "a cancel is sent to a device whose credentials ended", M,
     [('        if facts is not None and facts["lifecycle"] != "active":\n            raise Refused("device_revoked")\n        if cancel_at',
       '        if cancel_at')], DM_TESTS),
    ("dm-c3", "a cancel writes no audit entry", M,
     [('        self._audit(c, now, actor, "job_cancelled", fleet_id=fleet, device_id=device, job_id=job_id(seq))\n', '')],
     DM_TESTS),
    ("dm-c4", "the store's job is not cancelled by a cancel (only its audit is written)", M,
     [('        if self.store(c).cancel(actor, f"job_{seq}").response.get("outcome") != "cancelled":\n            raise Refused("not_cancellable")\n',
       '')], DM_TESTS),
    ("dm-c5", "an expiry is audited as a refusal", M,
     [('"job_expired" if state == "expired"\n                                             else "job_refused"',
       '"job_refused" if state == "expired"\n                                             else "job_refused"')], DM_TESTS),
    ("dm-c6", "an expiry is audited every time it is read", M,
     [('                c.execute("UPDATE jobs_dm_jobs SET audited = 1 WHERE job_seq = ?", (seq,))\n            c.execute("RELEASE dm_sweep")',
       '            c.execute("RELEASE dm_sweep")')], DM_TESTS),
    ("dm-c7", "a reboot job lives a day, not seven", M,
     [('JOB_TTL_S = 604800', 'JOB_TTL_S = 86400')], DM_TESTS),
    ("dm-c8", "the apply makes its job for the Backend, not the caller", M,
     [('        answer = self.store(c).create(actor, {', '        answer = self.store(c).create("backend", {')], DM_TESTS),
    ("dm-s1", "a preview's consumed mark can go back", G,
     [("WHEN OLD.consumed = 1 OR NEW.consumed != 1\nBEGIN\n    SELECT RAISE(ABORT, 'preview_consumed');",
       "WHEN 0\nBEGIN\n    SELECT RAISE(ABORT, 'preview_consumed');")], DM_TESTS),
    ("dm-s2", "a preview's token can change", G,
     [("CREATE TRIGGER jobs_dm_preview_is_fixed BEFORE UPDATE OF actor, device_id, operation, rev, change, created_at,\n    expires_at, token ON",
       "CREATE TRIGGER jobs_dm_preview_is_fixed BEFORE UPDATE OF actor, device_id, operation, rev, change, created_at,\n    expires_at ON")],
     DM_TESTS),
    ("dm-s3", "an apply's first answer can change", G,
     [("CREATE TRIGGER jobs_dm_apply_is_fixed BEFORE UPDATE ON jobs_dm_applies\nBEGIN\n    SELECT RAISE(ABORT, 'apply_fixed');",
       "CREATE TRIGGER jobs_dm_apply_is_fixed BEFORE UPDATE ON jobs_dm_applies WHEN 0\nBEGIN\n    SELECT RAISE(ABORT, 'apply_fixed');")],
     DM_TESTS),
    ("dm-s4", "a job's operation can change", G,
     [("CREATE TRIGGER jobs_dm_job_is_fixed BEFORE UPDATE OF job_seq, operation, fleet_id, preview_seq ON",
       "CREATE TRIGGER jobs_dm_job_is_fixed BEFORE UPDATE OF job_seq, fleet_id, preview_seq ON")], DM_TESTS),
    ("dm-s5", "a job's audit mark can fall", G,
     [("WHEN NEW.audited < OLD.audited\n", "WHEN 0\n")], DM_TESTS),
    # ---- the write-only arguments of the device-management operations (jobs/dm_args.py, jobs/dm.py) ----
    ("dm-w1", "a job read shows the stored arguments, write-only ones too", M,
     [('"cancel_requested_at": cancel_at, "args": dm_args.public_args(op, json.loads(args))}',
       '"cancel_requested_at": cancel_at, "args": json.loads(args)}')], DA_TESTS),
    ("dm-w2", "an argument the table does not name is shown by a read (the table is open)", DA,
     [('        kind = table.get(name)\n        if kind == PLAIN:', '        kind = table.get(name, PLAIN)\n        if kind == PLAIN:')],
     DA_TESTS),
    ("dm-w3", "a request with an argument the table does not name is accepted", DA,
     [('or not all(k in table for k in args):', 'or False:')], DA_TESTS),
    ("dm-w4", "the store's own view of a job shows its command as it is", S,
     [('"command": dm_args.public_command(j.command),', '"command": j.command,')], DA_TESTS),
    ("dm-w5", "the store's own view shows the signed bytes of a command with a write-only argument", S,
     [('"bytes": None if dm_args.holds_secret(j.command) or a["bytes"] == scrub.REDACTED else a["bytes"],', '"bytes": a["bytes"],')], DA_TESTS),
    ("dm-w6", "the log line of an apply carries the stored arguments", M,
     [('dm_args.public_args(op, json.loads(args)))\n        c.execute("INSERT INTO jobs_dm_jobs',
       'json.loads(args))\n        c.execute("INSERT INTO jobs_dm_jobs')], DA_TESTS),
    ("dm-w7", "the console line is a plain argument", DA,
     [('"console.run": {"line": WRITE_ONLY}', '"console.run": {"line": PLAIN}')], DA_TESTS),
    ("dm-w8", "a Wi-Fi secret is not a write-only key", DA,
     [('re.compile(r"wifi\\.profile\\.[0-9]+\\.pwd")', 're.compile(r"wifi\\.profile\\.[0-9]+\\.ssid")')], DA_TESTS),
    ("dm-w9", "a write-only key's value is shown in a change of settings", DA,
     [('    return dict(entry) if key_class(entry.get("key")) == PLAIN else {"key": entry.get("key")}', '    return dict(entry)')],
     DA_TESTS),
    ("dm-w10", "a change of settings may name a secret as its key", DA,
     [('or any(key_class(k) != PLAIN for k in keys)', 'or any(key_class(k) is None for k in keys)')], DA_TESTS),
    ("dm-w11", "the preview keeps no check of its arguments", M,
     [('        if not dm_args.check(op, args):\n            raise Refused("invalid_value")\n', '')], DA_TESTS),
    ("dm-w12", "an enrolment's job is shown with an argument the table does not name", M,
     [('dm_args.public_args(job["operation"], job["args"])', 'job["args"]')], DA_TESTS),
    # ---- write-only values leave the store when their job closes (jobs/scrub.py, jobs/store.py, jobs/dm.py) ----
    ("dm-k1", "a job that expires keeps its write-only values", S,
     [('            if self.cache[seq].state in TERMINAL:\n                scrub.scrub_job(self.c, seq)',
       '            if self.cache[seq].state in TERMINAL and self.cache[seq].outcome_reason != "expiry":\n                scrub.scrub_job(self.c, seq)')],
     SC_TESTS),
    ("dm-k2", "a job that ends unknown keeps its write-only values", S,
     [('            if self.cache[seq].state in TERMINAL:\n                scrub.scrub_job(self.c, seq)',
       '            if self.cache[seq].state in TERMINAL and self.cache[seq].state != "unknown":\n                scrub.scrub_job(self.c, seq)')],
     SC_TESTS),
    ("dm-k3", "the scrub keeps the signed bytes that carry the value", SC,
     [('    if secret:\n        c.execute("UPDATE jobs_attempts', '    if False:\n        c.execute("UPDATE jobs_attempts')], SC_TESTS),
    ("dm-k4", "a store opened on an older database scrubs nothing", S,
     [('                scrub.scrub_closed(conn, int(clock()))', '                pass')], SC_TESTS),
    ("dm-k5", "the scrub removes a plain argument too", SC,
     [('    clean = _canon(dm_args.public_args(op, args))\n    return clean', '    clean = _canon({})\n    return clean')], SC_TESTS),
    ("dm-k6", "an applied preview keeps its write-only values", M,
     [('        scrub.scrub_preview_args(c, seq)  # the job holds its own copy, until it closes\n', '')], SC_TESTS),
    ("dm-k7", "a preview that expired unused keeps its write-only values", M,
     [('        scrub.scrub_previews(c, now)  # a preview that expired unused, or was consumed, keeps no write-only value\n', '')],
     SC_TESTS),
    ("dm-k8", "a closed job keeps its request body", SC,
     [('        c.execute("UPDATE jobs_jobs SET request_body = ? WHERE seq = ?", (_canon(body), seq))', '        pass')],
     SC_TESTS),
    ("dm-k9", "a closed job keeps the arguments of its job row", SC,
     [('        c.execute("UPDATE jobs_dm_jobs SET args = ? WHERE job_seq = ?", (clean, seq))', '        pass')], SC_TESTS),
    ("dm-k10", "an open job loses its write-only values", SC,
     [('    if row is None or row[0] not in TERMINAL_STATES:', '    if row is None:')], SC_TESTS),
    ("dm-k11", "a closed job keeps the command of its requests", SC,
     [('            if isinstance(cmd, dict) and dm_args.holds_secret(cmd):\n                c.execute("UPDATE jobs_requests',
       '            if False:\n                c.execute("UPDATE jobs_requests')], SC_TESTS),
    ("dm-k12", "the store's view shows the redacted mark as signed bytes", S,
     [('if dm_args.holds_secret(j.command) or a["bytes"] == scrub.REDACTED else', 'if dm_args.holds_secret(j.command) else')],
     SC_TESTS),
    ("dm-k13", "the schema lets an open job's arguments shrink", G,
     [("      OR (SELECT state FROM jobs_jobs WHERE seq = OLD.job_seq) NOT IN ({_TERMINAL}))", "      OR 0)")], SC_TESTS),
    ("dm-k15", "a preview's arguments can grow back", G,
     [("WHEN NEW.args IS NOT OLD.args AND length(NEW.args) >= length(OLD.args)\n", "WHEN 0\n")], SC_TESTS),
    ("dm-k14", "the schema lets an open job's signed bytes be redacted", G,
     [("WHEN (NEW.bytes IS NOT OLD.bytes AND NOT (NEW.bytes = 'redacted' AND {_ENDED}))\n  OR NEW.request_seq",
       "WHEN (NEW.bytes IS NOT OLD.bytes AND NOT (NEW.bytes = 'redacted'))\n  OR NEW.request_seq")], SC_TESTS),
    ("dm-k16", "the file keeps the freed bytes of a removed value", "db.py",
     [('PRAGMA secure_delete=ON', 'PRAGMA secure_delete=OFF')], ["tests/test_db.py", *SC_TESTS]),
    ("dm-k17", "the write-ahead log keeps the values of a closed job", SC,
     [('        empty_wal_after_commit(c)  # the log still holds the pages as they were\n', '        pass\n')], SC_TESTS),
    ("dm-k18", "the write-ahead log keeps the value of a preview that expired", SC,
     [('seq))\n            empty_wal_after_commit(c)\n', 'seq))\n')], SC_TESTS),
    ("dm-k19", "a store that is opened leaves a write-ahead log to be emptied", S,
     [("                empty_wal_after_commit(conn)  # a process that ended between a removal's commit and this\n", '')],
     SC_TESTS),
    ("dm-k20", "a write-ahead log that a reader still used is never emptied", "db.py",
     [('        conn.empty_wal = busy != 0', '        conn.empty_wal = False')], ["tests/test_db.py"]),

    # ---- deployment.authority_update: one plain, already signed request with no job number (device-dispatch/v1, 1.1) ----
    ("au1", "a user's create accepts the un-numbered op", D,
     [('    if entry["internal"] and by != "backend":\n', '    if False:\n'),
      ('_OP = re.compile(r"[a-z]+\\.[a-z]+")', '_OP = re.compile(r"[a-z]+\\.[a-z_]+")', S)]),
    ("au2", "the internal check is dropped from the command check", D,
     [('    if entry["internal"] and by != "backend":\n', '    if False:\n')]),
    ("au3", "an un-numbered answer correlates by request id alone", D,
     [('    if op is not None:\n        return same and result.get("op") == op and result.get("job_number") is None\n',
       '    if op is not None:\n        return same\n')]),
    ("au4", "an un-numbered answer may carry a job number", D,
     [('        return same and result.get("op") == op and result.get("job_number") is None\n',
       '        return same and result.get("op") == op\n')]),
    ("au5", "the un-numbered request is passed through the signer", S,
     [('"request_seq": req, "job_number": None, "bytes": text,',
       '"request_seq": req, "job_number": None, "bytes": self.s.signer.sign(device, rid, None, command),')]),
    ("au6", "the un-numbered request is given a job number", S,
     [('"request_seq": req, "job_number": None, "bytes": text,',
       '"request_seq": req, "job_number": self.next_number(device), "bytes": text,')]),
    ("au7", "the stored request is re-encoded, not the bytes the builder gave", S,
     [('"request_seq": req, "job_number": None, "bytes": text,',
       '"request_seq": req, "job_number": None, "bytes": json.dumps(json.loads(text)),')]),
    ("au8", "a duplicate answer is applied twice by the store", S,
     [('        if kind is None or j.state in TERMINAL or a["nothing_ran"]', '        if kind is None or a["nothing_ran"]')]),
    ("au9", "a duplicate answer is applied twice by the routes", R,
     [('        if kind is None or (u["job_number"] is None and self.closed(u)):', '        if kind is None:')]),
    ("au10", "the statement window is bypassed in the federation's window", RT,
     [('    if behind > MAX_STATEMENTS:\n', '    if False:\n')]),
    ("au11", "the statement window is bypassed in the request", FED,
     [('    if len(statements) > MAX_STATEMENTS:\n', '    if False:\n')]),
    ("au12", "the un-numbered op is relayable in the catalogue", C,
     [('"relay": false,\n      "signed": false', '"relay": true,\n      "signed": false')]),
    ("au13", "the un-numbered op is offered a lora_relay route", R,
     [('        if not relayable(u["command"]["op"]):\n            return None, None, None\n', '')]),
    ("au14", "the verifier opens a plain answer that names no un-numbered op", P,
     [('        unnumbered = job is None and un_numbered(env.get("op"))', '        unnumbered = job is None')], VERIFIER_TESTS),
    ("au15", "step 5 does not tie a missing job number to the op", G,
     [("                                                           '$.op'), '') = '{_UNNUMBERED_OP}')\n",
       "                                                           '$.op'), '') = '{_UNNUMBERED_OP}') AND 0\n")]),
    ("au16", "step 5 does not tie a request's missing job number to the op", G,
     [("json_extract(NEW.command, '$.op'), '') = '{_UNNUMBERED_OP}')\n",
       "json_extract(NEW.command, '$.op'), '') = '{_UNNUMBERED_OP}') AND 0\n")]),
    # au17 (step 5 down without its own guard) was dropped as equivalent: the rebuild copies into NOT NULL columns,
    # so a request with no number refuses the step anyway
    ("au18", "a status read is sent for the un-numbered op", S,
     [('        if cur["job_number"] is not None and (j.read_wanted or due):', '        if j.read_wanted or due:')]),
    ("au19", "the store takes a request whose id is not the one it chose", S,
     [(' or doc["v"] != 1 or doc["id"] != request_id:', ' or doc["v"] != 1:')]),
    ("au20", "the Backend's job is made for a device the Backend may not act on", S,
     [('        if role is None or not self.s.authority.allowed(BACKEND, device):\n            return error("not_found")\n        # The request id',
       '        if role is None:\n            return error("not_found")\n        # The request id')]),
    ("au21", "a plain busy ends the un-numbered request", D,
     [('    if status == "busy":\n        return "busy"\n    if op == RECORD_OP:', '    if op == RECORD_OP:')]),
    ("au22", "a refusal after a second delivery proves nothing ran", D,
     [('"unknown_state" if status == "failed" or deliveries > 1 else', '"unknown_state" if status == "failed" else')]),
    ("au24", "a failed authority update counts as not applied", D,
     [('"unknown_state" if status == "failed" or deliveries > 1 else', '"unknown_state" if deliveries > 1 else')]),
    ("au25", "the store does not tell the answer's reader of a second delivery", S,
     [('dispatch.classify(r, j.command, _sent(a))', 'dispatch.classify(r, j.command)')]),
    ("au26", "the routes count one delivery whatever was sent", R,
     [('u["command"], len(self.deliveries(u["request_seq"])) if sent is None else sent)', 'u["command"])')]),
    ("au27", "a delivery its transport refused counts as one the device may have applied", S,
     [('dispatch.classify(r, j.command, _sent(a))', 'dispatch.classify(r, j.command, a["deliveries"])')]),
    ("au28", "the device's record state is read as a job state", P,
     [('if isinstance(inner, dict) and not unnumbered:', 'if isinstance(inner, dict):')], VERIFIER_TESTS),
    ("au23", "the un-numbered answer may carry a state", D,
     [('    if any(k in r for k in ("state", "mark", "outcome", "duty_held")):\n        return None\n    error = r.get("error")\n    if error is not None and not', '    error = r.get("error")\n    if error is not None and not')]),

    # ---- what starts the update: the read of the device's record, and who gets what (device-dispatch/v1, 1.1) ----
    ("au29", "a busy with a code to an un-numbered request is not asked again", S,
     [('(answer["error"] is None or a["job_number"] is None)', 'answer["error"] is None')]),
    ("au30", "a busy with a code closes an un-numbered request on its routes", R,
     [('(a["error"] is None or u["job_number"] is None)', 'a["error"] is None')]),
    ("au31", "a read answered without a record succeeds", D,
     [('return "final_success" if op != RECORD_OP or "deployment" in r else None', 'return "final_success"')]),
    ("au32", "an ill-formed record is taken", D,
     [('if "deployment" in r and not (status == "ok" and well_formed_record(r["deployment"])):', 'if False:')]),
    ("au33", "a failed read counts as an uncertain change", D,
     [('    if op == RECORD_OP:\n        return "nothing_ran"\n', '')]),
    ("au34", "step 10 lets any op go without a job number", G,
     [("json_extract(NEW.command, '$.op'), '') {fits})\n", "json_extract(NEW.command, '$.op'), '') {fits}) AND 0\n")]),
    ("au35", "an update that ended unknown is followed by a second one, not by a read", L,
     [('record is None or (jobs and jobs[0]["ended"] > record["seen_at"])', 'record is None')]),
    ("au36", "a device of another Deployment is not held back", L,
     [('elif record["deployment_id"] != held.firmware_deployment_id:', 'elif False:')]),
    ("au37", "a set the core does not sign under yet is delivered", L,
     [('if held is None or held.authority_revision == self.revision:', 'if True:')]),
    ("au38", "a second job is made while one is open", L,
     [('    if any(j["state"] not in TERMINAL for j in jobs):\n        return NOTHING\n', '')]),
    ("au39", "a job that did not help is repeated at once", L,
     [('if failed and now - failed[0]["ended"] < wait_s(len(failed)) else do', 'if False else do')]),
    ("au40", "a device at the held revision is updated again", L,
     [('record["authority_revision"] >= held.authority_revision', 'record["authority_revision"] > held.authority_revision')]),
    ("au42", "the record of an ignored answer is kept", W,
     [('if r["outcome"] == "applied" and "deployment" in result:', 'if "deployment" in result:')]),
    ("au43", "a round has no limit", L,
     [('            if len(made) == PER_ROUND:\n                break\n', '')]),
    ("au44", "the delivery starts with the switch off", "app.py",
     [('if dep is not None and dep.deliver_updates:', 'if dep is not None:')]),
    ("au45", "the enrolment's read-back is not recorded", "devices/enrolment.py",
     [('        if holds is not None:\n', '        if False:\n')], VERIFIER_TESTS),
    ("au46", "a read with no well-formed record is passed on as an answer", P,
     [('            elif env["op"] == RECORD_OP:\n                return None', '            elif False:\n                return None')],
     VERIFIER_TESTS),
    ("au47", "a successful read does not end the wait of the failed ones before it", L,
     [('            if j["state"] == "succeeded":\n                break\n', '            if j["state"] == "succeeded":\n                continue\n')]),
    ("au48", "a job that expired unsent counts as a failure", L,
     [('    jobs = [j for j in jobs if j["state"] not in ("expired", "cancelled")]\n', '')]),
    ("au49", "the switch is taken without a broker", "config.py",
     [('    if deliver and values.get("broker") is None:\n', '    if False:\n')]),
    ("au50", "a set waits for the failures of the one before it", L,
     [(' and j["revision"] == held.authority_revision]', ']')]),
    ("au51", "the device held back is read again at every look", L,
     [('now - record["seen_at"] >= REREAD_S', 'True')]),
    ("au52", "a device that only its hold reaches is not looked after", W,
     [('lambda d: self.pick(d)[0] is not None, int', 'lambda d: self.transport.route(d)[0] is not None, int')]),
    # ---- a Fleet Owner's removal, revocation and report of loss of a device (jobs/dm.py, devices/store.py) ----
    ("dl-r1", "a replay of a removal is answered only after the right is checked again", M,
     [('        if seen is not None and (op in NO_JOB or devices_api.device_record(c, device_id) is None):',
       '        if False:')], DM_TESTS),
    ("dl-r2", "a key used for another preview of a removed device is not a conflict", M,
     [('        if seen is not None and (op in NO_JOB or devices_api.device_record(c, device_id) is None):',
       '        if seen is not None and op in NO_JOB:')], DM_TESTS),
    ("dl-a1", "a device is reported lost again", M,
     [('        if op == "device.report_lost" and facts["lifecycle"] == "lost":\n            raise Refused("device_revoked")\n',
       '')], DM_TESTS),
    ("dl-a2", "a revoked device is revoked again", M,
     [('STILL_ALLOWED_WHEN_REVOKED = ("device.remove", "device.report_lost")',
       'STILL_ALLOWED_WHEN_REVOKED = ("device.remove", "device.report_lost", "device.revoke")')], DM_TESTS),
    ("dl-a3", "a lifecycle preview names a member beyond its operation", M,
     [('        if not dm_args.check(op, args):', '        if op not in NO_JOB and not dm_args.check(op, args):')], DM_TESTS),
    ("dl-c1", "the open jobs of the device are not ended", M,
     [('            for dm_id in self.store(c).end_waiting(device_id).response["jobs"]:', '            for dm_id in []:')],
     DM_TESTS),
    ("dl-c2", "a job refused with the device's credentials is not audited", M,
     [('                    self._audit(c, now, actor, "job_refused", fleet_id=row[0], device_id=device_id,\n                                job_id=job_id(job_seq))\n',
       '')], DM_TESTS),
    ("dl-c3", "every token bound to the device is not revoked", M,
     [('            tokens_api.end_for_device(c, device_id, TOKEN_END[change], actor, now)\n', '')], DM_TESTS),
    ("dl-c4", "a removal ends the tokens as a revocation does", M,
     [('TOKEN_END = {"remove": "device_retired",', 'TOKEN_END = {"remove": "enrolment_revoked",')], DM_TESTS),
    ("dl-c5", "a job already sent is refused with the device's credentials", S,
     [('            if j.need_attempt or cur is None or _sent(cur) == 0:\n                self.set_state(j, "refused", "nothing_ran")',
       '            if True:\n                self.set_state(j, "refused", "nothing_ran")')], DM_TESTS),
    ("dl-c6", "the jobs of other devices are ended too", S,
     [('"SELECT seq FROM jobs_jobs WHERE device = ? AND state IN (\'accepted\', "\n                                     "\'dispatched\', \'running\') ORDER BY seq", (device,)).fetchall():',
       '"SELECT seq FROM jobs_jobs WHERE ? IS NOT NULL AND state IN (\'accepted\', "\n                                     "\'dispatched\', \'running\') ORDER BY seq", (device,)).fetchall():')],
     DM_TESTS),
    ("dl-d1", "the assignee's authorization does not end", V,
     [('    if assignee is not None:\n        unassign(conn, device_id, now, actor)\n', '')], DM_TESTS),
    ("dl-d2", "a report of loss leaves the device revoked", V,
     [('_TO = {"revoke": "revoked", "lost": "lost", "remove": None}', '_TO = {"revoke": "revoked", "lost": "revoked", "remove": None}')],
     DM_TESTS),
    ("dl-d3", "a removal does not take the device out of its fleet", V,
     [('now if change == "remove" else None, now, device_id))', 'None, now, device_id))')], DM_TESTS),
    ("dl-d4", "a revocation takes the device out of its fleet", V,
     [('now if change == "remove" else None, now, device_id))', 'now, now, device_id))')], DM_TESTS),
    ("dl-d5", "a removal of an active device leaves its credentials active", V,
     [('(_TO[change] or "revoked")', '(_TO[change] or "active")')], DM_TESTS),
    ("dl-d6", "the broker login is not marked for removal", V,
     [('    if login is not None:\n        record_broker_login(conn, device_id, login[0], "removal_pending", now)\n', '')],
     DM_TESTS),
    ("dl-d7", "the change's audit entry does not name the assignee", V,
     [('device_id=device_id, account_id=assignee,\n                preview_id=preview_id)', 'device_id=device_id, account_id=None,\n                preview_id=preview_id)')],
     DM_TESTS),
    ("dl-d8", "a device with no assignee has its revision left as it was", V,
     [('    if revision(conn, device_id) == rev_before:  # no assignment ended: the change itself raises the revision\n        bump_revision(conn, device_id, now)\n',
       '')], DM_TESTS),
    ("dl-d9", "a change the device's lifecycle does not allow is made", V,
     [('    if before not in _FROM[change]:\n        raise DevicesRefused("device_revoked")\n', '')], DM_TESTS),
    ("dl-d10", "a device already removed is changed again", V,
     [('"SELECT fleet_id, lifecycle, revision FROM devices_devices WHERE device_id = ? "\n                       "AND removed_at IS NULL"',
       '"SELECT fleet_id, lifecycle, revision FROM devices_devices WHERE device_id = ? "\n                       "AND 1"')],
     DM_TESTS),
    ("dl-v1", "a removed device is still in the principals view", V,
     [("     WHERE a.ended_at IS NULL AND acc.state = 'active' AND d.removed_at IS NULL\n    UNION ALL",
       "     WHERE a.ended_at IS NULL AND acc.state = 'active'\n    UNION ALL", "devices/migrations.py"),
      ("     WHERE acc.state = 'active' AND d.removed_at IS NULL;\n\"\"\",\n        down",
       "     WHERE acc.state = 'active';\n\"\"\",\n        down", "devices/migrations.py")], DM_TESTS),
    ("dl-v2", "a removed device is in its fleet's inventory", V,
     [('"SELECT device_id FROM devices_devices WHERE fleet_id = ? AND removed_at IS NULL AND device_id > ? "',
       '"SELECT device_id FROM devices_devices WHERE fleet_id = ? AND device_id > ? "')], DM_TESTS),
    ("dl-v3", "a removed device still has its facts read", V,
     [('"SELECT fleet_id, role, lifecycle FROM devices_devices WHERE device_id = ? "\n                       "AND removed_at IS NULL", (device_id,)).fetchone()\n    if row is None:\n        return None\n    owners =',
       '"SELECT fleet_id, role, lifecycle FROM devices_devices WHERE device_id = ?", (device_id,)).fetchone()\n    if row is None:\n        return None\n    owners =')],
     DM_TESTS),
    ("dl-v4", "a removed device is counted in its fleet", "devices/fleet_reads.py",
     [('WHERE d.fleet_id = f.fleet_id AND d.removed_at IS NULL)', 'WHERE d.fleet_id = f.fleet_id)')], DM_TESTS),
    ("dl-v5", "a revoked device's answer is opened", P,
     [('record is not None and record[1] == "active" else None', 'record is not None else None')], DM_TESTS),
    ("dl-u1", "the apply of a lifecycle change or a move does not use up its preview", M,
     [('        self._use(c, seq)\n        body = {"preview_id": f"prv-{seq}", "device_rev": done["revision"]', '        body = {"preview_id": f"prv-{seq}", "device_rev": done["revision"]')], DM_TESTS),
    ("dl-u2", "the answer of a lifecycle change or a move is not kept under the key", M,
     [('                  (actor, idem, seq, canon(body), now))\n        return body\n', '                  (actor, idem, seq, canon(body), now)) if False else None\n        return body\n')], DM_TESTS),
    ("dl-u3", "a lifecycle change that fails after the jobs ended keeps what was done", M,
     [('        except sqlite3.DatabaseError:\n            raise Refused("unavailable") from None\n        return 202, json.loads(canon(body))  # the bytes a replay of the key answers\n\n    def _offer(',
       '        except sqlite3.DatabaseError:\n            return 202, {"job": None}\n        return 202, json.loads(canon(body))  # the bytes a replay of the key answers\n\n    def _offer(')],
     DM_TESTS),
    ("dl-b1", "the broker login of an ended device waits for the periodic retry", "app.py",
     [("            task = asyncio.create_task(retire_broker_login(device_id, actor))\n            retirements.add(task)\n            task.add_done_callback(retirements.discard)\n",
       "            pass\n")], DM_TESTS),
    ("dl-b2", "a status a revoked device reports is recorded", V,
     [('    if row[0] != "active":\n        return "ignored"\n    held =', '    held =')], DM_TESTS),
    # ---- a Fleet Owner's offer of a device to an account (jobs/dm.py, devices/offers.py) ----
    ("of-a1", "a device is offered to an account outside its fleet, or disabled", OF,
     [('        raise DevicesRefused("user_not_in_fleet")', '        pass')], DM_TESTS),
    ("of-a2", "an account of any fleet can be offered the device", OF,
     [('WHERE d.device_id = ? AND p.account_id = ?"', 'WHERE d.device_id = ? OR p.account_id = ?"')], DM_TESTS),
    ("of-a3", "a device that has an assignee is offered to another account", OF,
     [('        raise DevicesRefused("device_assigned")', '        pass')], DM_TESTS),
    ("of-a4", "an account that holds five devices is offered a sixth", OF,
     [('    if held >= SLOTS:', '    if held > SLOTS:')], DM_TESTS),
    ("of-a5", "an ended assignment counts against the account offered a device", OF,
     [('WHERE account_id = ? AND ended_at IS NULL"', 'WHERE account_id = ?"')], DM_TESTS),
    ("of-a6", "an apply does not look at the account again", M,
     [('            self._may_offer(c, device_id, json.loads(args).get("account_id"))\n', '')], DM_TESTS),
    ("of-a7", "a member of the fleet reads the offers of its devices", A,
     [('_dm("offers.list", "device", "fleet_owner")', '_dm("offers.list", "device", "fleet_owner", "fleet_member")')],
     DM_TESTS),
    ("of-a8", "an offer to an address is taken for one to an account", M,
     [('            to = {"address": self._address(body["address"])}\n', '            to = {"account_id": body["address"]}\n')], DM_TESTS),
    ("of-p1", "an offer made since the preview is withdrawn unseen", M,
     [('            if devices_api.pending_offer(c, device_id, now) not in (None, json.loads(change)["withdraws_offer_id"]):',
       '            if False:')], DM_TESTS),
    ("of-p2", "an offer whose time is up makes the preview that named it stale", M,
     [('not in (None, json.loads(change)["withdraws_offer_id"])', 'not in (json.loads(change)["withdraws_offer_id"],)')],
     DM_TESTS),
    ("of-p3", "the schema lets a device have two pending offers", G,
     [("CREATE UNIQUE INDEX devices_offers_one_pending", "CREATE INDEX devices_offers_one_pending", "devices/migrations.py")],
     DM_TESTS),
    ("of-p4", "the withdrawal of the older offer is not audited", OF,
     [('    if older is not None:\n        audit(', '    if False:\n        audit(')], DM_TESTS),
    ("of-p5", "the entry of a withdrawal names the new account, not the one that lost the offer", OF,
     [('"offer_withdrawn", account_id=older[1]', '"offer_withdrawn", account_id=account_id')], DM_TESTS),
    ("of-p6", "the pending offer of any device is found", OF,
     [('"SELECT seq, account_id FROM devices_offers WHERE device_id = ? AND state', '"SELECT seq, account_id FROM devices_offers WHERE ? != \'\' AND state')],
     DM_TESTS),
    ("of-t1", "an offer is still pending at the second it expires", OF,
     [('state == "pending" and now >= expires_at', 'state == "pending" and now > expires_at')], DM_TESTS),
    ("of-t2", "an offer whose time is up is still the pending one", OF,
     [('"AND expires_at > ?", (device_id, now)).fetchone()', '"AND ? > 0", (device_id, now)).fetchone()')], DM_TESTS),
    ("of-t3", "an offer lives longer than seven days", OF, [('TTL_MAX_S = 604800', 'TTL_MAX_S = 6048000')], DM_TESTS),
    ("of-t4", "an offer lives less than 300 seconds", OF, [('TTL_MIN_S = 300', 'TTL_MIN_S = 1')], DM_TESTS),
    ("of-s1", "a closed offer opens again", G,
     [("BEFORE UPDATE ON devices_offers WHEN OLD.state != 'pending'", "BEFORE UPDATE ON devices_offers WHEN 0",
       "devices/migrations.py")], DM_TESTS),
    ("of-s2", "the account and the expiry of an offer can change", G,
     [("BEFORE UPDATE OF seq, device_id, account_id, offered_by, created_at, expires_at\n    ON devices_offers",
       "BEFORE UPDATE OF seq\n    ON devices_offers", "devices/migrations.py")], DM_TESTS),
    # an offer to an email address
    ("oa-l1", "the owner reads an account in an offer to an address", OF,
     [('{"offered_to": address} if address is not None else {"account_id": account_id}',
       '{"offered_to": address, "account_id": account_id}')], DM_TESTS),
    ("oa-l2", "only an address with no account is counted against the caps", IS,
     [('        for name, (limit, window) in ((f"offer_to_address:',
       '        if store.account_by_address(c, address) is not None:\n            return None\n        for name, (limit, window) in ((f"offer_to_address:')],
     DM_TESTS),
    ("oa-l3", "an address longer than a name is refused when it has no account", IT,
     [('create_account(conn, address, address[:NAME_MAX],', 'create_account(conn, address, address,')], DM_TESTS),
    ("oa-l4", "the audit of the invitation carries the address", IT,
     [('"offered a device, mailed link", actor)', 'f"offered a device, mailed link {mask(address)}", actor)')], DM_TESTS),
    ("oa-l5", "one owner's offers use up the cap of another's", IS,
     [('(f"offer_to_address:{actor}",', '("offer_to_address",')], DM_TESTS),
    ("oa-l6", "a cap reached refuses nothing", IS,
     [('                raise MailCapped("too many offers to an address")', '                pass')], DM_TESTS),
    ("oa-i1", "an offer invites a disabled account back", IT,
     [('    if acct is not None and acct.state != "invited":\n        return None',
       '    if acct is not None and acct.state == "active":\n        return None')], DM_TESTS),
    ("oa-i2", "a newer invitation leaves the older link working", IT,
     [('        action = "re-invite"\n        expire_links_of(conn, acct.account_id, now)\n    _, token, _', '        action = "re-invite"\n    _, token, _')],
     DM_TESTS),
    ("oa-i3", "a person offered a device is made an Instance Admin", IT,
     [('address[:NAME_MAX], admin=False,', 'address[:NAME_MAX], admin=True,')], DM_TESTS),
    ("oa-i4", "the mailed link signs its opener in", IT,
     [('new_link(conn, "invite", acct.account_id, now, INVITE_LIFETIME_S)\n    audit(conn, now, action, acct.account_id, "offered',
       'new_link(conn, "signin", acct.account_id, now, INVITE_LIFETIME_S)\n    audit(conn, now, action, acct.account_id, "offered')],
     DM_TESTS),
    ("oa-i5", "an apply that was refused still mails", "jobs/dm_http.py",
     [('        if out[0] == 202:  # the write has committed; a mail', '        if True:  # the write has committed; a mail')], DM_TESTS),
    ("oa-n1", "a core that cannot mail previews an offer to an address", M,
     [('            if not self.mails:\n                raise Refused("not_enabled")\n', '')], DM_TESTS),
    ("oa-n2", "a core that stopped mailing applies an offer to an address", M,
     [('        if address is not None and (invite is None or not self.mails):', '        if False:')], DM_TESTS),
    ("oa-n3", "an address is taken as it was written", M,
     [('            return identity_api.normalize_address(v)', '            identity_api.normalize_address(v)\n            return v')], DM_TESTS),
    ("oa-s1", "the schema takes an offer to both an account and an address, or to neither", G,
     [("CHECK ((account_id IS NULL) != (address IS NULL))", "CHECK (1)", "devices/migrations.py")], DM_TESTS),
    ("oa-s2", "the address of an offer can change", G,
     [('_OFFERS_FIXED.replace("account_id,", "account_id, address,")', '_OFFERS_FIXED', "devices/migrations.py")], DM_TESTS),
    ("of-s3", "an offer can be deleted, and its id used again", G,
     [("CREATE TRIGGER devices_offers_no_delete BEFORE DELETE ON devices_offers\n", "CREATE TRIGGER devices_offers_no_delete BEFORE DELETE ON devices_offers WHEN 0\n",
       "devices/migrations.py")], DM_TESTS),
    ("of-u1", "the apply of an offer does not use up its preview", M,
     [('            self._use(c, seq)\n            body = {"preview_id": f"prv-{seq}", "device_rev": devices_api.device_revision',
       '            body = {"preview_id": f"prv-{seq}", "device_rev": devices_api.device_revision')], DM_TESTS),
    ("of-u2", "the answer of an offer is not kept under the key", M,
     [('            c.execute("INSERT INTO jobs_dm_applies (actor, idem_key, preview_seq, body, created_at) "\n                      "VALUES (?, ?, ?, ?, ?)", (actor, idem, seq, canon(body), now))\n        except sqlite3.DatabaseError:',
       '        except sqlite3.DatabaseError:')], DM_TESTS),
    ("of-u3", "an offer whose audit cannot be written is kept", M,
     [('        except sqlite3.DatabaseError:\n            raise Refused("unavailable") from None\n        return 202, json.loads(canon(body))  # the bytes a replay of the key answers\n\n    # ---- the jobs',
       '        except sqlite3.DatabaseError:\n            return 202, {"job": None}\n        return 202, json.loads(canon(body))  # the bytes a replay of the key answers\n\n    # ---- the jobs')],
     DM_TESTS),
    ("of-b1", "an offer asks for the removal of the broker login of a device that is in use", M,
     [('        return device_id if op in NO_JOB else None', '        return device_id')], DM_TESTS),
    # a Fleet Owner's withdrawal of an offer
    ("ow-a1", "an offer of another device is withdrawn", OF,
     [('WHERE seq = ? AND device_id = ?",', 'WHERE seq = ? OR device_id = ?",')], DM_TESTS),
    ("ow-a2", "an offer that is no longer pending is previewed for withdrawal", OF,
     [('    if state != "pending":\n        raise DevicesRefused(CLOSED[state])\n', '')], DM_TESTS),
    ("ow-a3", "an offer whose time is up is withdrawn", OF,
     [('    state = state_at(row[2], row[3], now)\n    if', '    state = row[2]\n    if')], DM_TESTS),
    ("ow-a4", "an apply looks at the offer only after the confirmation", M,
     [('        if op == WITHDRAW:\n            self._open_offer(c, device_id, json.loads(args)["offer_id"], now)\n', '')], DM_TESTS),
    ("ow-u1", "a withdrawal leaves the offer pending", OF,
     [('    seq, account_id = open_offer(conn, device_id, wanted, now)\n    _withdraw(conn, seq, now)\n',
       '    seq, account_id = open_offer(conn, device_id, wanted, now)\n')], DM_TESTS),
    ("ow-u2", "the entry of a withdrawal does not name the account", OF,
     [('"offer_withdrawn", fleet_id=fleet_id, device_id=device_id, account_id=account_id,',
       '"offer_withdrawn", fleet_id=fleet_id, device_id=device_id, account_id=None,')], DM_TESTS),
    # the end of a device's credentials withdraws its pending offer
    ("oe-w1", "a removed, revoked or lost device stays offered", OF,
     [('    if offered is not None:\n        _withdraw(conn, offered[0], now)\n        audit(', '    if False:\n        audit(')],
     DM_TESTS),
    ("oe-w2", "the withdrawal with the end of the credentials is not audited", OF,
     [('        audit(conn, now, actor, "offer_withdrawn", fleet_id=done["fleet"], device_id=device_id, account_id=offered[1],\n              preview_id=preview_id, offer_id=offer_id(offered[0]))\n    return done', '    return done')],
     DM_TESTS),
    ("oe-w3", "the entry of that withdrawal does not name the fleet the device was in", OF,
     [('"offer_withdrawn", fleet_id=done["fleet"],', '"offer_withdrawn", fleet_id=None,')], DM_TESTS),
    # ---- a Fleet Owner's move of a device to another fleet (jobs/dm.py, devices/store.py, devices/offers.py) ----
    ("mv-a1", "a device is moved into a fleet the caller is only a member of", A,
     [('Capability("fleet.move_into", "fleet", frozenset({"fleet_owner"})', 'Capability("fleet.move_into", "fleet", frozenset({"fleet_owner", "fleet_member"})')], DM_TESTS),
    ("mv-a2", "an Instance Admin moves a device into any fleet", A,
     [('Capability("fleet.move_into", "fleet", frozenset({"fleet_owner"})', 'Capability("fleet.move_into", "fleet", frozenset({"fleet_owner", "instance_admin"})')], DM_TESTS),
    ("mv-a3", "a preview does not ask who owns the destination", M,
     [('        access.authorize(c, ref, "fleet.move_into", to, now=now)\n        self._nothing_open', '        self._nothing_open')], DM_TESTS),
    ("mv-a4", "an apply does not ask who owns the destination again", M,
     [('            access.authorize(c, ref, "fleet.move_into", to, now=now)\n            if kept', '            if kept')], DM_TESTS),
    ("mv-r1", "a preview says nothing of an assignment the move would end", M,
     [('        if assignee is not None and not devices_api.may_hold(c, to, assignee):\n            raise Refused("not_enabled")', '        if False:\n            raise Refused("not_enabled")')], DM_TESTS),
    ("mv-r2", "an assignee who left the destination is moved with the device", M,
     [('            if kept is not None and not devices_api.may_hold(c, to, kept):', '            if False:'),
      ('        except devices_api.DevicesRefused as e:\n            raise Refused(e.code) from None\n        except sqlite3.DatabaseError:', '        except sqlite3.DatabaseError:')], DM_TESTS),
    ("mv-r3", "an account of any fleet may hold the moved device", V,
     [('"SELECT 1 FROM devices_v_fleet_principals WHERE fleet_id = ? AND account_id = ?"', '"SELECT 1 FROM devices_v_fleet_principals WHERE ? IS NOT NULL AND account_id = ?"')], DM_TESTS),
    ("mv-r4", "a device with an open job is previewed for a move", M,
     [('        self._nothing_open(c, device_id)\n        assignee =', '        assignee =')], DM_TESTS),
    ("mv-r5", "a job opened since the preview goes with the device", M,
     [('            self._nothing_open(c, device_id)\n        if token is None', '        if token is None')], DM_TESTS),
    ("mv-r6", "a job already sent does not keep a device from a move", M,
     [("SELECT 1 FROM jobs_jobs WHERE device = ? AND state IN ('accepted', 'dispatched', 'running') LIMIT 1", "SELECT 1 FROM jobs_jobs WHERE device = ? AND state IN ('accepted') LIMIT 1")], DM_TESTS),
    ("mv-r7", "a move to the fleet the device is in is taken", M,
     [(' or _ID.fullmatch(to) is None or to == fleet:', ' or _ID.fullmatch(to) is None:')], DM_TESTS),
    ("mv-r8", "the module's own move takes a device whose credentials ended", V,
     [('    if row[1] != "active":\n        raise DevicesRefused("device_revoked")\n    assignee', '    assignee')], DM_TESTS),
    ("mv-r9", "the module's own move takes an assignee who may not hold the device there", V,
     [('    if assignee is not None and not may_hold(conn, fleet_id, assignee):', '    if False:')], DM_TESTS),
    ("mv-w1", "a move leaves the pending offer of the device open", OF,
     [('    return _with_offer(conn, device_id, store.move(conn, device_id, fleet_id, now, actor, preview_id), now, actor,\n                       preview_id)', '    return store.move(conn, device_id, fleet_id, now, actor, preview_id)')], DM_TESTS),
    ("mv-u1", "a move does not name the fleet the device left", V,
     [('"device_moved", fleet_id=fleet_id, from_fleet_id=row[0],', '"device_moved", fleet_id=fleet_id, from_fleet_id=fleet_id,')], DM_TESTS),
    ("mv-u2", "the owners of the fleet left do not read the move", V,
     [('" WHERE fleet_id = ? OR from_fleet_id = ?", (fleet_id, fleet_id)', '" WHERE fleet_id = ?", (fleet_id,)')], DM_TESTS),
    ("mv-u3", "a move does not raise the device's revision", V,
     [('    rev = bump_revision(conn, device_id, now)\n    seq = audit(', '    rev = int(revision(conn, device_id))\n    seq = audit(')], DM_TESTS),
    ("mv-s1", "any entry of the log can name a fleet left, and a move none", G,
     [("WHEN (NEW.action = 'device_moved') != (NEW.from_fleet_id IS NOT NULL)", "WHEN 0", "devices/migrations.py")], DM_TESTS),
    # ---- the offered account's list and decline (devices/offer_answers.py) ----
    ("an-a1", "the list shows the open offers of every account", OA,
     [('"WHERE o.account_id = ? AND o.state', '"WHERE (o.account_id = ? OR 1) AND o.state')], OA_TESTS),
    ("an-a2", "an account declines an offer made to another", OA,
     [('"WHERE o.seq = ? AND o.account_id = ?"', '"WHERE o.seq = ? AND (o.account_id = ? OR 1)"')], OA_TESTS),
    ("an-a3", "an agent token declines an offer made to its account", A,
     [('Capability("assignment_offers.answer", "account", frozenset({"self"}), content=False, served=True, source="core",\n               write=True)',
       'Capability("assignment_offers.answer", "account", frozenset({"self"}), content=False, served=True, source="core",\n               area="fleet", write=True)')], OA_TESTS),
    ("an-a4", "a core that does not serve offers answers them", OA,
     [('        if not identity.assignment_offers:\n', '        if False:\n')], OA_TESTS),
    ("an-a5", "the offerer is shown by the account's address", OA,
     [('if not name or name.lower() == address else', 'if not name else')], OA_TESTS),
    ("an-s1", "an offer whose time is up is listed", OA, [(' AND o.expires_at > ? "', ' AND (o.expires_at > ? OR 1) "')], OA_TESTS),
    ("an-s2", "an offer that is not pending is listed", OA, [("AND o.state = 'pending' AND", "AND")], OA_TESTS),
    ("an-s3", "an offer no longer open is declined, or fails", OA,
     [('    if state != "pending":\n        raise', '    if False:\n        raise')], OA_TESTS),
    ("an-s4", "an offer whose time is up is declined", OA,
     [('state = offers.state_at(row[7], row[6], now)', 'state = row[7]')], OA_TESTS),
    ("an-k1", "a key used for another offer or operation answers the first one's answer", OA,
     [('        if seen[:2] != (operation, seq):\n', '        if False:\n')], OA_TESTS),
    ("an-k2", "a key used for another operation answers its answer", OA,
     [('if seen[:2] != (operation, seq)', 'if seen[1] != seq')], OA_TESTS),
    ("an-k3", "a key is shared by all callers", OA,
     [('WHERE account_id = ? "\n                        "AND idem_key', 'WHERE (account_id = ? OR 1) "\n                        "AND idem_key')], OA_TESTS),
    ("an-k4", "the answer is not kept under its key", OA,
     [("    conn.execute(\"INSERT INTO devices_offer_answers", "    0 and conn.execute(\"INSERT INTO devices_offer_answers")], OA_TESTS),
    ("an-u1", "a decline is not audited", OA,
     [('    audit(conn, now, account_id, "offer_declined"', '    0 and audit(conn, now, account_id, "offer_declined"')], OA_TESTS),
    ("an-u2", "the entry of a decline does not name the fleet", OA,
     [('"offer_declined", fleet_id=fleet_id', '"offer_declined", fleet_id=None')], OA_TESTS),
    ("an-c1", "the session lookup says offers are available though none can be accepted", "identity/service.py",
     [('"assignment_offers": "unavailable"}', '"assignment_offers": "available"}')], OA_TESTS),
    ("an-c2", "the session lookup names the capability without its configuration", "identity/service.py",
     [('        if capabilities is not None and self.assignment_offers is not None:', '        if capabilities is not None:')], OA_TESTS),
    ("an-m1", "a kept answer can be changed", "devices/migrations.py",
     [("SELECT RAISE(ABORT, 'answer_fixed');", "SELECT 1;")], OA_TESTS),
]


# One suite run's limit in seconds. MUTATION_TIMEOUT_S raises it where the runner is slow (a shared runner under load);
# 300 is the floor, so the variable can never lower it.
RUN_TIMEOUT_S = max(300, int(os.environ.get("MUTATION_TIMEOUT_S") or 0))


def base_targets():
    return os.environ.get("MUTATION_TESTS", "").split() or TESTS


def run_tests(tests=None):
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    targets = list(tests) if tests else base_targets()
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", *targets],
                           cwd=ROOT, capture_output=True, text=True, env=env, timeout=RUN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return 124, "FAILED (timeout: the suite hung under this mutant)"
    return p.returncode, p.stdout + p.stderr


def mutant_tests(m, cmap):
    """(node ids to run, None) for a mutant from the coverage map, or (None, why it keeps the jobs tests)."""
    locations = []
    for e in m[3]:
        f = e[2] if len(e) > 2 else m[2]
        text = (SRC / f).read_text("utf-8")
        if text.count(e[0]) != 1:
            return None, f"fallback: the text to replace is not found once in {f}"
        first, last = mutation_cov.locate(text, e[0], e[1])
        locations.append((mutation_cov.rel_key(f), first, last, mutation_cov.statement_lines(text, first, last)))
    return mutation_cov.select_tests(cmap, locations)


def main(argv):
    argv, all_tests = mutation_cov.all_tests_wanted(argv)
    count_only = "--count" in argv
    wanted = set(a for a in argv if a != "--count")
    unknown = wanted - {m[0] for m in MUTANTS}
    if unknown:
        print(f"unknown mutant ids: {sorted(unknown)}")
        return 2
    todo = mutation_select.select([m for m in MUTANTS if not wanted or m[0] in wanted], spans, ALWAYS)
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
    survived, tried = [], 0
    with tempfile.TemporaryDirectory() as tmp:
        cmap = None
        if all_tests:
            rc, out = run_tests()
        else:  # the control run is the same suite run, under the plugin that records which tests reach which lines
            rc, out, cmap, why = mutation_cov.control_run(ROOT, SRC, base_targets(), RUN_TIMEOUT_S, tmp)
            if cmap is None and rc == 0:
                print(f"fallback: every mutant keeps the jobs tests ({why})")
        if rc != 0:
            print("control run FAILED; no mutant was tried\n" + out[-3000:])
            return 1
        print("control run passed" + ("" if all_tests else f"; coverage map of {len(cmap or {})} source files"))
        if any(len(m) > 4 for m in todo):
            rc, out = run_tests(DM_TESTS)
            if rc != 0:
                print("control run of the device-management tests FAILED; no mutant was tried\n" + out[-3000:])
                return 1
            print("control run of the device-management tests passed")
        for m in todo:
            mid, desc, default_file, edits = m[:4]
            # A mutant with its own tests runs them whole: the coverage map covers the jobs tests only.
            own = list(m[4]) if len(m) > 4 else None
            files = sorted({e[2] if len(e) > 2 else default_file for e in edits})
            backups = {}
            if own is not None:
                tests, note = own, None
            else:
                tests, note = (None, None) if all_tests else mutant_tests((mid, desc, default_file, edits), cmap)
            if note:
                print(f"{mid}: {note}")
            try:
                for f in files:
                    b = pathlib.Path(tmp) / f"{mid}-{f.replace('/', '_')}"
                    shutil.copy2(SRC / f, b)
                    backups[f] = b
                for e in edits:
                    old, new = e[0], e[1]
                    f = e[2] if len(e) > 2 else default_file
                    # a fourth member: how many times the text occurs (a trigger that step 5 makes again as steps 1
                    # and 2 made it is mutated in every copy, or the mutant would only change a replaced one)
                    want = e[3] if len(e) > 3 else 1
                    text = (SRC / f).read_text("utf-8")
                    n = text.count(old)
                    if n != want:
                        raise SystemExit(f"{mid}: the text to replace occurs {n} times in {f}, expected {want}")
                    (SRC / f).write_text(text.replace(old, new), "utf-8")
                for f in files:
                    if filecmp.cmp(SRC / f, backups[f], shallow=False):
                        raise SystemExit(f"{mid}: the edit did not change {f}")
                t0 = time.monotonic()
                rc, out = run_tests(tests)
                killed, how, rc = mutation_cov.settle(tests is not None and own is None, rc, lambda: run_tests()[0])
                took = time.monotonic() - t0
            finally:
                for f, b in backups.items():
                    shutil.copy2(b, SRC / f)
                    if not filecmp.cmp(SRC / f, b, shallow=False):
                        raise SystemExit(f"{mid}: {f} was not restored")
            tried += 1
            if not killed:
                survived.append(mid)
                print(f"SURVIVED {mid}: {desc} [{mutation_cov.describe(tests)}; {took:.1f}s]")
            elif how:
                print(f"killed   {mid}: {desc} (on re-run: {len(tests)} tests did not reach it) [{took:.1f}s]")
                print(f"{mid}: map gap, the narrowed tests that missed the kill: {' '.join(tests)}")
            else:
                print(f"killed   {mid}: {desc} [{mutation_cov.describe(tests)}; {took:.1f}s]")
    if survived:
        print(f"{len(survived)} of {tried} mutant(s) survived: {' '.join(survived)}")
        return 1
    print(f"every mutant was killed ({tried} of {tried})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
