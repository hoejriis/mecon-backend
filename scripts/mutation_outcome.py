#!/usr/bin/env python3
"""Run a mutation command and record how it ended (Issue #210).

    mutation_outcome.py --job "mutation (3/10)" --out DIR -- python scripts/mutation.py ...

The command's output passes through unchanged and its exit code is this script's exit code, so a pull request's
shard behaves as before. On the side, one JSON file per job lands in DIR, named after the job:

    {"job": "mutation (3/10)", "rc": 1, "kind": "survivors", "detail": "2 survived: m_a, m_b"}

`kind` is one of: ok (exit 0); survivors (a mutant survived); inconclusive (a mutant's run ended without a named
failing test); control (the unmutated control or baseline run failed, so no mutant was judged); load (that control
or baseline run timed out: the runner, not the code); failed (a non-zero exit with none of those in the output).
The scheduled and manual full-set runs upload DIR as an artifact and `ci_nightly_report.py` turns the files of a
red run into one Issue.

Standard library only. The output patterns are the runners' own summary lines: the Python runners
(`N mutant(s) survived:`, `survivors:`, `SURVIVED`, `NO NAMED FAILURE`, `control run ... FAIL`), the contracts
checks (`survivors: ...; inconclusive: ...; baseline after: FAILS`) and the Reader's `SURVIVED`/`INCONCLUSIVE` lines.
"""
import argparse
import json
import os
import re
import subprocess
import sys

TAIL_LINES = 400

SURVIVOR_LINE = re.compile(r"^(?:SURVIVED (\S+)|(\S+): SURVIVED\b)")
INCONCLUSIVE_LINE = re.compile(r"^INCONCLUSIVE (\S+)|^(\S+): (?:.*NO NAMED FAILURE|NO VERDICT)")
PY_SUMMARY = re.compile(r"^(\d+) mutant\(s\) survived: (.*)$")
RB_SUMMARY = re.compile(r"^survivors: (.*)$")
NODE_SUMMARY = re.compile(r"survivors: (.*?); inconclusive: (.*?); baseline after: (passes|FAILS)")
# The runners' own control and baseline failure lines: the Python runners (core, capture, coverage, processing,
# reader-backend), the connector (baseline), the contracts checks and the Reader.
CONTROL_FAIL = re.compile(r"control run FAILED|control run \(unmutated\) fails|control run FAILS|baseline after: FAILS"
                          r"|^baseline fails|restored; baseline FAILS|control failed; aborting|^CONTROL FAILED")
# A control or baseline run that ran out of time, as the runners print it after the control failure line; a test
# name or traceback that merely mentions a timeout does not count.
TIMEOUT = re.compile(r"timeout: the suite hung|^timeout$|^CONTROL FAILED \(timeout|\(timeout: ", re.M)
SCRIPT_FAIL = re.compile(r"^FAIL (\S+\.mjs)$")


def _ids(text):
    return [x.strip() for x in re.split(r"[,\s]+", text.strip()) if x.strip() and x.strip() != "none"]


def classify(rc, text):
    """(kind, detail) from the exit code and the command's output."""
    if rc == 0:
        return "ok", ""
    lines = text.splitlines()
    survivors, inconclusive, scripts = [], [], []
    for ln in lines:
        s = ln.strip()
        m = SURVIVOR_LINE.match(s)
        if m:
            survivors.append((m.group(1) or m.group(2)).rstrip(":"))
        m = INCONCLUSIVE_LINE.match(s)
        if m:
            inconclusive.append((m.group(1) or m.group(2)).rstrip(":"))
        m = PY_SUMMARY.match(s)
        if m:
            survivors.extend(_ids(m.group(2)))
        m = RB_SUMMARY.match(s)
        if m:
            survivors.extend(_ids(m.group(1)))
        m = NODE_SUMMARY.search(s)
        if m:
            survivors.extend(_ids(m.group(1)))
            inconclusive.extend(_ids(m.group(2)))
        m = SCRIPT_FAIL.match(s)
        if m:
            scripts.append(m.group(1))
    survivors = sorted(set(survivors))
    inconclusive = sorted(set(inconclusive))
    if survivors or inconclusive:
        parts = []
        if survivors:
            parts.append(f"{len(survivors)} survived: {', '.join(survivors)}")
        if inconclusive:
            parts.append(f"{len(inconclusive)} inconclusive: {', '.join(inconclusive)}")
        kind = "survivors" if survivors else "inconclusive"
        return kind, "; ".join(parts)
    control = [i for i, ln in enumerate(lines) if CONTROL_FAIL.search(ln.strip())]
    if control:
        after = "\n".join(ln.strip() for ln in lines[control[-1]:])
        if TIMEOUT.search(after):
            return "load", "the control or baseline run timed out: " + lines[control[-1]].strip()[:200]
        return "control", "the control or baseline run failed: " + lines[control[-1]].strip()[:200]
    if scripts:
        return "failed", "scripts failed: " + ", ".join(scripts)
    tail = [ln.strip() for ln in lines if ln.strip()][-3:]
    return "failed", f"exit {rc}, no survivor or control line in the output; last lines: " + " | ".join(tail)[:300]


def safe_name(job):
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", job).strip("_") or "job"


def run(cmd, job, out_dir, env=None):
    """Run cmd, stream its output, classify, write DIR/<job>.json, return its exit code."""
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace",
                            env=env, bufsize=1)
    tail = []
    for line in proc.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
        tail.append(line)
        if len(tail) > TAIL_LINES:
            del tail[0]
    rc = proc.wait()
    # The record is a side channel: a problem writing it must never change the exit code the shard reports.
    try:
        kind, detail = classify(rc, "".join(tail))
        os.makedirs(out_dir, exist_ok=True)
        path = os.path.join(out_dir, safe_name(job) + ".json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump({"job": job, "rc": rc, "kind": kind, "detail": detail}, f)
        print(f"mutation_outcome: {job}: {kind}" + (f" ({detail})" if detail else "") + f" -> {path}")
    except Exception as e:  # noqa: BLE001
        print(f"mutation_outcome: could not record the outcome of {job}: {e}")
    return rc


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--job", required=True, help="the job's display name, as the forge shows it")
    p.add_argument("--out", required=True, help="directory for the outcome file")
    p.add_argument("cmd", nargs=argparse.REMAINDER, help="-- command to run")
    a = p.parse_args(argv)
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    if not cmd:
        p.error("no command given after --")
    return run(cmd, a.job, a.out)


if __name__ == "__main__":
    sys.exit(main())
