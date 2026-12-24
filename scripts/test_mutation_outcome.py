import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import mutation_outcome as mo  # noqa: E402


class Classify(unittest.TestCase):
    def test_exit_zero_is_ok_whatever_the_output(self):
        self.assertEqual(mo.classify(0, "SURVIVED m_x: stale line from an earlier run\n"), ("ok", ""))

    def test_python_runner_summary_line(self):
        out = "control run passed\nSURVIVED m_a: drop the check [tests; 3.1s]\n2 mutant(s) survived: m_a m_b\n"
        kind, detail = mo.classify(1, out)
        self.assertEqual(kind, "survivors")
        self.assertEqual(detail, "2 survived: m_a, m_b")

    def test_reader_backend_runner(self):
        out = "restored; control run passes\n7 of 9 mutants killed\nsurvivors: rb_a, rb_b\n"
        self.assertEqual(mo.classify(1, out), ("survivors", "2 survived: rb_a, rb_b"))
        out = "x_1: killed\nrb_c: NO NAMED FAILURE (rc 2)\nsurvivors: rb_c\n"
        kind, detail = mo.classify(1, out)
        self.assertEqual(kind, "survivors")
        self.assertIn("rb_c", detail)

    def test_capture_runner_per_mutant_lines(self):
        out = "control run: unmutated tree passes\nc_1: SURVIVED  drops the bound\n5 of 6 mutants killed\n"
        self.assertEqual(mo.classify(1, out), ("survivors", "1 survived: c_1"))

    def test_contracts_node_summary(self):
        out = "12 of 14 mutants killed; survivors: dm_7; inconclusive: dm_9; baseline after: passes\n"
        kind, detail = mo.classify(1, out)
        self.assertEqual(kind, "survivors")
        self.assertEqual(detail, "1 survived: dm_7; 1 inconclusive: dm_9")
        out = "14 of 14 mutants killed; survivors: none; inconclusive: none; baseline after: FAILS\n"
        kind, detail = mo.classify(1, out)
        self.assertEqual(kind, "control")

    def test_reader_vitest_runner(self):
        out = "INCONCLUSIVE r_3: send guard -- exit 1 with no failed test\nInconclusive:\n  r_3 (x.ts): ...\n"
        self.assertEqual(mo.classify(1, out), ("inconclusive", "1 inconclusive: r_3"))
        out = "SURVIVED r_1: csrf -- all tests passed\nINCONCLUSIVE r_2: x -- y\n"
        kind, detail = mo.classify(1, out)
        self.assertEqual(kind, "survivors")
        self.assertEqual(detail, "1 survived: r_1; 1 inconclusive: r_2")

    def test_control_failure_is_control_and_a_timed_out_control_is_load(self):
        out = "control run FAILED; no mutant was tried\nE assert 1 == 2\n"
        kind, detail = mo.classify(1, out)
        self.assertEqual(kind, "control")
        self.assertIn("control run FAILED", detail)
        out = "control run (unmutated) fails; fix the tests first\nFAILED (timeout: the suite hung under this mutant)\n"
        self.assertEqual(mo.classify(1, out)[0], "load")

    def test_connector_runner(self):
        out = "baseline passes; coverage map of 9 source files\nc_7: NO VERDICT (no named test failed: timeout)  desc\nrestored; baseline passes\n"
        self.assertEqual(mo.classify(1, out), ("inconclusive", "1 inconclusive: c_7"))
        out = "baseline fails; fix the tests first\nFAILED tests/test_x.py::test_y - assert 1 == 2\n"
        self.assertEqual(mo.classify(1, out)[0], "control")
        out = "baseline fails; fix the tests first\ntimeout\n"
        self.assertEqual(mo.classify(1, out)[0], "load")
        out = "9 of 9 mutants killed\nrestored; baseline FAILS\n"
        self.assertEqual(mo.classify(1, out)[0], "control")

    def test_contracts_and_reader_control_lines(self):
        self.assertEqual(mo.classify(1, "control: unmutated tests\ncontrol failed; aborting\n")[0], "control")
        self.assertEqual(mo.classify(1, "CONTROL FAILED (fail): 2 failing tests a; b\n")[0], "control")
        self.assertEqual(mo.classify(1, "CONTROL FAILED (timeout): no report after 1800 s\n")[0], "load")

    def test_a_timeout_word_elsewhere_does_not_make_a_control_failure_load(self):
        out = ("tests/test_ack_timeout.py::test_ack_timeout FAILED\nE  asyncio.TimeoutError\n"
               "control run (unmutated) fails; fix the tests first\nFAILED tests/test_ack_timeout.py::test_ack_timeout - assert\n")
        self.assertEqual(mo.classify(1, out)[0], "control")
        out = "control run FAILED; no mutant was tried\nFAILED (timeout: the suite hung under this mutant)\n"
        self.assertEqual(mo.classify(1, out)[0], "load")

    def test_survivor_beats_control_line(self):
        # The contracts summary names survivors and a failed baseline on one line: the survivors are the finding.
        out = "1 of 2 mutants killed; survivors: a; inconclusive: none; baseline after: FAILS\n"
        self.assertEqual(mo.classify(1, out)[0], "survivors")

    def test_unrecognised_failure_keeps_the_tail(self):
        kind, detail = mo.classify(2, "Traceback\n  File x\nModuleNotFoundError: nope\n")
        self.assertEqual(kind, "failed")
        self.assertIn("ModuleNotFoundError: nope", detail)
        self.assertIn("exit 2", detail)

    def test_contracts_changed_loop_names_the_scripts(self):
        out = "=== mutation-a.mjs ===\nFAIL mutation-a.mjs\nPASS mutation-b.mjs\nfailed: mutation-a.mjs\n"
        self.assertEqual(mo.classify(1, out), ("failed", "scripts failed: mutation-a.mjs"))

    def test_safe_name(self):
        self.assertEqual(mo.safe_name("mutation (Device management 1/10)"), "mutation_Device_management_1_10")
        self.assertEqual(mo.safe_name("reader-mutation-shard (3/8)"), "reader-mutation-shard_3_8")
        self.assertEqual(mo.safe_name("test"), "test")


