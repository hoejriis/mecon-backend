import io
import json
import os
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import image_tar_check as m  # noqa: E402

GOOD = {
    "User": "10001",
    "Env": ["PATH=/usr/bin", "PYTHONPATH=/opt/site", "MECON_CORE_CONFIG=/etc/mecon-core/config.toml"],
    "Entrypoint": ["python", "-m", "mecon_core"],
    "Labels": {"org.opencontainers.image.revision": "abc", "org.opencontainers.image.version": "1.2.3"},
}


def tarball(dirpath, config, manifest=None):
    path = os.path.join(dirpath, "image.tar")
    blob = json.dumps({"architecture": "amd64", "config": config}).encode()
    with tarfile.open(path, "w") as tar:
        for name, data in (
            ("manifest.json", json.dumps(manifest if manifest is not None else [{"Config": "sha256:c", "Layers": []}]).encode()),
            ("sha256:c", blob),
        ):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path


class Checks(unittest.TestCase):
    def run_main(self, config, *extra, manifest=None):
        with tempfile.TemporaryDirectory() as d:
            path = tarball(d, config, manifest)
            return m.main([path, "--user", "10001", "--revision", "abc", *extra])

    def test_good_image_passes(self):
        self.assertEqual(self.run_main(GOOD, "--version", "1.2.3", "--entrypoint", '["python", "-m", "mecon_core"]'), 0)

    def test_root_and_missing_user_fail(self):
        self.assertEqual(self.run_main({**GOOD, "User": "0"}), 1)
        self.assertEqual(self.run_main({k: v for k, v in GOOD.items() if k != "User"}), 1)
        self.assertEqual(self.run_main({**GOOD, "User": "100010"}), 1)
        self.assertEqual(self.run_main({**GOOD, "User": "100010:10001"}), 1)

    def test_user_with_group_passes(self):
        self.assertEqual(self.run_main({**GOOD, "User": "10001:10001"}), 0)

    def test_wrong_revision_or_version_fails(self):
        self.assertEqual(self.run_main({**GOOD, "Labels": {"org.opencontainers.image.revision": "other"}}), 1)
        self.assertEqual(self.run_main(GOOD, "--version", "9.9.9"), 1)

    def test_the_build_environment_must_match_the_labels(self):
        env = {"MECON_BUILD_VERSION": "1.2.3", "MECON_BUILD_COMMIT": "abc", "MECON_BUILD_AT": "2026-12-29T13:30:00Z"}

        def rc(**change):
            e = {k: v for k, v in {**env, **change}.items() if v is not None}
            return self.run_main({**GOOD, "Env": [*GOOD["Env"], *(f"{k}={v}" for k, v in e.items())]}, "--build-env")
        self.assertEqual(rc(), 0)
        for change in ({"MECON_BUILD_VERSION": "dev"}, {"MECON_BUILD_VERSION": None}, {"MECON_BUILD_COMMIT": "unknown"}, {"MECON_BUILD_COMMIT": None},
                       {"MECON_BUILD_AT": "unknown"}, {"MECON_BUILD_AT": ""}, {"MECON_BUILD_AT": None}):
            with self.subTest(change=change):
                self.assertEqual(rc(**change), 1)
        self.assertEqual(self.run_main(GOOD), 0)  # asked only of the images that serve /version

    def test_secret_looking_env_fails(self):
        for name in ("MESHAT_PASSWORD", "API_TOKEN", "db_secret", "SIGNING_PRIVATE_KEY"):
            with self.subTest(name=name):
                self.assertEqual(self.run_main({**GOOD, "Env": [*GOOD["Env"], f"{name}=x"]}), 1)

    def test_secret_value_is_not_printed(self):
        found = m.problems({**GOOD, "Env": ["API_TOKEN=hunter2"]}, user="10001", revision="abc", version=None, entrypoint=None)
        self.assertEqual(len(found), 1)
        self.assertNotIn("hunter2", found[0])

    def test_wrong_entrypoint_fails(self):
        self.assertEqual(self.run_main(GOOD, "--entrypoint", '["sh"]'), 1)

    def test_unreadable_tarballs(self):
        self.assertEqual(self.run_main(GOOD, manifest=[]), 2)
        self.assertEqual(self.run_main(GOOD, manifest=[{"Config": "sha256:c"}, {"Config": "sha256:c"}]), 2)
        self.assertEqual(self.run_main(GOOD, manifest=[{"Config": "sha256:missing"}]), 2)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.tar")
            with open(p, "wb") as f:
                f.write(b"not a tar")
            self.assertEqual(m.main([p, "--user", "10001", "--revision", "abc"]), 2)


if __name__ == "__main__":
    unittest.main()
