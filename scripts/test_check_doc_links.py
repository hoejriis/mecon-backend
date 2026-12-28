"""Tests for the absolute-link rules of scripts/check_doc_links.py (forge links and GitHub mirror links)."""

import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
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

    def test_only_markdown_files(self):
        self.assertEqual(number_problems("draft.4 2026-12-24", "docs/x.service"), [])


if __name__ == "__main__":
    unittest.main()
