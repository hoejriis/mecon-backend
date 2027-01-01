"""Only the throwaway stack sets the flag that lets `mecon-core token mint` run (Issue #448).

Production runs the same core image, so a compose, env, unit or workflow file, an image or a runbook that named the flag
would let a shell there mint an agent token with no browser session. Every file of the repository is read, and the ones
that name it must be exactly the list below. It runs in the gate because that runs on every pull request; a change to
another deployment's files starts no core job. Standard library only.

Run from the repository root:   python3 -m unittest scripts/test_throwaway_flag.py"""
import os
import subprocess
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
FLAG = b"MECON_TEST_" + b"STACK"  # in two parts, so this file does not name it

SETS_IT = {"deploy/throwaway/compose.yml"}
READS_IT = {"core/src/mecon_core/cli.py", "core/src/mecon_core/tokens/commands.py"}
DESCRIBES_IT = {"core/README.md", "deploy/throwaway/README.md"}
TESTS_IT = {"core/tests/test_throwaway_stack.py", "core/tests/test_token_mint_command.py"}


def naming(root):
    """Every file under git's control, or new and not ignored, that names the flag."""
    out = subprocess.run(["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                         check=True, capture_output=True).stdout
    found = set()
    for name in filter(None, out.decode("utf-8").split("\0")):
        path = os.path.join(root, name)
        if os.path.isfile(path):
            with open(path, "rb") as f:
                if FLAG in f.read():
                    found.add(name)
    return found


class ThrowawayFlag(unittest.TestCase):
    def test_no_file_but_the_listed_ones_names_the_flag(self):
        listed = SETS_IT | READS_IT | DESCRIBES_IT | TESTS_IT
        found = naming(ROOT)
        self.assertEqual(sorted(found - listed), [], "only deploy/throwaway/compose.yml may set the test stack's flag")
        self.assertEqual(sorted(listed - found), [], "listed here, but no longer names the flag: remove it")


if __name__ == "__main__":
    unittest.main()
