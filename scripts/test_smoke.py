"""Tests for scripts/smoke.sh against a local HTTP server driven by a {path: (status, body, delay)} table."""
import http.server
import json
import os
import socket
import subprocess
import tempfile
import threading
import time
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "smoke.sh")
SHA = "0123456789abcdef0123456789abcdef01234567"
P = "/api/reader/v1"


def good():
    return {
        "/": (200, "<html><script src=a.js></script></html>", 0),
        "/sw.js": (200, "self.x=1", 0),
        "/version.json": (200, json.dumps({"commit": SHA}), 0),
        P + "/health": (200, json.dumps({"status": "ok", "commit": None, "facade_commit": SHA}), 0),
        "/version": (200, json.dumps({"service": "x", "version": "1.2.3", "commit": SHA, "built_at": None}), 0),
        P + "/session": (401, "{}", 0),
        "/healthz": (200, "ok", 0),
        "/readyz": (200, "ok", 0),
        "/api/public/v1/nodes": (200, json.dumps({"nodes": []}), 0),
    }


class SmokeTest(unittest.TestCase):
    def setUp(self):
        self.routes = good()
        self.hits = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                outer.hits.append(self.path)
                status, body, delay = outer.routes.get(self.path, (404, "", 0))
                time.sleep(delay)
                data = body.encode()
                try:
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def log_message(self, *a):
                pass

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.srv.daemon_threads = True
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.tmp.cleanup()

    def run_smoke(self, *args, env=None, all_components=True):
        e = {k: v for k, v in os.environ.items() if not k.startswith("SMOKE_")}
        e["SMOKE_TIMEOUT"] = "3"
        if all_components:
            e.update({
                "SMOKE_READER_BACKEND_URL": self.url, "SMOKE_CORE_URL": self.url,
                "SMOKE_PUBLIC_MAP_URL": self.url, "SMOKE_CAPTURE_URL": self.url,
                "SMOKE_PROCESSING_URL": self.url, "SMOKE_COVERAGE_URL": self.url,
                "SMOKE_CONNECTOR_URL": self.url,
            })
        e.update(env or {})
        return subprocess.run(["bash", SCRIPT, *args], env=e, capture_output=True, text=True, timeout=30)

    def assert_fail(self, r, check):
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        fails = [ln for ln in r.stdout.splitlines() if ln.startswith("smoke: FAIL")]
        self.assertEqual(len(fails), 1, r.stdout)
        self.assertTrue(fails[0].startswith("smoke: FAIL %s:" % check), fails[0])

    def test_1_all_good(self):
        r = self.run_smoke(self.url)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(r.stdout.splitlines()[-1], "smoke: ok (12 checks)")
        self.assertEqual(r.stdout.count("\nok ") + 1, 12)

    def test_2_index_500(self):
        self.routes["/"] = (500, "boom", 0)
        self.assert_fail(self.run_smoke(self.url), "reader-index")

    def test_2b_index_without_script(self):
        self.routes["/"] = (200, "<html></html>", 0)
        self.assert_fail(self.run_smoke(self.url), "reader-index")

    def test_3_sw_404(self):
        del self.routes["/sw.js"]
        self.assert_fail(self.run_smoke(self.url), "reader-sw")

    def test_3b_sw_empty(self):
        self.routes["/sw.js"] = (200, "", 0)
        self.assert_fail(self.run_smoke(self.url), "reader-sw")

    def test_4_commit_matching(self):
        self.assert_fail(self.run_smoke("--commit", "f" * 40, self.url), "reader-version")
        self.assertEqual(self.run_smoke("--commit", SHA, self.url).returncode, 0)
        self.assertEqual(self.run_smoke("--commit", SHA[:8], self.url).returncode, 0)
        self.assert_fail(self.run_smoke("--commit", SHA + "0", self.url), "reader-version")

    def test_4b_with_a_commit_each_service_must_report_it(self):
        r = self.run_smoke("--commit", SHA, self.url)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(r.stdout.splitlines()[-1], "smoke: ok (15 checks)")
        for check in ("reader-backend-version", "core-version", "coverage-version"):
            self.assertIn(f"ok {check}\n", r.stdout)
        self.run_smoke(self.url)
        self.assertEqual(self.hits.count("/version"), 2)  # asked only with --commit

    def test_4c_a_service_of_another_commit_or_of_none_fails(self):
        for check, var, path, member in (("core-version", "SMOKE_CORE_URL", "/version", "commit"),
                                         ("coverage-version", "SMOKE_COVERAGE_URL", "/version", "commit"),
                                         ("reader-backend-version", "SMOKE_READER_BACKEND_URL", P + "/health", "facade_commit")):
            args = ("--no-reader", "--commit", SHA[:10])
            for value in ("f" * 40, SHA[:9], "", None):
                with self.subTest(check=check, value=value):
                    self.routes[path] = (200, json.dumps({"status": "ok", "commit": SHA, member: value}), 0)
                    self.assert_fail(self.run_smoke(*args, env={var: self.url}, all_components=False), check)
            self.routes[path] = (200, json.dumps({"status": "ok"}), 0)  # an older service
            self.assert_fail(self.run_smoke(*args, env={var: self.url}, all_components=False), check)
            self.routes.update(good())
            self.assertEqual(self.run_smoke(*args, env={var: self.url}, all_components=False).returncode, 0)
        self.routes["/version"] = (404, "", 0)
        self.assert_fail(self.run_smoke(*args, env={"SMOKE_CORE_URL": self.url}, all_components=False), "core-version")

    def test_5_version_not_json(self):
        self.routes["/version.json"] = (200, "not json", 0)
        self.assert_fail(self.run_smoke(self.url), "reader-version")

    def test_5b_version_null_commit(self):
        self.routes["/version.json"] = (200, '{"commit": null}', 0)
        self.assert_fail(self.run_smoke(self.url), "reader-version")

    def test_6_degraded(self):
        self.routes[P + "/health"] = (200, '{"status": "degraded"}', 0)
        self.assert_fail(self.run_smoke(self.url), "reader-backend-health")
        r = self.run_smoke(self.url, env={"SMOKE_ALLOW_DEGRADED": "1"})
        self.assertEqual(r.returncode, 0, r.stdout)

    def test_7_session_200(self):
        self.routes[P + "/session"] = (200, "{}", 0)
        self.assert_fail(self.run_smoke(self.url), "reader-backend-session")

    def test_8_nodes_slow(self):
        self.routes["/api/public/v1/nodes"] = (200, '{"nodes": []}', 3)
        t = time.time()
        r = self.run_smoke(self.url)
        self.assertLess(time.time() - t, 6)
        self.assert_fail(r, "public-map-nodes")

    def test_9_nodes_404(self):
        self.routes["/api/public/v1/nodes"] = (404, "", 0)
        self.assert_fail(self.run_smoke(self.url), "public-map-nodes")
        r = self.run_smoke(self.url, env={"SMOKE_PUBLIC_MAP_OFF": "1"})
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("smoke: ok (12 checks)", r.stdout)

    def test_9b_nodes_error_status_with_a_valid_body(self):
        self.routes["/api/public/v1/nodes"] = (500, '{"nodes": []}', 0)
        self.assert_fail(self.run_smoke(self.url), "public-map-nodes")
        self.routes["/api/public/v1/nodes"] = (404, '{"nodes": []}', 0)
        self.assert_fail(self.run_smoke(self.url), "public-map-nodes")

    def test_10_nodes_not_list(self):
        self.routes["/api/public/v1/nodes"] = (200, '{"nodes": {}}', 0)
        self.assert_fail(self.run_smoke(self.url), "public-map-nodes")

    def test_11_capture_fails_and_stops(self):
        # One server serves every component, so give capture its own failing server path via a prefix.
        self.routes["/cap/healthz"] = (500, "", 0)
        r = self.run_smoke(self.url, env={"SMOKE_CAPTURE_URL": self.url + "/cap"})
        self.assert_fail(r, "capture-healthz")
        self.assertNotIn("processing-healthz", r.stdout)
        self.assertNotIn("connector-healthz", r.stdout)
        self.assertIn("ok public-map-nodes", r.stdout)

    def test_12_no_reader(self):
        r = self.run_smoke("--no-reader", all_components=False, env={"SMOKE_CORE_URL": self.url})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(r.stdout.splitlines(), ["ok core-healthz", "ok core-readyz", "smoke: ok (2 checks)"])

    def test_13_usage(self):
        self.assertEqual(self.run_smoke(all_components=False).returncode, 2)
        self.assertEqual(self.run_smoke("--bogus", self.url, all_components=False).returncode, 2)

    def test_14_smoke_curl_wrapper(self):
        log = os.path.join(self.tmp.name, "calls.log")
        wrapper = os.path.join(self.tmp.name, "wrap.sh")
        with open(wrapper, "w") as f:
            # printf, not echo: the -w format holds a backslash-n that sh's echo would expand into a second line
            f.write('#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s"\nexec curl "$@"\n' % log)
        os.chmod(wrapper, 0o755)
        r = self.run_smoke(self.url, env={"SMOKE_CURL": wrapper})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(log) as f:
            calls = f.read().splitlines()
        self.assertEqual(len(calls), 12)  # one request per check
        self.assertTrue(all("-sS" in c and "--max-time" in c for c in calls))

    def test_14b_curl_in_a_container_cannot_write_host_files(self):
        # SMOKE_CURL may run curl inside a throwaway container: a body written with -o would stay there. The
        # wrapper drops any -o FILE and still has to give the probe its body: the body must travel over stdout.
        wrapper = os.path.join(self.tmp.name, "no-o.sh")
        with open(wrapper, "w") as f:
            f.write("#!/bin/sh\nn=$#; i=0\nwhile [ $i -lt $n ]; do\n  a=$1; shift\n"
                    "  if [ \"$a\" = -o ]; then shift; i=$((i+2)); continue; fi\n"
                    "  set -- \"$@\" \"$a\"; i=$((i+1))\ndone\nexec curl \"$@\"\n")
        os.chmod(wrapper, 0o755)
        r = self.run_smoke(self.url, "--commit", SHA, env={"SMOKE_CURL": wrapper})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("smoke: ok (15 checks)", r.stdout)

    def test_13b_commit_shorter_than_seven_is_a_usage_error(self):
        r = self.run_smoke(self.url, "--commit", "abcdef")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)

    def test_15_unreachable(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()  # nothing listens here now
        self.assert_fail(self.run_smoke("http://127.0.0.1:%d" % port), "reader-index")


if __name__ == "__main__":
    unittest.main()
