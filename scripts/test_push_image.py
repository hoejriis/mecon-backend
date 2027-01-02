import base64
import contextlib
import hashlib
import io
import os
import pathlib
import re
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import push_image  # noqa: E402

WORKFLOWS = pathlib.Path(__file__).resolve().parents[1] / ".github" / "workflows"
TOKEN = "made-up-token"
AUTH = base64.b64encode(f"bot:{TOKEN}".encode()).decode()
TARGET = "registry.example/owner/image:1"
# Stands in for crane: writes down what it was given, then does what BODY says.
CRANE = """#!{python}
import json, os, pathlib, sys
out = pathlib.Path({out!r})
config = pathlib.Path(os.environ["DOCKER_CONFIG"], "config.json")
out.write_text(json.dumps({{"args": sys.argv[1:], "config": config.read_text(), "config_dir": str(config.parent),
                           "auth": os.environ["DOCKER_AUTH_CONFIG"], "token": os.environ.get("TOKEN")}}))
refs = pathlib.Path(sys.argv[sys.argv.index("--image-refs") + 1])
workspace = pathlib.Path({workspace!r})
{body}
"""
PUSHED = "refs.write_text('registry.example/owner/image@sha256:' + 'a' * 64)"


class Push(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.tar = self.workspace / "image.tar"
        self.tar.write_bytes(b"the checked image")
        self.sha = hashlib.sha256(b"the checked image").hexdigest()
        self.seen = self.root / "seen.json"

    def push(self, body=PUSHED, **changed):
        crane = self.root / "crane"
        crane.write_text(CRANE.format(python=sys.executable, out=str(self.seen), workspace=str(self.workspace), body=body))
        crane.chmod(0o755)
        args = {"crane": crane, "tar": self.tar, "sha256": self.sha, "target": TARGET, "workspace": self.workspace,
                "user": "bot", "token": TOKEN, **changed}
        with mock.patch.dict(os.environ, {"TOKEN": TOKEN}), contextlib.redirect_stderr(io.StringIO()) as self.log:
            return push_image.push(**args)

    def given(self):
        return push_image.json.loads(self.seen.read_text())

    def test_it_pushes_the_checked_tarball_and_returns_the_digest(self):
        self.assertEqual(self.push(), "registry.example/owner/image@sha256:" + "a" * 64)
        self.assertEqual(self.given()["args"][:3], ["push", str(self.tar), TARGET])

    def test_crane_gets_the_credential_in_its_environment_and_an_empty_config_file(self):
        self.push()
        given = self.given()
        self.assertEqual(push_image.json.loads(given["auth"]), {"auths": {"registry.example": {"auth": AUTH}}})
        self.assertEqual(given["config"], "{}")
        self.assertIsNone(given["token"])
        self.assertNotIn(TOKEN, " ".join(given["args"]))
        self.assertFalse(pathlib.Path(given["config_dir"]).is_relative_to(self.workspace))
        self.assertFalse(pathlib.Path(given["config_dir"]).exists(), "the temporary directory is removed")

    def test_the_log_says_that_the_workspace_was_searched_and_holds_no_credential(self):
        self.push()
        self.assertIn("1 files in the workspace, none holds the registry credential", self.log.getvalue())
        self.assertNotIn(TOKEN, self.log.getvalue())
        self.assertNotIn(AUTH, self.log.getvalue())

    def test_a_credential_in_the_workspace_during_the_push_fails_it(self):
        for secret in (TOKEN, AUTH):
            with self.subTest(secret=secret):
                leak = self.workspace / "deep" / "config.json"
                leak.parent.mkdir(exist_ok=True)
                leak.write_text(f"x{secret}x")
                with self.assertRaisesRegex(push_image.Refused, "in the workspace: deep/config.json"):
                    self.push()

    def test_a_credential_across_two_chunks_is_found(self):
        path = self.root / "big"
        path.write_bytes(b"x" * (push_image.CHUNK - 4) + TOKEN.encode())
        self.assertTrue(push_image.holds(path, [TOKEN.encode()]))

    def test_a_tarball_changed_after_the_check_is_not_pushed(self):
        self.tar.write_bytes(b"another image")
        with self.assertRaisesRegex(push_image.Refused, "was checked"):
            self.push()
        self.assertFalse(self.seen.exists(), "crane never ran")

    def test_no_token_pushes_nothing(self):
        with self.assertRaisesRegex(push_image.Refused, "PACKAGES_TOKEN is not set"):
            self.push(token="")
        self.assertFalse(self.seen.exists(), "crane never ran")

    def test_a_temporary_directory_in_the_workspace_is_refused(self):
        with mock.patch.object(tempfile, "tempdir", str(self.workspace)), \
                self.assertRaisesRegex(push_image.Refused, "inside the workspace"):
            self.push()
        self.assertFalse(self.seen.exists(), "crane never ran")

    def test_a_failed_push_and_a_reference_without_a_digest_fail(self):
        with self.assertRaisesRegex(push_image.Refused, "status 3"):
            self.push("sys.exit(3)")
        with self.assertRaisesRegex(push_image.Refused, "no digest"):
            self.push("refs.write_text('registry.example/owner/image:1')")


class Fetch(unittest.TestCase):
    def archive(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
            info = tarfile.TarInfo("crane")
            info.size = 5
            tar.addfile(info, io.BytesIO(b"crane"))
        return buffer.getvalue()

    def test_only_the_pinned_download_is_unpacked(self):
        archive = self.archive()
        with tempfile.TemporaryDirectory() as tmp:
            to = pathlib.Path(tmp, "bin")
            with self.assertRaisesRegex(push_image.Refused, "not the pinned"):
                push_image.unpack_crane(archive, to)
            self.assertFalse(to.exists())
            with mock.patch.object(push_image, "CRANE_SHA256", hashlib.sha256(archive).hexdigest()):
                crane = push_image.unpack_crane(archive, to)
            self.assertEqual(crane.read_bytes(), b"crane")
            self.assertTrue(os.access(crane, os.X_OK))


class Workflows(unittest.TestCase):
    def test_only_the_push_step_gets_the_token(self):
        for name in ("core-image.yml", "images.yml"):
            with self.subTest(workflow=name):
                steps = re.split(r"\n {6}- ", (WORKFLOWS / name).read_text(encoding="utf-8"))
                holding = [s for s in steps if "secrets." in s]
                self.assertEqual(len(holding), 1)
                self.assertIn("scripts/push_image.py push ", holding[0])
                self.assertIn("github.event_name == 'push'", holding[0])
                self.assertIn('--sha256 "$CHECKED"', holding[0])
                self.assertIn("CHECKED: ${{ steps.check.outputs.sha256 }}", holding[0])


if __name__ == "__main__":
    unittest.main()
