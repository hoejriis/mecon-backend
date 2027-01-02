"""The core, the Reader facade and the coverage service each carry jsonlog.py; the core and the facade also each carry
accesslog.py and logring.py: separate packages, so copies. The copies are identical."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORE, COVERAGE, FACADE = "core/src/mecon_core", "coverage/src/mecon_coverage", "reader-backend/src/mecon_reader_backend"
COPIES = {"jsonlog.py": (CORE, COVERAGE, FACADE), "accesslog.py": (CORE, FACADE), "logring.py": (CORE, FACADE)}


class JsonlogCopies(unittest.TestCase):
    def test_the_copies_are_identical(self):
        for file, packages in COPIES.items():
            first, *others = [(ROOT / p / file).read_text("utf-8") for p in packages]
            for name, text in zip(packages[1:], others):
                self.assertEqual(text, first, f"{name}/{file} differs from {packages[0]}/{file}: change every copy")


if __name__ == "__main__":
    unittest.main()
