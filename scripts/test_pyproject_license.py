"""Every component's pyproject.toml gives its license as an SPDX string, and asks for a setuptools that reads it.

setuptools drops the table form (`license = { text = "..." }`) on 2027-02-18, and the build requirement has no upper
bound, so the first build after that would fail (Issue #538). setuptools reads the string from 77.0.3 on. Read as text:
the gate's own Python may have no TOML parser."""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = sorted(ROOT.glob("*/pyproject.toml"))


def problems(text: str) -> list[str]:
    out = []
    if not re.search(r'^license = "[^"]+"$', text, re.M) or re.search(r"^\[project\.license\]", text, re.M):
        out.append('the license is not an SPDX string (license = "Apache-2.0")')
    got = re.search(r'^requires = \["setuptools>=(\d+)[.\d]*"\]$', text, re.M)
    if got is None or int(got.group(1)) < 77:
        out.append('the build does not require setuptools>=77.0.3, the first that reads the string')
    return out


class PyprojectLicense(unittest.TestCase):
    def test_every_component(self):
        self.assertGreaterEqual(len(FILES), 6)
        self.assertEqual({}, {str(f.relative_to(ROOT)): p for f in FILES if (p := problems(f.read_text("utf-8")))})

    def test_the_check_finds_each_fault(self):
        good = '[build-system]\nrequires = ["setuptools>=77.0.3"]\n[project]\nlicense = "Apache-2.0"\n'
        self.assertEqual([], problems(good))
        for bad in (good.replace('"Apache-2.0"', '{ text = "Apache-2.0" }'),
                    good.replace('license = "Apache-2.0"\n', '[project.license]\ntext = "Apache-2.0"\n'),
                    good.replace('license = "Apache-2.0"\n', ""),
                    good.replace("77.0.3", "68"), good.replace(">=77.0.3", "")):
            self.assertEqual(1, len(problems(bad)), bad)


if __name__ == "__main__":
    unittest.main()