class Run(unittest.TestCase):
    def test_exit_code_passes_through_and_the_file_is_written(self):
        with tempfile.TemporaryDirectory() as d:
            rc = mo.run([sys.executable, "-c", "print('1 mutant(s) survived: m_z'); raise SystemExit(1)"],
                        "mutation (2/4)", d)
            self.assertEqual(rc, 1)
            with open(os.path.join(d, "mutation_2_4.json"), encoding="utf-8") as f:
                o = json.load(f)
            self.assertEqual((o["job"], o["rc"], o["kind"], o["detail"]), ("mutation (2/4)", 1, "survivors", "1 survived: m_z"))

    def test_an_unwritable_record_keeps_the_exit_code(self):
        with tempfile.TemporaryDirectory() as d:
            blocked = os.path.join(d, "file-not-dir")
            open(blocked, "w").close()
            self.assertEqual(mo.run([sys.executable, "-c", "print('ok')"], "test", blocked), 0)
            self.assertEqual(mo.run([sys.executable, "-c", "raise SystemExit(1)"], "test", blocked), 1)

    def test_green_run_writes_ok(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(mo.run([sys.executable, "-c", "print('all killed')"], "test", d), 0)
            with open(os.path.join(d, "test.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f)["kind"], "ok")

    def test_main_needs_a_command(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(mo.main(["--job", "t", "--out", d, "--", sys.executable, "-c", "raise SystemExit(3)"]), 3)
            with self.assertRaises(SystemExit):
                mo.main(["--job", "t", "--out", d, "--"])


if __name__ == "__main__":
    unittest.main()
