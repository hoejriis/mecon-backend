"""Tests for the absolute-link rules of scripts/check_doc_links.py (forge links and GitHub mirror links)."""

import contextlib
import io
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import check_doc_links
from check_doc_links import absolute_problems, number_problems

MIRROR = "https://github.com/hoejriis/mecon-backend"
FORGE = "https://git.deimos.dk/hoejriis/mecon-backend"


class AbsoluteLinks(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self._tmp.name)
        (self.root / "docs").mkdir()
        (self.root / "docs" / "A.md").write_text("# Title\n\n## Second part\n", encoding="utf8")
        self.addCleanup(self._tmp.cleanup)

    def check(self, text, anchors=False):
        return absolute_problems(text, self.root, anchors)

    def test_forge_tracker_paths_allowed(self):
        for tail in ("issues", "issues/12", "pulls", "pulls/3", "actions", "actions/runs/9", "releases", "releases/tag/v1"):
            self.assertEqual(self.check(f"[x]({FORGE}/{tail})"), [], tail)

    def test_forge_documentation_and_repo_links_refused(self):
        for tail in ("", "/src/branch/main/docs/A.md", "/raw/branch/main/x", "/issuesx", "/wiki"):
            found = self.check(f"[x]({FORGE}{tail})")
            self.assertEqual(len(found), 1, tail)
            self.assertEqual(found[0][0], 1)

    def test_bare_host_refused_and_clone_url_in_code_block_refused(self):
        self.assertEqual(len(self.check("The forge (git.deimos.dk) is closed.")), 1)
        self.assertEqual(len(self.check("```\ngit clone https://git.deimos.dk/hoejriis/mecon-backend.git\n```")), 1)

    def test_line_number_reported(self):
        self.assertEqual(self.check(f"ok\nok\n[x]({FORGE})")[0][0], 3)

    def test_mirror_link_to_existing_file_and_folder(self):
        self.assertEqual(self.check(f"[a]({MIRROR}/blob/main/docs/A.md) [d]({MIRROR}/tree/main/docs)"), [])

    def test_mirror_link_to_missing_path_refused(self):
        self.assertEqual(len(self.check(f"[a]({MIRROR}/blob/main/docs/Missing.md)")), 1)
        self.assertEqual(len(self.check(f"[a]({MIRROR}/blob/main/../outside)")), 1)

    def test_mirror_blob_tree_mismatch_refused(self):
        self.assertEqual(len(self.check(f"[a]({MIRROR}/tree/main/docs/A.md)")), 1)
        self.assertEqual(len(self.check(f"[a]({MIRROR}/blob/main/docs)")), 1)

    def test_mirror_anchor_checked_only_with_flag(self):
        link = f"[a]({MIRROR}/blob/main/docs/A.md#no-such-heading)"
        self.assertEqual(self.check(link), [])
        self.assertEqual(len(self.check(link, anchors=True)), 1)
        self.assertEqual(self.check(f"[a]({MIRROR}/blob/main/docs/A.md#second-part)", anchors=True), [])

    def test_other_github_repos_not_checked(self):
        self.assertEqual(self.check("[m](https://github.com/hoejriis/MeshContinuum/blob/main/docs/X.md)"), [])

    def test_mirror_reporting_channels_allowed(self):
        # The two GitHub URLs for people without a forge account are intended exceptions to "tracker links stay on the forge".
        self.assertEqual(self.check(f"[i]({MIRROR}/issues) [s]({MIRROR}/security/advisories/new)"), [])

    def test_trailing_punctuation_ignored(self):
        self.assertEqual(self.check(f"See {MIRROR}/blob/main/docs/A.md."), [])
        self.assertEqual(self.check(f"See {FORGE}/issues."), [])


