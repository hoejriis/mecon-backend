"""Tests for scripts/release_next.py: the release decision, with no git or network."""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from release_next import (
    Plan,
    Repo,
    latest_tag,
    newest_state,
    next_version,
    parse_tag,
    plan,
    release_as,
    tag_message,
)

SHA = "0a3cde5696ddedbe4b2cf7c821133ad4d4482d3c"
NOW = 1_800_000_000
HOUR = 3600


def repo(
    tags=("v0.9.43",),
    tag_age=3 * HOUR,
    commits=(("CI: a", ""),),
    gate="success",
    rows=None,
):
    if rows is None:
        rows = [] if gate is None else [{"id": 7, "context": "gate", "status": gate}]
    return Repo(
        tags=list(tags),
        tag_time=lambda t: NOW - tag_age,
        commits_since=lambda tag, sha: list(commits),
        statuses=lambda sha: rows,
    )


class Versions(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(parse_tag("v0.9.43"), (0, 9, 43))
        for bad in ("0.9.43", "v0.9", "v0.9.43-rc1", "v0.9.x", "xv0.9.43"):
            self.assertIsNone(parse_tag(bad), bad)

    def test_latest_is_numeric_not_text(self):
        self.assertEqual(
            latest_tag(["v0.9.9", "v0.9.43", "v0.10.0-rc", "junk"]), (0, 9, 43)
        )
        self.assertEqual(latest_tag(["v0.9.43", "v0.10.0"]), (0, 10, 0))
        self.assertIsNone(latest_tag(["junk"]))

    def test_bump_third(self):
        self.assertEqual(next_version((0, 9, 43), ["no trailer"]), (0, 9, 44))

    def test_release_as_taken_as_is(self):
        self.assertEqual(
            next_version((0, 9, 43), ["x\n\nRelease-As: 0.9.50\n"]), (0, 9, 50)
        )
        self.assertEqual(next_version((0, 9, 43), ["Release-As: v0.9.44"]), (0, 9, 44))

    def test_release_as_highest_wins(self):
        self.assertEqual(
            release_as(["Release-As: 0.9.50", "Release-As: 0.9.47"], (0, 9, 43)),
            (0, 9, 50),
        )

    def test_release_as_only_third_number(self):
        for other in ("0.10.0", "1.0.0", "1.9.50", "0.8.99", "0.9.43", "0.9.1"):
            self.assertIsNone(release_as([f"Release-As: {other}"], (0, 9, 43)), other)
            self.assertEqual(
                next_version((0, 9, 43), [f"Release-As: {other}"]), (0, 9, 44), other
            )

    def test_release_as_allowed_beats_ignored(self):
        self.assertEqual(
            release_as(["Release-As: 1.0.0", "Release-As: 0.9.45"], (0, 9, 43)),
            (0, 9, 45),
        )

    def test_release_as_must_be_own_line(self):
        self.assertIsNone(release_as(["see Release-As: 1.0.0 later"], (0, 9, 43)))


class GateState(unittest.TestCase):
    def test_newest_by_id_not_order(self):
        rows = [
            {"id": 9, "context": "gate", "status": "failure"},
            {"id": 3, "context": "gate", "status": "success"},
        ]
        self.assertEqual(newest_state(rows), "failure")
        self.assertEqual(newest_state(list(reversed(rows))), "failure")

    def test_other_contexts_ignored(self):
        rows = [
            {"id": 9, "context": "gate/plan", "status": "success"},
            {"id": 1, "context": "gate", "status": "pending"},
        ]
        self.assertEqual(newest_state(rows), "pending")

    def test_missing(self):
        self.assertIsNone(
            newest_state([{"id": 1, "context": "verdict/core", "status": "success"}])
        )

    def test_state_field_fallback(self):
        self.assertEqual(
            newest_state([{"id": 1, "context": "gate", "state": "success"}]), "success"
        )


class Decide(unittest.TestCase):
    def test_tags_when_all_hold(self):
        p = plan(repo(commits=[("CI: a", ""), ("Docs: b", "")]), SHA, NOW)
        self.assertEqual((p.action, p.version, p.last), ("tag", "v0.9.44", "v0.9.43"))
        self.assertEqual(p.notes, ["CI: a", "Docs: b"])

    def test_gate_must_be_success(self):
        for state in ("failure", "pending", "error", None):
            p = plan(repo(gate=state), SHA, NOW)
            self.assertEqual(p.action, "skip", state)
            self.assertIn("gate", p.reason)

    def test_manual_does_not_bypass_gate(self):
        self.assertEqual(
            plan(repo(gate="failure"), SHA, NOW, manual=True).action, "skip"
        )

    def test_newer_failure_beats_older_success(self):
        rows = [
            {"id": 2, "context": "gate", "status": "success"},
            {"id": 5, "context": "gate", "status": "failure"},
        ]
        self.assertEqual(plan(repo(rows=rows), SHA, NOW).action, "skip")

    def test_nothing_unreleased(self):
        p = plan(repo(commits=[]), SHA, NOW)
        self.assertEqual(p.action, "skip")
        self.assertIn("nothing unreleased", p.reason)

    def test_nothing_unreleased_even_manual(self):
        self.assertEqual(plan(repo(commits=[]), SHA, NOW, manual=True).action, "skip")

    def test_throttle(self):
        p = plan(repo(tag_age=2 * HOUR - 1), SHA, NOW)
        self.assertEqual(p.action, "skip")
        self.assertIn("throttle", p.reason)

    def test_throttle_boundary_tags(self):
        self.assertEqual(plan(repo(tag_age=2 * HOUR), SHA, NOW).action, "tag")

    def test_throttle_custom_min_age(self):
        self.assertEqual(
            plan(repo(tag_age=10 * 60), SHA, NOW, min_age=5 * 60).action, "tag"
        )

    def test_manual_skips_throttle(self):
        self.assertEqual(plan(repo(tag_age=60), SHA, NOW, manual=True).action, "tag")

    def test_no_tags(self):
        self.assertEqual(plan(repo(tags=["junk"]), SHA, NOW).action, "skip")

    def test_release_as_in_commit_body(self):
        p = plan(repo(commits=[("Bump", "Release-As: 0.9.50")]), SHA, NOW)
        self.assertEqual(p.version, "v0.9.50")
        self.assertNotIn("ignored", p.reason)

    def test_release_as_outside_rule_tags_normally_and_says_so(self):
        p = plan(
            repo(commits=[("Bump", "Release-As: 0.10.0"), ("x", "Release-As: 1.0.0")]),
            SHA,
            NOW,
        )
        self.assertEqual((p.action, p.version), ("tag", "v0.9.44"))
        self.assertIn("Release-As v0.10.0, v1.0.0 ignored", p.reason)


class GateContext(unittest.TestCase):
    """The context read here is the one scripts/ci_gate.py posts."""

    @unittest.skipUnless(
        (pathlib.Path(__file__).parent / "ci_gate.py").exists(),
        "ci_gate.py not merged yet",
    )
    def test_same_context_as_gate_check(self):
        import ci_gate
        import release_next

        self.assertEqual(release_next.GATE_CONTEXT, ci_gate.GATE)


class Message(unittest.TestCase):
    def test_lists_subjects(self):
        p = Plan(
            "tag",
            "",
            SHA,
            version="v0.9.44",
            last="v0.9.43",
            notes=["CI: a", "Docs: b"],
        )
        msg = tag_message(p)
        self.assertTrue(msg.startswith("v0.9.44\n"))
        self.assertIn("Changes since v0.9.43:", msg)
        self.assertIn("- CI: a\n- Docs: b\n", msg)


if __name__ == "__main__":
    unittest.main()


class MainGuards(unittest.TestCase):
    """main() must not create a local tag it cannot push."""

    def run_main(self, env):
        import os
        import tempfile
        from unittest import mock

        import release_next

        calls = []
        tag_plan = Plan("tag", "r", SHA, version="v0.9.44", last="v0.9.43", notes=["a"])
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("not a real key\n")
        full = {"GITHUB_ACTIONS": "true", "RELEASE_TAG_KEY_FILE": f.name, **env}
        try:
            with (
                mock.patch.dict(os.environ, full, clear=False),
                mock.patch.object(release_next, "git", return_value=SHA + "\n"),
                mock.patch.object(release_next, "live_repo", return_value=None),
                mock.patch.object(release_next, "plan", return_value=tag_plan),
                mock.patch.object(
                    release_next.subprocess,
                    "run",
                    side_effect=lambda *a, **k: calls.append(a[0]),
                ),
            ):
                os.environ.pop(
                    "RELEASE_TAG_SSH_URL", None
                ) if "RELEASE_TAG_SSH_URL" not in env else None
                rc = release_next.main(["tag", "--sha", SHA])
        finally:
            os.unlink(f.name)
        return rc, calls

    def test_key_without_ssh_url_makes_no_tag(self):
        rc, calls = self.run_main({})
        self.assertEqual(rc, 1)
        self.assertEqual(calls, [])

    def test_key_with_ssh_url_tags_then_pushes(self):
        rc, calls = self.run_main(
            {
                "RELEASE_TAG_SSH_URL": "ssh://example.invalid/x.git",
                "RELEASE_TAG_KNOWN_HOSTS_FILE": "/dev/null",
            }
        )
        self.assertEqual(rc, 0)
        self.assertEqual([c[1] for c in calls], ["tag", "-c"])
