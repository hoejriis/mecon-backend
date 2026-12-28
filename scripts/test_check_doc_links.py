"""Tests for the absolute-link rules of scripts/check_doc_links.py (forge links and GitHub mirror links)."""

import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from check_doc_links import absolute_problems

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


if __name__ == "__main__":
    unittest.main()