class NumbersInProse(unittest.TestCase):
    def test_draft_number_refused_outside_contracts(self):
        for rel in ("README.md", "docs/A.md", "core/README.md", "reader-backend/README.md"):
            for text in ("version `1.0.0-draft.4`", "see draft.3", "Draft.12 adds", "at DRAFT.7"):
                found = number_problems(f"ok\n{text}\n", rel)
                self.assertEqual([n for n, _ in found], [2], (rel, text))

    def test_draft_number_allowed_under_contracts(self):
        self.assertEqual(number_problems("Version `1.0.0-draft.4`", "contracts/broker/v1/README.md"), [])

    def test_draft_word_without_number_allowed(self):
        self.assertEqual(number_problems("A published draft, one draft behind; drafts: a draft. 2 more.", "docs/A.md"), [])

    def test_date_refused_in_docs(self):
        self.assertEqual(len(number_problems("As of 2026-12-24 it ran.", "docs/A.md")), 1)
        self.assertEqual(len(number_problems("a\nb 2027-01-01", "docs/sub/B.md")), 1)

    def test_date_allowed_outside_docs_and_in_changelog(self):
        self.assertEqual(number_problems("2026-12-24", "README.md"), [])
        self.assertEqual(number_problems("2026-12-24", "capture/README.md"), [])
        self.assertEqual(number_problems("2026-12-24", "docs/CHANGELOG.md"), [])

    def test_date_allowed_in_declared_historical_record(self):
        self.assertEqual(number_problems("# T\n\n**Historical record.** Dates are evidence.\n\nPassed on 2026-11-19.", "docs/OLD.md"), [])
        # the marker must open a line; a mention inside a sentence does not exempt the file
        self.assertEqual(len(number_problems("It is not a **Historical record.** 2026-11-19", "docs/OLD.md")), 1)

    def test_longer_digit_runs_are_not_dates(self):
        self.assertEqual(number_problems("id 12026-12-241 and 2026-12-2412", "docs/A.md"), [])

    def test_tracker_number_refused_in_prose(self):
        for text in ("as decided (Issue #12).", "see #1234", "(Issue\n  #554): later", "Issue 12 says", "PR 9"):
            with self.subTest(text=text):
                self.assertEqual(len(number_problems(text, "core/README.md")), 1)

    def test_tracker_number_allowed_in_code_anchors_and_changelog(self):
        for text in ("`#12`", "```\n#12\n```", "navy `#123456` or #0D1736", "[x](a.md#12)", "[x](#12)", "&#39;", "# 12 rules", "Issue template"):
            with self.subTest(text=text):
                self.assertEqual(number_problems(text, "docs/A.md"), [])
        self.assertEqual(number_problems("- a fix (#12)", "docs/CHANGELOG.md"), [])

    def test_only_markdown_files(self):
        self.assertEqual(number_problems("draft.4 2026-12-24", "docs/x.service"), [])


class RelativeLinks(unittest.TestCase):
    def run_main(self, text, *args):
        """main() over one file README.md holding `text`, in a repository of its own."""
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            (root / "README.md").write_text(text, encoding="utf8")
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            subprocess.run(["git", "add", "README.md"], cwd=root, check=True)
            out = io.StringIO()
            with mock.patch.object(check_doc_links, "ROOT", root), contextlib.redirect_stdout(out):
                code = check_doc_links.main(list(args))
            return code, out.getvalue()

    def test_anchor_in_the_same_file(self):
        self.assertEqual(self.run_main("# A\n\n## Decided\n\n[x](#decided)\n", "--anchors")[0], 0)
        code, out = self.run_main("# A\n\n## Decided\n\n[x](#decided-2026-12-02)\n", "--anchors")
        self.assertEqual(code, 1)
        self.assertIn("README.md:5: no heading for #decided-2026-12-02 in README.md", out)
        self.assertEqual(self.run_main("# A\n\n[x](#nothing)\n")[0], 0)

    def test_missing_file(self):
        self.assertEqual(self.run_main("[x](gone.md)\n")[0], 1)


if __name__ == "__main__":
    unittest.main()
