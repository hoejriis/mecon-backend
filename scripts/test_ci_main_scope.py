"""Tests of scripts/ci_main_scope.py with stubbed git and forge answers."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import ci_main_scope as s  # noqa: E402

HEAD = "a" * 40
PARENT = "b" * 40
PRHEAD = "c" * 40
TREE = "t" * 40
WF = "core"


class Env:
    """Stubbed git and forge answers; override fields per test."""

    def __init__(self, **kw):
        self.head = HEAD
        self.parents = f"{HEAD} {PARENT}"
        self.title = "Fix the thing (#42)"
        self.head_tree = TREE
        self.pr_tree = TREE
        self.have_pr_head = True
        self.pr = {"merged": True, "merge_commit_sha": HEAD, "merge_base": PARENT, "head": {"sha": PRHEAD}}
        self.statuses = [{"id": 1, "context": "core / test (pull_request)", "status": "success"},
                         {"id": 2, "context": "core / mutation-all (pull_request)", "status": "success"},
                         {"id": 3, "context": "images / build (pull_request)", "status": "failure"}]
        self.combined = {"state": "success"}
        self.api_error = False
        self.__dict__.update(kw)

    def git(self, *a):
        if a == ("rev-parse", "HEAD"):
            return self.head + "\n"
        if a[:3] == ("rev-list", "--parents", "-n"):
            return self.parents + "\n"
        if a[:2] == ("log", "-1"):
            return self.title + "\n"
        if a == ("rev-parse", "HEAD^{tree}"):
            return self.head_tree
        if a == ("rev-parse", f"{PRHEAD}^{{tree}}"):
            return self.pr_tree
        if a[0] == "cat-file":
            if self.have_pr_head:
                return ""
            raise RuntimeError("missing")
        if a[0] == "fetch":
            raise RuntimeError("no network")
        raise AssertionError(a)

    def api(self, path):
        if self.api_error:
            raise OSError("boom")
        if path == "/repos/o/r/pulls/42":
            return self.pr
        if path.startswith(f"/repos/o/r/commits/{PRHEAD}/statuses"):
            return self.statuses if "page=1" in path else []
        if path == f"/repos/o/r/commits/{PRHEAD}/status":
            return self.combined
        raise AssertionError(path)

    def run(self, event="push", ref="refs/heads/main", workflow=WF, sha=HEAD):
        return s.decide(event=event, ref=ref, repo="o/r", sha=sha, workflow=workflow, git=self.git, api=self.api)


class Scope(unittest.TestCase):
    def test_same_base_runs_only_the_subset(self):
        full, why = Env().run()
        self.assertFalse(full, why)

    def test_main_moved_under_the_pull_request_is_full(self):
        self.assertTrue(Env(pr={**Env().pr, "merge_base": "d" * 40}).run()[0])

    def test_different_tree_is_full(self):
        self.assertTrue(Env(pr_tree="u" * 40).run()[0])

    def test_api_error_is_full(self):
        self.assertTrue(Env(api_error=True).run()[0])

    def test_no_pr_number_is_full(self):
        self.assertTrue(Env(title="Direct commit to main").run()[0])
        self.assertTrue(Env(title="Mentions (#42) mid title").run()[0])

    def test_failed_pr_status_is_full(self):
        e = Env()
        e.statuses[1]["status"] = "failure"
        self.assertTrue(e.run()[0])

    def test_pending_status_is_full(self):
        e = Env()
        e.statuses[0]["status"] = "pending"
        self.assertTrue(e.run()[0])

    def test_another_workflows_failure_does_not_count(self):
        self.assertFalse(Env().run()[0])  # images / build failed in the fixture; core is judged alone

    def test_latest_status_per_context_wins(self):
        e = Env()
        e.statuses.append({"id": 9, "context": "core / test (pull_request)", "status": "failure"})
        self.assertTrue(e.run()[0])
        e = Env()
        e.statuses = [{"id": 1, "context": "core / test (pull_request)", "status": "failure"},
                      {"id": 5, "context": "core / test (pull_request)", "status": "success"}]
        self.assertFalse(e.run()[0])

    def test_unattributable_statuses_need_combined_success(self):
        self.assertFalse(Env(statuses=[], combined={"state": "success"}).run()[0])
        self.assertTrue(Env(statuses=[], combined={"state": "pending"}).run()[0])

    def test_not_a_push_to_main_is_full(self):
        self.assertTrue(Env().run(event="pull_request")[0])
        self.assertTrue(Env().run(ref="refs/tags/v1.2.3")[0])
        self.assertTrue(Env().run(event="schedule")[0])

    def test_unmerged_or_wrong_merge_commit_is_full(self):
        self.assertTrue(Env(pr={**Env().pr, "merged": False}).run()[0])
        self.assertTrue(Env(pr={**Env().pr, "merge_commit_sha": "e" * 40}).run()[0])

    def test_missing_head_sha_is_full(self):
        self.assertTrue(Env(pr={"merged": True, "head": {}}).run()[0])

    def test_unfetchable_pr_head_is_full(self):
        self.assertTrue(Env(have_pr_head=False).run()[0])

    def test_merge_commit_with_two_parents_is_full(self):
        self.assertTrue(Env(parents=f"{HEAD} {PARENT} {PRHEAD}").run()[0])

    def test_head_not_the_pushed_commit_is_full(self):
        self.assertTrue(Env().run(sha="f" * 40)[0])

    def test_more_than_six_pages_of_statuses_still_decide(self):
        def api(path):
            page = int(path.split("page=")[1].split("&")[0])
            if page == 8:
                return [{"id": 1000, "context": "late", "status": "success"}]
            if page > 8:
                return []
            # contexts repeat across pages; the highest id (the last full page) is the latest
            return [{"id": (page - 1) * s.PAGE + i + 1, "context": f"c{i}", "status": "failure" if page < 7 else "success"} for i in range(s.PAGE)]
        rows = s._latest_states(api, "o/r", HEAD)
        self.assertEqual(len(rows), s.PAGE + 1)
        self.assertTrue(all(rows[f"c{i}"] == "success" for i in range(s.PAGE)))
        self.assertEqual(rows["late"], "success")

    def test_newest_first_listing_keeps_the_highest_id(self):
        # The forge lists newest first: the success on page 1 has the highest id and must beat the
        # failures on later pages, past the old six-page cap.
        def api(path):
            page = int(path.split("page=")[1].split("&")[0])
            if page > 8:
                return []
            if page == 8:
                return [{"id": 1, "context": "c0", "status": "failure"}]
            return [{"id": 10000 - (page - 1) * s.PAGE - i, "context": f"c{i}",
                     "status": "success" if page == 1 else "failure"} for i in range(s.PAGE)]
        rows = s._latest_states(api, "o/r", HEAD)
        self.assertEqual(len(rows), s.PAGE)
        self.assertTrue(all(rows[f"c{i}"] == "success" for i in range(s.PAGE)))

    def test_more_than_the_page_cap_raises_doubt(self):
        def api(path):
            page = int(path.split("page=")[1].split("&")[0])
            return [{"id": (page - 1) * s.PAGE + i + 1, "context": f"c{page}-{i}", "status": "success"} for i in range(s.PAGE)]
        with self.assertRaises(s.Doubt):
            s._latest_states(api, "o/r", HEAD)


if __name__ == "__main__":
    unittest.main()
