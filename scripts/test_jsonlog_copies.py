"""The core, the Reader facade and the coverage service each carry jsonlog.py: the three copies are identical. The core and
the facade also each carry logring.py."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COPIES = ("core/src/mecon_core", "coverage/src/mecon_coverage", "reader-backend/src/mecon_reader_backend")


class JsonlogCopies(unittest.TestCase):
    def test_the_copies_are_identical(self):
        first, *others = [(ROOT / c / "jsonlog.py").read_text("utf-8") for c in COPIES]
        for name, text in zip(COPIES[1:], others):
            self.assertEqual(text, first, f"{name}/jsonlog.py differs from {COPIES[0]}/jsonlog.py: change all three")

    def test_the_log_ring_copies_are_identical(self):
        core, facade = ((ROOT / c / "logring.py").read_text("utf-8") for c in (COPIES[0], COPIES[2]))
        self.assertEqual(facade, core, f"{COPIES[2]}/logring.py differs from {COPIES[0]}/logring.py: change both")


if __name__ == "__main__":
    unittest.main()
