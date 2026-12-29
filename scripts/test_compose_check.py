"""Tests for scripts/compose_check.py: substitution, structure, the deploy checks, and the real deploy files.

Run from the repository root: python3 -m unittest scripts/test_compose_check.py
"""
import copy
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import yaml

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import compose_check as cc  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
FIRST_BLOCK = ["--env", "MECON_VERSION=0.0.0", "--env", "MECON_REGISTRY=registry.example",
               "--env", "PROXY_NETWORK=ci-proxy", "--env", "PUBLIC_MAP_TRUSTED_PROXY=192.0.2.1"]
FACADE = ROOT / "deploy/reader-facade-test"
FACADE_ARGS = ["--env-file", str(FACADE / "env.example"), "--no-ports", "--read-only", "facade",
               "--ro-mount", "facade=/run/secrets"]


def run(argv):
    out = io.StringIO()
    with redirect_stdout(out):
        code = cc.main(argv)
    return code, out.getvalue()


class Substitution(unittest.TestCase):
    ENV = {"SET": "v", "EMPTY": ""}

    def s(self, text):
        return cc.substitute(text, self.ENV)

    def test_plain_and_braced(self):
        self.assertEqual(self.s("a$SET-${SET}"), "av-v")
        self.assertEqual(self.s("$UNSET|${UNSET}"), "|")

    def test_dollar_escape(self):
        self.assertEqual(self.s("$$SET $${SET}"), "$SET ${SET}")

    def test_defaults(self):
        self.assertEqual(self.s("${UNSET:-d} ${EMPTY:-d} ${SET:-d}"), "d d v")
        self.assertEqual(self.s("${UNSET-d} ${EMPTY-d} ${SET-d}"), "d  v")

    def test_alternatives(self):
        self.assertEqual(self.s("${UNSET:+a}|${EMPTY:+a}|${SET:+a}"), "||a")
        self.assertEqual(self.s("${UNSET+a}|${EMPTY+a}|${SET+a}"), "|a|a")

    def test_required(self):
        self.assertEqual(self.s("${SET:?m} ${EMPTY?m}"), "v ")
        for text in ("${UNSET:?need it}", "${EMPTY:?need it}", "${UNSET?need it}"):
            with self.assertRaisesRegex(cc.ComposeError, "need it"):
                self.s(text)

    def test_malformed(self):
        for text in ("${}", "${1X}", "${A B}"):
            with self.assertRaises(cc.ComposeError):
                self.s(text)

    def test_keys_and_lists_are_substituted(self):
        doc = cc.resolve({"services": {"${SET}": {"image": "i:${SET}", "ports": ["${SET}:1"]}}}, self.ENV)
        self.assertEqual(doc, {"services": {"v": {"image": "i:v", "ports": ["v:1"]}}})


class Checks(unittest.TestCase):
    BASE = {"services": {"s": {"image": "i", "read_only": True,
                               "ports": ["127.0.0.1:8787:8787"], "volumes": ["/h:/run/secrets:ro", "d:/data"]}}}

    def bad(self, doc=None, **kw):
        return cc.check(doc if doc is not None else copy.deepcopy(self.BASE), **kw)

    def test_base_passes_every_check(self):
        self.assertEqual(self.bad(ports={"s": [("127.0.0.1", "8787", "8787")]}, read_only=["s"],
                                  ro_mounts=[("s", "/run/secrets")]), [])

    def test_structure(self):
        self.assertTrue(cc.structure([]))
        self.assertIn("no services", cc.structure({"services": {}}))
        self.assertIn("unknown top-level key: servics", cc.structure({"servics": {}, "services": {"s": {"image": "i"}}}))
        self.assertEqual(cc.structure({"x-any": 1, "services": {"s": {"image": "i"}}}), [])
        self.assertIn("service s has no image", cc.structure({"services": {"s": {"build": "."}}}))

    def test_no_ports(self):
        self.assertTrue(self.bad(no_ports=True))
        doc = copy.deepcopy(self.BASE)
        del doc["services"]["s"]["ports"]
        self.assertEqual(self.bad(doc, no_ports=True), [])

    def test_ports_must_match_exactly(self):
        self.assertTrue(self.bad(ports={"s": [("0.0.0.0", "8787", "8787")]}))
        self.assertTrue(self.bad(ports={"s": [("127.0.0.1", "8787", "8788")]}))
        self.assertTrue(self.bad(ports={"s": [("127.0.0.1", "9999", "8787")]}))  # the published port counts too
        doc = copy.deepcopy(self.BASE)
        doc["services"]["s"]["ports"] = ["8787:8787"]  # every address
        self.assertTrue(self.bad(doc, ports={"s": [("127.0.0.1", "8787", "8787")]}))
        self.assertEqual(self.bad(doc, ports={"s": [("", "8787", "8787")]}), [])
        doc["services"]["s"]["ports"] = ["8787/tcp"]  # a port the engine picks
        self.assertEqual(self.bad(doc, ports={"s": [("", "", "8787")]}), [])
        doc["services"]["s"]["ports"] = [{"host_ip": "127.0.0.1", "target": 8787, "published": "8787"}]
        self.assertEqual(self.bad(doc, ports={"s": [("127.0.0.1", "8787", "8787")]}), [])
        self.assertTrue(self.bad(ports={"missing": []}))

    def test_read_only(self):
        doc = copy.deepcopy(self.BASE)
        doc["services"]["s"]["read_only"] = False
        self.assertTrue(self.bad(doc, read_only=["s"]))
        del doc["services"]["s"]["read_only"]
        self.assertTrue(self.bad(doc, read_only=["s"]))
        self.assertTrue(self.bad(read_only=["missing"]))

    def test_ro_mount(self):
        self.assertTrue(self.bad(ro_mounts=[("s", "/data")]))  # writable
        self.assertTrue(self.bad(ro_mounts=[("s", "/nowhere")]))  # absent
        doc = copy.deepcopy(self.BASE)
        doc["services"]["s"]["volumes"] = [{"type": "bind", "source": "/h", "target": "/run/secrets", "read_only": True}]
        self.assertEqual(self.bad(doc, ro_mounts=[("s", "/run/secrets")]), [])
        doc["services"]["s"]["volumes"][0]["read_only"] = False
        self.assertTrue(self.bad(doc, ro_mounts=[("s", "/run/secrets")]))
        doc["services"]["s"]["volumes"] = ["/h:/run/secrets:ro", "/h2:/run/secrets"]  # one writable of two
        self.assertTrue(self.bad(doc, ro_mounts=[("s", "/run/secrets")]))


class RealFiles(unittest.TestCase):
    """The deploy files as CI checks them, and each check failing on a broken copy."""

    def test_first_block(self):
        f = str(ROOT / "deploy/first-block/compose.yml")
        self.assertEqual(run([f, *FIRST_BLOCK, "--ports", "public-map=127.0.0.1:8788:8788"])[0], 0)
        self.assertEqual(run([f, *FIRST_BLOCK, "--ports", "public-map=0.0.0.0:8788:8788"])[0], 1)
        self.assertEqual(run([f, *FIRST_BLOCK, "--ports", "public-map=127.0.0.1:9999:8788"])[0], 1)
        code, out = run([f, *FIRST_BLOCK[2:]])  # MECON_VERSION unset
        self.assertEqual(code, 1)
        self.assertIn("MECON_VERSION", out)

    def test_facade_test(self):
        self.assertEqual(run([str(FACADE / "compose.yml"), *FACADE_ARGS])[0], 0)

    def test_facade_test_broken_copies_fail(self):
        doc = yaml.safe_load((FACADE / "compose.yml").read_text())
        breaks = {
            "a published port": lambda d: d["services"]["facade"].__setitem__("ports", ["8787:8787"]),
            "a writable root": lambda d: d["services"]["facade"].__setitem__("read_only", False),
            "a writable token mount": lambda d: d["services"]["facade"].__setitem__(
                "volumes", ["${SECRETS_DIR:?x}:/run/secrets"]),
            "no token mount": lambda d: d["services"]["facade"].pop("volumes"),
        }
        with tempfile.TemporaryDirectory() as tmp:
            for what, change in breaks.items():
                d = copy.deepcopy(doc)
                change(d)
                path = Path(tmp) / "compose.yml"
                path.write_text(yaml.safe_dump(d))
                with self.subTest(what):
                    self.assertEqual(run([str(path), *FACADE_ARGS])[0], 1)

    def test_app_test(self):
        f = str(ROOT / "deploy/app-test/compose.yml")
        origin = ["--env", "APP_TEST_ORIGIN=https://app-test.example.org"]
        self.assertEqual(run([f, *origin, "--ports", "app-test=127.0.0.1:8787:8787"])[0], 0)
        self.assertEqual(run([f, *origin, "--env", "APP_TEST_BIND=192.0.2.7", "--ports", "app-test=192.0.2.7:8787:8787"])[0], 0)
        self.assertEqual(run([f])[0], 1)  # no origin: compose refuses it too

    def test_usage_and_unreadable(self):
        self.assertEqual(run([])[0], 2)
        self.assertEqual(run(["/nonexistent/compose.yml"])[0], 2)
        self.assertEqual(run([str(FACADE / "compose.yml"), "--ports", "nonsense"])[0], 2)
        self.assertEqual(run([str(FACADE / "compose.yml"), "--ports", "facade=127.0.0.1:8787"])[0], 2)


if __name__ == "__main__":
    unittest.main()
