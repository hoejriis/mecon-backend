#!/usr/bin/env python3
"""Mutation check for the transport-safety rules.

Each mutant breaks one rule in the source; the unit tests must then fail. The file is
restored afterwards whatever happens. Run from connector/:   python3 scripts/mutation.py [mutant ids...]
MUTATION_BASE=<commit> runs only the mutants on lines changed since that commit (see scripts/mutation_select.py); a
change to this script, the tests, the contract fixtures or the pytest configuration selects every mutant. With it
unset every mutant runs. MUTATION_SHARD=i/n then runs only the i-th of n parts of the selected mutants. --count prints
the number selected (and writes count=<n> to $GITHUB_OUTPUT) without running anything.

A mutant runs only the tests that reach the lines it edits: the baseline run records, per test, the source lines it runs
(core/scripts/mutation_cov.py), and a mutant is tried with those node ids. An edit no test is recorded to reach falls back
to the old selection (the whole suite, or the hold tests for a hold mutant) and prints "fallback: no coverage for
<file>:<lines>". A mutant that survives its narrowed tests is run again on the old selection before it counts as a survivor.
Every result line names the tests run (their count and the first few). --all-tests (or MUTATION_ALL_TESTS=1) runs the old
selection for every mutant instead.

Needs the dev requirements (pytest, coverage). Integration tests are not run here; they need mosquitto.
"""
import os
import pathlib
import subprocess
import sys
import tempfile
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "mecon_connector"

sys.path.insert(0, str(ROOT.parent / "scripts"))
import mutation_select  # noqa: E402  (the selection of the mutants a pull request has to run; standard library only)
sys.path.insert(0, str(ROOT.parent / "core" / "scripts"))
import mutation_cov  # noqa: E402  (the tests that reach a mutant's line; shared with the core's mutation run)

# A change to any path here selects every mutant: this script, the selection, and what the mutants' tests run against
# (the tests, their helpers and fixtures, the contract fixtures, the pytest configuration).
ALWAYS = ["connector/scripts/mutation.py",
          "core/scripts/mutation_cov.py",
          "scripts/mutation_select.py",
          "connector/tests/",
          "connector/pyproject.toml",
          "contracts/connector/",
          "contracts/connector-hold/"]


def spans(item):
    """The (repository path, text to replace) of each edit of a mutant (an item of the todo list), for the selection."""
    m = item[0]
    return [(mutation_select.repo_path(SRC / m[2]), e[0]) for e in m[3]]

MUTANTS = [
    ("a1", "payload modified in transit (upstream, trailing whitespace stripped)", "bridge.py",
     [("self._up.append(_Entry(payload, now, topic))", "self._up.append(_Entry(payload.rstrip(), now, topic))")]),
    ("a2", "payload modified in transit (downlink, stripped)", "bridge.py",
     [("self._down.append(_Entry(bytes(payload), now))", "self._down.append(_Entry(bytes(payload).strip(), now))")]),
    ("a3", "payload modified in transit (reassembly drops trailing NULs)", "framing.py",
     [('message = b"".join(self._slots[i] for i in range(self._count))',
       'message = b"".join(self._slots[i] for i in range(self._count)).rstrip(b"\\x00")')]),
    ("b1", "in-doubt publish re-queued after a broker reconnect", "bridge.py",
     [('        self.m.inc("upstream_uncertain_total", len(self._inflight))\n        self._inflight.clear()\n        i = self._active',
       '        self.m.inc("upstream_uncertain_total", len(self._inflight))\n        self._up.extendleft(reversed(list(self._inflight.values())))\n        self._inflight.clear()\n        i = self._active')]),
    ("b2", "last device command written again after a broker reconnect", "bridge.py",
     [("        self.m.inc(\"serial_bytes_out_total\", len(data))\n        self.m.inc(\"downlink_written_total\")",
       "        self.m.inc(\"serial_bytes_out_total\", len(data))\n        self.m.inc(\"downlink_written_total\")\n        self._last_cmd = message"),
      ('        self._last_connected = self._active\n',
       '        self._last_connected = self._active\n        if getattr(self, "_last_cmd", None) and self._link is not None:\n            self._write_down(self._last_cmd, now)\n')]),
    ("c1", "unbounded buffering on an oversize wrapper length", "framing.py",
     [("            elif length > MAX_FRAME_SIZE:", "            elif False:")]),
    ("c2", "unbounded buffering of a console line", "framing.py",
     [("            elif n > CONSOLE_MAX_LINE:", "            elif False:")]),
    ("d1", "duplicate publish when a completed message's frame is repeated", "framing.py",
     [("        if self._done == (xid, count):", "        if False:")]),
    ("d2", "completed message not remembered (a split frame can publish twice)", "framing.py",
     [("        self._done = (xid, count)\n        self._reset()", "        self._reset()")]),
    ("e1", "queue overflow drops silently (upstream, no metric)", "bridge.py",
     [('            self.m.inc("upstream_dropped_total", 1, "queue_full")\n            if now', '            pass\n            if now')]),
    ("e2", "TTL expiry drops silently (upstream)", "bridge.py",
     [('            self.m.inc("upstream_dropped_total", 1, "ttl")', "            pass")]),
    ("e3", "downlink queue overflow drops silently", "bridge.py",
     [('            self.m.inc("downlink_dropped_total", 1, "queue_full")', "            pass")]),
    ("f1", "retained downlink message accepted", "bridge.py",
     [("        if retain:\n", "        if False:\n")]),
    ("f2", "native companion frames forwarded", "bridge.py",
     [("                if frame[0] == CMD_MECON:", "                if True:")]),
    ("f3", "downlink written twice", "bridge.py",
     [("            self._link.write(data)\n        except SerialGone:", "            self._link.write(data)\n            self._link.write(data)\n        except SerialGone:")]),
    ("g1", "old MQTT client left running after its session (library may resend its queue)", "paho_transport.py",
     [("        c.loop_stop()", "        pass")]),
    ("g2", "callbacks from a dead session are accepted", "paho_transport.py",
     [("            if session == self._session:\n                self.callbacks.on_message(", "            if True:\n                self.callbacks.on_message(")]),
    ("g3", "the bridge ends when paho's thread ends during the stop of a session", "paho_transport.py",
     [("except AttributeError:  # paho's thread ended", "except KeyError:  # paho's thread ended")]),
    ("i1", "gate opens on a device with no record (state none)", "bridge.py",
     [('        elif label == "provisioned":\n            self._busy.decided(now, self.log)\n            self._gate_result(True, "", now)',
       '        elif label in ("provisioned", "none"):\n            self._busy.decided(now, self.log)\n            self._gate_result(True, "", now)'),
      ]),
    ("i2", "gate opens on a corrupt record", "bridge.py",
     [('        elif label == "provisioned":\n            self._busy.decided(now, self.log)\n            self._gate_result(True, "", now)',
       '        elif label in ("provisioned", "corrupt"):\n            self._busy.decided(now, self.log)\n            self._gate_result(True, "", now)')]),
    ("j", "gate opens when the device does not answer", "bridge.py",
     [('                self.m.inc("downlink_gate_probes_total", 1, "timeout")\n                self._gate_result(False, "probe_failed", now)',
       '                self.m.inc("downlink_gate_probes_total", 1, "timeout")\n                self._gate_result(True, "", now)')]),
    ("k", "an unsigned uplink message does not close the gate", "bridge.py",
     [('        if self._gate_open and (obj is None or "usig" not in obj):', '        if False:')]),
    ("l", "no re-check after a reboot (new epoch)", "bridge.py",
     [('                self._close_gate("epoch_changed", now)  # rebooted: ask again before relaying anything', '                pass')]),
    ("m", "a refused downlink message is held and replayed when the gate reopens", "bridge.py",
     [('            self.m.inc("downlink_closed_total")\n        elif not payload:', '            self.m.inc("downlink_closed_total")\n            self._down.append(_Entry(bytes(payload), now))\n        elif not payload:'),
      ('                self._down.popleft()\n                self.m.inc("downlink_closed_total")\n                continue', '                break'),
      ('        self._down.clear()\n        self.m.inc("downlink_closed_total", n)', '        n = 0')]),
    ("n", "the device's answer to the Connector's own request is published upstream", "bridge.py",
     [('            self._on_probe_reply(obj, mid.group(0), now)  # type: ignore[arg-type]\n            return', '            self._on_probe_reply(obj, mid.group(0), now)  # type: ignore[arg-type]')]),
    ("o", "uplink altered while the gate and routing look at it (re-serialised JSON)", "bridge.py",
     [("        self._on_envelope(payload, now, route_topic(obj, c.topic_resp, c.topic_ev))",
       "        self._on_envelope(json.dumps(obj).encode() if obj is not None else payload, now, route_topic(obj, c.topic_resp, c.topic_ev))")]),
    ("p", "gate not closed when a broker session is re-established", "bridge.py",
     [('        self._close_gate("reconnect", now, abandon=False)', '        pass')]),
    ("q1", "unreadable password_file raises out of the config check (bare read)", "config.py",
     [('    try:\n        return Path(path).read_text(encoding="utf-8").rstrip("\\r\\n")\n    except (OSError, UnicodeDecodeError) as e:\n        raise ConfigError([f"cannot read password_file {path}: {type(e).__name__}"]) from e',
       '    return Path(path).read_text(encoding="utf-8").rstrip("\\r\\n")')]),
    ("q2", "unreadable password_file at reconnect escapes the transport and crashes the bridge", "paho_transport.py",
     [("            except ConfigError as e:\n                raise TransportError(e.problems[0]) from None", "            except ConfigError as e:\n                raise")]),
    ("q3", "startup does not check the password_file", "__main__.py",
     [("        notes = check_secrets(cfg, missing_ok=a.check_config)\n", "        notes = []\n")]),
    ("r1", "return to a better broker is break-before-make again (session ended without a probe)", "bridge.py",
     [("                self._start_probe(now, i)  # at most one probe per cool-down of the better broker", "                self._switch_now(now)")]),
    ("fb1", "the probe sends an MQTT CONNECT after the handshake", "paho_transport.py",
     [("            with ctx.wrap_socket(raw, server_hostname=broker.host):  # the handshake happens here\n                pass",
       "            with ctx.wrap_socket(raw, server_hostname=broker.host) as ss:\n                ss.sendall(b'\\x10\\x0c\\x00\\x04MQTT\\x04\\x02\\x00\\x1e\\x00\\x00')")]),
    ("fb2", "the probe skips certificate and host name verification", "paho_transport.py",
     [("            ctx = self._tls_context(broker) if broker.tls else None", "            ctx = ssl._create_unverified_context() if broker.tls else None")]),
    ("fb3", "the TLS context no longer checks the host name (sessions and probe)", "paho_transport.py",
     [("        ctx.check_hostname = True", "        ctx.check_hostname = False")]),
    ("fb4", "the probe is a plain TCP connect even for a TLS broker", "paho_transport.py",
     [("            if ctx is None:\n                return ConnectResult(True)", "            if True:\n                return ConnectResult(True)")]),
    ("fb5", "the session client id is the configured id, not the broker's login", "paho_transport.py",
     [("self._new_client(self.client_id_for(broker), broker)", "self._new_client(self._client_id, broker)")]),
    ("fb6", "the failback hold-down does not grow after a flap", "bridge.py",
     [("self._hold_factor[i] = min(self.cfg.mqtt.hold_down_max_factor, self._hold_factor[i] * 2)", "self._hold_factor[i] = min(self.cfg.mqtt.hold_down_max_factor, self._hold_factor[i] * 1)")]),
    ("fb7", "the failback hold-down grows without a cap", "bridge.py",
     [("self._hold_factor[i] = min(self.cfg.mqtt.hold_down_max_factor, self._hold_factor[i] * 2)", "self._hold_factor[i] = self._hold_factor[i] * 2")]),
    ("fb8", "the failback hold-down never resets after a stable connection", "bridge.py",
     [("                self._hold_factor[self._active] = 1  # stable: the next flap starts from the base hold-down again\n", "                pass\n")]),
    ("fb9", "a return that fails to connect does not grow the hold-down", "bridge.py",
     [("            self._grow_hold(i)  # a failed return is a flap too\n", "")]),
    ("fb10", "the hold-down of the broker being returned to is not used (the base always applies)", "bridge.py",
     [("c.hold_down_s * self._hold_factor[i]", "c.hold_down_s")]),
    ("fb11", "a configured client id that differs from a broker's login is accepted", "config.py",
     [("            elif bk.username is not None and client_id is not None and client_id != bk.username:", "            elif False:")]),
    ("fb12", "a broker with no login and no client id is accepted", "config.py",
     [("            if bk.username is None and client_id is None:", "            if False:")]),
    ("fb13", "every SSL error in the probe is a certificate failure (a close mid-handshake looks like a bad certificate)", "paho_transport.py",
     [("        except ssl.SSLCertVerificationError:\n            return ConnectResult(False, \"tls\")", "        except ssl.SSLError:\n            return ConnectResult(False, \"tls\")")]),
    ("fb14", "a refused return after a passed probe is not counted", "bridge.py",
     [("            self.m.inc(\"broker_failback_refused_after_probe_total\")\n", "")]),
    ("fb15", "the start-up log does not name the client id of each broker", "__main__.py",
     [('            log.info("broker_client_id", broker=b.name, client_id=b.username or cfg.mqtt.client_id)', '            pass')]),
    ("r3", "a failed probe is not counted", "bridge.py",
     [('            self.m.inc("broker_connect_attempts_total", 1, "probe")\n', "")]),
    ("r4", "a failed probe does not grow the better broker's backoff", "bridge.py",
     [('            self._fails[i] += 1\n            self._cool[i] = now + self._delay(result.kind, self._fails[i])\n            self.m.inc("broker_connect_attempts_total", 1, "probe")',
       '            self.m.inc("broker_connect_attempts_total", 1, "probe")')]),
    ("r5", "no settle wait: the session ends as soon as the probe succeeds", "bridge.py",
     [("            if not self._inflight or now - self._settle_since >= SETTLE_S:", "            if True:")]),
    ("r6", "new upstream publishes are still taken while settling", "bridge.py",
     [('        if self._state != "connected" or self._settle_since is not None:', '        if self._state != "connected":')]),
    ("s1", "events are routed to the response topic (ev ignored)", "bridge.py",
     [('    if "ev" in obj:\n', '    if False:\n')]),
    ("s2", "an unsafe ev name becomes a topic level (wildcard, slash)", "bridge.py",
     [("if isinstance(name, str) and EVENT_NAME_RE.match(name):", "if isinstance(name, str) and name:")]),
    ("s3", "an unsafe ev falls back to the response topic", "bridge.py",
     [('            return f"{ev_topic}/{name}"\n        return None\n', '            return f"{ev_topic}/{name}"\n')]),
    ("s4", "a message with no route is published to the response topic", "bridge.py",
     [("        return resp_topic\n    return None", "        return resp_topic\n    return resp_topic")]),
    ("s5", "a boolean id counts as a response id", "bridge.py",
     [("isinstance(rid, int) and not isinstance(rid, bool)", "isinstance(rid, int)")]),
    ("s7", "an unroutable message is dropped without a count", "bridge.py",
     [('            self.m.inc("upstream_dropped_total", 1, "unroutable")\n', "")]),
    ("s8", "status says online while the serial port is down", "bridge.py",
     [("status_payload(online and self._link is not None), 0, True", "status_payload(online), 0, True")]),
    ("s9", "the last will says online", "bridge.py",
     [("will = Will(c.topic_status, status_payload(False), 0, True)", "will = Will(c.topic_status, status_payload(True), 0, True)")]),
    ("s10", "the Connector also subscribes to the response topic", "bridge.py",
     [("        subs = [(c.topic_req, 0)]", "        subs = [(c.topic_req, 0), (c.topic_resp, 0)]")]),
    ("s11", "a request arriving on another topic is accepted", "bridge.py",
     [("        if topic != self.cfg.mqtt.topic_req:\n            return", "        if False:\n            return")]),
    ("t1", "a raw kernel tty path is accepted as --port or select.path", "config.py",
     [("    elif RAW_TTY_RE.match(path):", "    elif False:")]),
    ("t2", "a path with '..' is accepted", "config.py",
     [('or ".." in path.split("/")', "")]),
    ("t3", "a path with a wildcard is accepted", "config.py",
     [('or re.search(r"[\\s*?\\[\\]]", path):', ":")]),
    ("t4", "two selector kinds are accepted together", "config.py",
     [("    elif n > 1:\n", "    elif False:\n")]),
    ("t5", "a regular file is opened as the port", "serial_link.py",
     [("    if not stat.S_ISCHR(mode):", "    if False:")]),
    ("t6", "--port is not validated", "__main__.py",
     [('    problems = check_path(port, "--port")', "    problems = []")]),
    ("t7", "--port does not replace the configured selector", "__main__.py",
     [("selector=Selector(path=port)", "selector=cfg.device.selector")]),
    ("u1", "the stand-in builds any request (no allowlist)", "../../scripts/c3_standin.py",
     [("    if op not in READ_ONLY_REQUESTS:", "    if False:")]),
    ("u2", "the stand-in gains a non-read request", "../../scripts/c3_standin.py",
     [('    "deployment.get": "c3-dg-1",\n', '    "deployment.get": "c3-dg-1",\n    "device.reboot": "c3-x-1",\n')]),
    ("u3", "the stand-in uses the Connector's reserved id prefix", "../../scripts/c3_standin.py",
     [('"hello": "c3-hello-1"', '"hello": "cg-77"')]),
    ("u4", "the stand-in publishes retained", "../../scripts/c3_standin.py",
     [("qos=0, retain=False)", "qos=0, retain=True)")]),
    ("u5", "the observer echoes any id, not just the stand-in's", "../../scripts/c3_observer.py",
     [('if isinstance(rid, str) and rid.startswith(OUR_ID_PREFIX):', "if isinstance(rid, str):")]),
    ("u6", "the observer echoes any op", "../../scripts/c3_observer.py",
     [('rec["op"] = op if op in READ_OPS else "other"', 'rec["op"] = op')]),
    ("u7", "the observer accepts an unsigned event", "../../scripts/c3_observer.py",
     [('"usig": bool(obj is not None and "usig" in obj),', '"usig": True,')]),
    ("f4", "command held across an unplug and written after replug", "bridge.py",
     [("            if self._link is None:\n                # A command is never held", "            if self._link is None and False:\n                # A command is never held"),
      ('        self._close_gate("serial_lost", now)\n', "")]),
    ('gp1', 'a busy answer to deployment.get is read as not provisioned (the code before Issue 151)', 'bridge.py',
     [('        if label == "busy":\n            # The gate', '        if label == "busy":\n            self._gate_result(False, "not_provisioned", now)\n            return\n        if label == "busy":\n            # The gate')]),
    ('gp2', 'no quick retry after a busy answer (asked again on the normal interval)', 'bridge.py',
     [('                self._next_probe = now + delay', '                self._next_probe = now + (g.recheck_s if self._gate_open else g.retry_s)')]),
    ('gp3', 'the failed count is never started again by a decided answer', 'bridge.py',
     [('        self._gate_failures = 0  # a decided answer ends a run of `failed` answers\n', '')]),
    ('gp4', 'the gate closes one failed answer early (threshold off by one)', 'bridge.py',
     [('            if self._gate_failures >= g.failed_threshold:', '            if self._gate_failures >= g.failed_threshold - 1:')]),
    ('gp5', 'the warn line for a failed answer carries the usig', 'bridge.py',
     [('            self._busy.end(self.log)\n            self.log.warn("gate_probe_not_ok", **probe_log_fields(obj))', '            self._busy.end(self.log)\n            self.log.warn("gate_probe_not_ok", usig=obj.get("usig"), **probe_log_fields(obj))')]),
    ('gb9', 'closing the gate does not end a busy run (no run-ended line)', 'bridge.py',
     [('        self._busy.end(self.log)\n        if abandon:', '        if abandon:')]),
    ('gb11', 'a newly opened port does not start a new busy run and window', 'bridge.py',
     [('        self._busy.decided(now, self.log)  # a new link also starts a new busy run and a new recheck window\n', '')]),
    ('gb12', 'a failed answer does not end a busy run', 'bridge.py',
     [('            self._busy.end(self.log)\n            self.log.warn("gate_probe_not_ok"', '            self.log.warn("gate_probe_not_ok"')]),
    ('gb1', 'no back-off: a busy answer is always asked again after busy_retry_s', 'gate.py',
     [('        delay = gate.busy_retry_s if self.count <= gate.busy_backoff_after else gate.retry_s', '        delay = gate.busy_retry_s')]),
    ('gb2', 'the back-off starts one busy answer early (off by one)', 'gate.py',
     [('self.count <= gate.busy_backoff_after', 'self.count < gate.busy_backoff_after')]),
    ('gb3', 'busy never counts as failed, however long no decided answer has come', 'gate.py',
     [('        return delay, (now - self.since) > 2 * gate.recheck_s', '        return delay, False')]),
    ('gb4', 'busy counts as failed before the window has passed (once recheck_s, not twice)', 'gate.py',
     [('(now - self.since) > 2 * gate.recheck_s', '(now - self.since) > gate.recheck_s')]),
    ('gb5', 'every busy answer is a warning, not only the first of a run', 'gate.py',
     [('        if self.count == 1:\n            log.warn', '        if True:\n            log.warn')]),
    ('gb6', 'the end of a busy run is not logged', 'gate.py',
     [('            log.info("gate_probe_busy_run_ended", count=self.count)\n', '            pass\n')]),
    ('gb7', 'a decided answer does not start the window again (the time stays at the port opening)', 'gate.py',
     [('        self.end(log)\n        self.since = now', '        self.end(log)')]),
    ('gb8', 'the run-ended line carries the wrong count', 'gate.py',
     [('count=self.count)', 'count=self.count + 1)')]),
]

# Mutants of the WebSocket hold transport (hold.py, hold_transport.py, the hold config and exit status). They can
# only change what the hold tests cover, so each runs just those files.
HOLD_TESTS = ["tests/test_hold.py", "tests/test_hold_main.py", "tests/test_hold_contract_fixtures.py", "tests/test_hold_tls.py",
              "tests/test_dfu.py", "tests/test_nordic_dfu.py", "tests/test_dfu_stop.py", "tests/test_dfu_uf2.py",
             "tests/test_hello_after_dfu.py", "tests/test_config.py", "tests/test_event_timing.py"]
HOLD_MUTANTS = [
    # the version in a hello_uploaded line (console hello fields, explicit absence) and the state_dir default
    ("v1", "the firmware key is not read", "hold.py",
     [('HELLO_VERSION_FIELDS = ("firmware",)', 'HELLO_VERSION_FIELDS = ("fw",)')]),
    ("v2", "a version-like key of the old guesses is read as well", "hold.py",
     [('HELLO_VERSION_FIELDS = ("firmware",)', 'HELLO_VERSION_FIELDS = ("firmware", "version")')]),
    ("v3", "the upstream key is read as the version", "hold.py",
     [('HELLO_VERSION_FIELDS = ("firmware",)', 'HELLO_VERSION_FIELDS = ("firmware", "upstream")')]),
    ("v4", "an absent firmware reads the device name as the version", "hold.py",
     [('HELLO_VERSION_FIELDS = ("firmware",)', 'HELLO_VERSION_FIELDS = ("firmware", "hardware")')]),
    ("v5", "an absent version is not marked (source none left out)", "hold.py",
     [('    return None, "none"\n\n\ndef hello_own_epoch', '    return None, ""\n\n\ndef hello_own_epoch')]),
    ("v6", "the source is not logged", "hold.py",
     [('"firmware": fw, "firmware_source": fw_source, "epoch"', '"firmware": fw, "epoch"')]),
    ("v10", "the whole hello is logged", "hold.py",
     [('"firmware": fw, "firmware_source": fw_source, "epoch"', '"hello": self._hello, "firmware": fw, "firmware_source": fw_source, "epoch"')]),
    ("v11", "the version is added to the uploaded hello", "hold.py",
     [('self._upload("iface_hello", "hello", {"hello": self._hello})', 'self._upload("iface_hello", "hello", {"hello": {**self._hello, "mecon_firmware_version": "x"}})')]),
    ("i1v", "the version label check is dropped", "hold.py",
     [('        if isinstance(v, str) and _VERSION_RE.fullmatch(v):', '        if isinstance(v, str) and v:')]),
    ("i2v", "the version label check allows 65 characters", "hold.py",
     [('{1,64}")\nEPOCH_MAX', '{1,65}")\nEPOCH_MAX')]),
    ("i3v", "a bad version is marked none, not invalid", "hold.py",
     [('        return None, "invalid"\n    return None, "none"', '        return None, "none"\n    return None, "none"')]),
    ("i4v", "a version label check that only matches a prefix", "hold.py",
     [('_VERSION_RE.fullmatch(v)', '_VERSION_RE.match(v)')]),
    ("i1e", "the epoch range check is dropped", "hold.py",
     [(' and 0 <= v <= EPOCH_MAX:', ':')]),
    ("i2e", "a bad epoch is marked none, not invalid", "hold.py",
     [('        return v, "hello"\n    return None, "invalid"', '        return v, "hello"\n    return None, "none"')]),
    ("e1", "the hello's own epoch is never used", "hold.py",
     [('        return v, "hello"\n    return None, "invalid"', '        return None, "none"\n    return None, "invalid"')]),
    ("e2", "the hello's own epoch wins over the frame epoch", "hold.py",
     [('(self._hello_epoch, "frame") if self._hello_epoch is not None else hello_own_epoch(self._hello)', 'hello_own_epoch(self._hello) if hello_own_epoch(self._hello)[0] is not None else (self._hello_epoch, "frame")')]),
    ("e3", "a boolean epoch counts", "hold.py",
     [('isinstance(v, int) and not isinstance(v, bool) and 0 <= v', 'isinstance(v, int) and 0 <= v')]),
    ("e4", "a negative epoch counts", "hold.py",
     [('not isinstance(v, bool) and 0 <= v <= EPOCH_MAX', 'not isinstance(v, bool) and v <= EPOCH_MAX')]),
    ("e5", "the epoch source is not logged", "hold.py",
     [('"epoch": ep, "epoch_source": ep_source}', '"epoch": ep}')]),
    ("s1", "STATE_DIRECTORY is ignored", "config.py",
     [('    first = (e.get("STATE_DIRECTORY") or "").split(":")[0]', '    first = ""')]),
    ("s2", "a colon-separated STATE_DIRECTORY is not split", "config.py",
     [('.split(":")[0]', '')]),
    ("s3", "the last of a colon-separated STATE_DIRECTORY is used", "config.py",
     [('.split(":")[0]', '.split(":")[-1]')]),
    ("s4", "a relative STATE_DIRECTORY is used", "config.py",
     [('    return first if first.startswith("/") else FIXED_STATE_DIR', '    return first or FIXED_STATE_DIR')]),
    ("s5", "STATE_DIRECTORY beats an explicit state_dir", "config.py",
     [('state_dir = _get(d, "state_dir", str, default_state_dir(), errs, "dfu")', 'state_dir = _get(d, "state_dir", str, default_state_dir(), errs, "dfu")\n    if os.environ.get("STATE_DIRECTORY"):\n        state_dir = default_state_dir()')]),
    ("s6", "the fixed default changed", "config.py",
     [('FIXED_STATE_DIR = "/var/lib/mecon-connector"', 'FIXED_STATE_DIR = "/var/lib/connector"')]),
    ("h1", "the wire is re-serialised before it reaches the device", "hold.py",
     [("if self._write_request(r.wire, now):", "if self._write_request(json.dumps(json.loads(r.wire)).encode(), now):")]),
    ("h1b", "the wire is stripped before it reaches the device", "hold.py",
     [("if self._write_request(r.wire, now):", "if self._write_request(r.wire.strip(), now):")]),
    ("h2", "no iface_relay after a reconnect", "hold.py",
     [("this socket.\n        if self._send(self._relay_frame()):\n", 'this socket.\n        if self.m.get("hold_connect_attempts_total", "ok") <= 1 and self._send(self._relay_frame()):\n')]),
    ("h3", "the agent reconnects after refused", "hold.py",
     [('                self._stop_hold("refused", self._refused)  # never a takeover; retried only as section 2.5 allows', "                pass"),
      ("        if self._refused is not None:\n            self._end_session()", "        if False:\n            self._end_session()"),
      ("        elif code == 1008:", "        elif code == 1008 and self._refused is None:")]),
    ("h4", "a rejected token (close 1008, or a 401/403 handshake) is retried", "hold.py",
     [('        if kind == "bad_token":\n            self._stop_hold', '        if False:\n            self._stop_hold'),
      ("        elif code == 1008:", "        elif False:")]),
    ("h4b", "an HTTP 403 on the upgrade is retried", "hold_transport.py",
     [('"bad_token" if e.response.status_code in (401, 403) else "http"', '"http"')]),
    ("h35", "the console wire bound is 1,593 again (prefix counted inside 1,600)", "framing.py",
     [("CONSOLE_MAX_WIRE = 1600  #", "CONSOLE_MAX_WIRE = 1593  #")]),
    ("h5", "the token appears in a log line", "hold_transport.py",
     [("        threading.Thread(target=self._run, args=(session, token)", '        __import__("sys").stderr.write("hold connect with " + token + "\\n")\n        threading.Thread(target=self._run, args=(session, token)')]),
    ("h6", "the Connector's own probe answer is uploaded", "hold.py",
     [("never uploaded\n            return", 'never uploaded\n            self._upload_text(payload, "iface_result", "result", {})\n            return')]),
    ("h7", "a second request is sent before the first is answered", "hold.py",
     [("            if now < s.deadline:\n                return", "            if now < s.deadline:\n                self._dispatch_relay(now)\n                return")]),
    ("h8", "a request is never abandoned (no device wait)", "hold.py",
     [('self._slot = _Slot("relay", r.id, now + self.hc.request_timeout_s)', 'self._slot = _Slot("relay", r.id, now + 1e9)')]),
    ("h9", "a duplicate id in flight is not ignored", "hold.py",
     [("        elif (self._slot is not None and self._slot.kind == \"relay\" and self._slot.id == rid) or any(\n            q.id == rid for q in self._queue\n        ):", "        elif False:")]),
    ("h10", "a refused acknowledgement makes the agent send the same frame again", "hold.py",
     [('        if not self._send({"type": typ, "ref": self._ref, **extra}):', '        self._last = {"type": typ, "ref": self._ref, **extra}\n        if not self._send({"type": typ, "ref": self._ref, **extra}):'),
      ('self.log.warn("hold_ack_refused", of=of, outcome=outcome)', 'self.log.warn("hold_ack_refused", of=of, outcome=outcome)\n            self._send(self._last)')]),
    ("h11", "a duplicate acknowledgement is not told from an accepted one", "hold.py",
     [('        elif outcome == "duplicate":', "        elif False:")]),
    ("h12", "an event whose stream is `result` is forwarded", "hold.py",
     [('STREAM_RE.match(name) and name != "result":', "STREAM_RE.match(name):")]),
    ("h12b", "any event name is forwarded as a stream", "hold.py",
     [('isinstance(name, str) and STREAM_RE.match(name) and name != "result":', 'isinstance(name, str) and name != "result":')]),
    ("h13", "the socket stays open when the device link drops", "hold.py",
     [('        self._close_hold("device_link_lost", now)\n        self._close_gate("serial_lost", now)', '        self._close_gate("serial_lost", now)'),
      ("            if not keep:\n                self._close_hold", "            if False:\n                self._close_hold")]),
    ("h14", "the socket opens without a device link, a hello or an open gate", "hold.py",
     [("        want = keep and self._gate_open", "        want = True")]),
    ("h15", "the hold is closed with a code other than 1000 on stop", "hold.py",
     [('        self._dfu_gen += 1  # a fetch or transfer still running reports into nothing\n        self.transport.close(1000, "stopped")',
       '        self._dfu_gen += 1  # a fetch or transfer still running reports into nothing\n        self.transport.close(1001, "stopped")')]),
    ("h16", "the console's bare CR is written before every request", "hold.py",
     [('if self.cfg.device.mode == "console" and not self._console_primed:', 'if self.cfg.device.mode == "console":')]),
    ("h16b", "the console's bare CR is never written", "hold.py",
     [('if self.cfg.device.mode == "console" and not self._console_primed:', 'if False:')]),
    ("h17", "a console wire with CR or LF is written", "hold.py",
     [('elif self.cfg.device.mode == "console" and (b"\\r" in data or b"\\n" in data):', "elif False:")]),
    ("h18", "an over-long wire is written", "hold.py",
     [("        elif len(data) > self._max_wire:", "        elif False:")]),
    ("h19", "an unsigned uplink message does not close the gate", "hold.py",
     [('        if self._gate_open and (obj is None or "usig" not in obj):', "        if False:")]),
    ("h20", "the gate opens on a device with no record", "hold.py",
     [('        elif label == "provisioned":\n            self._busy.decided(now, self.log)\n            self._gate_result(True, "", now)',
       '        elif label in ("provisioned", "none"):\n            self._busy.decided(now, self.log)\n            self._gate_result(True, "", now)')]),
    ("h21", "the gate opens when the device does not answer", "hold.py",
     [('            self.m.inc("downlink_gate_probes_total", 1, "timeout")\n            self._gate_result(False, "probe_failed", now)',
       '            self.m.inc("downlink_gate_probes_total", 1, "timeout")\n            self._gate_result(True, "", now)')]),
    ("h22", "the token is sent in the URL query", "hold_transport.py",
     [("                c.ws_url,\n", '                c.ws_url + "?access_token=" + kw.get("additional_headers", {}).get("Authorization", "x x").split(" ")[1],\n')]),
    ("h23", "the subprotocol form leaves out mecon-bridge", "hold_transport.py",
     [('kw["subprotocols"] = [SUBPROTOCOL, f"bearer.{token}"]', 'kw["subprotocols"] = [f"bearer.{token}"]')]),
    ("h24", "a world-readable token file is accepted", "config.py",
     [("if os.stat(path).st_mode & 0o004:", "if os.stat(path).st_mode & 0o000:")]),
    ("h25", "a stopped hold exits 0", "__main__.py",
     [("        return EXIT_HOLD_STOPPED", "        return 0")]),
    ("h26", "systemd restarts a hold that was refused (exit status 3)", "../../deploy/systemd/mecon-connector.service",
     [("RestartPreventExitStatus=2 3", "RestartPreventExitStatus=2")]),
    ("h27", "an uploaded text is re-serialised", "hold.py",
     [('            text = payload.decode("utf-8")', '            text = json.dumps(json.loads(payload.decode("utf-8")))')]),
    ("h28", "iface_hello is not sent after the relay", "hold.py",
     [("            self.m.inc(\"hold_relay_declared_total\")\n        self._upload_hello(\"socket_open\")\n        if self._dfu_phase in DFU_RECONNECT",
       "            self.m.inc(\"hold_relay_declared_total\")\n        if self._dfu_phase in DFU_RECONNECT")]),
    ("h29", "an unknown frame type closes the socket", "hold.py",
     [('            self._ignored("unknown_type")  # a Backend may send other types; they are ignored, never a close', '            self._ignored("unknown_type")\n            self.transport.close(1000, "x")')]),
    ("h30", "the backoff is not 1, 2, 4, 8, 15", "hold.py",
     [("BACKOFF_S = (1.0, 2.0, 4.0, 8.0, 15.0)", "BACKOFF_S = (1.0, 2.0, 4.0, 8.0, 16.0)")]),
    ("h31", "the backoff counter is not reset when a socket opens", "hold.py",
     [("        self._attempt = 0\n        self._refused = None", "        self._refused = None")]),
    ("h32", "an event is dropped without a count when the hold is down", "hold.py",
     [('        if self._state != "connected":\n            self.m.inc("upstream_dropped_total", 1, "socket_down")\n            if timing is not None:',
       '        if self._state != "connected":\n            if timing is not None:')]),
    ("h33", "the Backend's refusal text is not shown to the operator", "hold.py",
     [('            self._refused = reason if isinstance(reason, str) else "refused"', '            self._refused = "refused"')]),
    ("h34", "a late answer to a request that was not asked is uploaded", "hold.py",
     [('            else:\n                self.m.inc("upstream_dropped_total", 1, "unmatched")', '            else:\n                self._upload_text(payload, "iface_result", "result", {})')]),
    # the hello after a serial DFU comes only from a hello read on the reopened port, in the device's current boot
    ("hd1", "a hello kept from another application link is uploaded", "hold.py",
     [("if self._link is None or self._hello_gen != self._link_gen or self._hello_stale:", "if self._link is None or self._hello_stale:")]),
    ("hd2", "a hello kept from before the device's last reboot is uploaded", "hold.py",
     [("if self._link is None or self._hello_gen != self._link_gen or self._hello_stale:", "if self._link is None or self._hello_gen != self._link_gen:")]),
    ("hd3", "the guard does not apply to the hello sent with dfu_resumed", "hold.py",
     [("if self._link is None or self._hello_gen != self._link_gen or self._hello_stale:",
       'if source != "dfu_resumed" and (self._link is None or self._hello_gen != self._link_gen or self._hello_stale):')]),
    ("hd4", "a reboot seen in the device's answer to its enrolment probe is not noticed", "hold.py",
     [("                self._note_reboot(now)\n                if kind == \"hello\":", "                if kind == \"hello\":")]),
    ("hd5", "a hello page of a new boot is merged with pages of the boot before", "hold.py",
     [("                    return  # a page of the new boot never joins pages of the old one; the first page is asked again", "                    pass")]),
    ("hd6", "an uploaded hello is not logged", "hold.py",
     [('        self.log.info("hello_uploaded", source=source, **fields)\n', "")]),
    ("hd7", "a dropped hello is not logged", "hold.py",
     [('            self.log.warn("hello_dropped", reason=reason, source=source, **fields)\n', "")]),
    ("hd8", "the uploaded-hello log line carries the whole hello (keys and signatures)", "hold.py",
     [('self.log.info("hello_uploaded", source=source, **fields)', 'self.log.info("hello_uploaded", source=source, hello=json.dumps(self._hello), **fields)')]),
    ("hd9", "the uploaded-hello log line always says fresh_read", "hold.py",
     [('self.log.info("hello_uploaded", source=source, **fields)', 'self.log.info("hello_uploaded", source="fresh_read", **fields)')]),
    ("hd10", "the uploaded-hello log line carries no firmware version", "hold.py",
     [('"firmware": fw, "firmware_source": fw_source, "epoch"', '"firmware": None, "firmware_source": fw_source, "epoch"')]),
    ("hd11", "the uploaded-hello log line carries the wrong epoch", "hold.py",
     [('(self._hello_epoch, "frame")', '(0, "frame")')]),
    ("hd12", "a reboot first seen in the hello answer leaves the downlink gate open", "hold.py",
     [('                    self._close_gate("epoch_changed", now)  # as for any other first sight of a reboot\n', "")]),
    # the bounded retry of a refusal right after the Connector's own close (contracts/connector-hold/v1 section 2.5)
    ("rr1", "a refusal is retried whatever its reason", "hold.py",
     [("        if reason != REFUSED_RETRY_REASON or self._own_close_at is None:", "        if self._own_close_at is None:")]),
    ("rr2", "a refusal is retried with no own close before it", "hold.py",
     [("        if reason != REFUSED_RETRY_REASON or self._own_close_at is None:", "        if reason != REFUSED_RETRY_REASON:"),
      ("        if now + delay - self._own_close_at > REFUSED_RETRY_WINDOW_S:",
       "        if self._own_close_at is not None and now + delay - self._own_close_at > REFUSED_RETRY_WINDOW_S:")]),
    ("rr3", "refusals are retried without a bound on their number", "hold.py",
     [("        if self._refused_retries >= REFUSED_RETRY_MAX:\n            return False", "        if False:\n            return False")]),
    ("rr4", "the 30 s window is not checked", "hold.py",
     [("        if now + delay - self._own_close_at > REFUSED_RETRY_WINDOW_S:", "        if False:")]),
    ("rr5", "the retry count is not started again after a successful connect", "hold.py",
     [("        self._own_close_at = now\n        self._refused_retries = 0", "        self._own_close_at = now")]),
    # bootloader serial DFU (contracts/connector-hold/v1 section 12)
    ("x1", "the package's SHA-256 is not checked", "nordic_dfu.py",
     [('    if hashlib.sha256(data).hexdigest() != sha256:\n', '    if False:\n')]),
    ("x2", "the package's size is not checked", "nordic_dfu.py",
     [("    if len(data) != size:\n", "    if False:\n")]),
    ("x3", "the socket is kept on any link loss while DFU is configured (no arm check)", "hold.py",
     [('        if why == "device_link_lost" and self._dfu_keeps_socket():', '        if why == "device_link_lost" and self._dfu_cfg is not None:')]),
    ("x3b", "DFU is entered on a link loss without an armed job", "hold.py",
     [('        if self._dfu_phase == "armed" and self._dfu_fetch_state == "ok" and not self._dfu_window_over(now):',
       '        if self._dfu_cfg is not None and (self._dfu_phase != "armed" or not self._dfu_window_over(now)):')]),
    ("x4", "the arming window is not checked", "hold.py",
     [("        return now - self._dfu_armed_at > self._dfu_cfg.arm_window_s", "        return False")]),
    ("x5", "the bootloader port is opened while no job is armed", "hold.py",
     [('            if now >= self._next_open and self._dfu_phase not in ("waiting-bootloader", "transferring"):\n                self._try_open(now)\n',
       '            if now >= self._next_open and self._dfu_phase not in ("waiting-bootloader", "transferring"):\n                self._try_open(now)\n'
       '            if self._boot_opener is not None and self._dfu_phase == "none":\n                try:\n                    self._boot_opener().close()\n'
       '                except Exception:  # noqa: BLE001\n                    pass\n')]),
    ("x6", "serial_dfu is declared when DFU is off", "hold.py",
     [("        if self._dfu_cfg is not None and self._dfu_usable:\n            return {\"type\": \"iface_relay\", \"serial_dfu\": True}",
       "        if True:\n            return {\"type\": \"iface_relay\", \"serial_dfu\": True}")]),
    ("x7", "any acknowledgement is taken as the packet's own (ack number not checked)", "nordic_dfu.py",
     [("                if ack == want:\n", "                if ack is not None:\n")]),
    ("x8", "DFU is entered on a reset before ready (the window runs from the job)", "hold.py",
     [('        if self._dfu_phase == "armed" and self._dfu_fetch_state == "ok" and not self._dfu_window_over(now):',
       '        if self._dfu_phase == "armed" and not self._dfu_window_over(now):')]),
    ("x9", "the current dfu_state is not sent again on a new socket", "hold.py",
     [("            self._send(self._dfu_last)  # a new socket", "            pass  # a new socket")]),
    ("x10", "a failed job holds the socket for ever (no cap)", "hold.py",
     [("        return now - self._dfu_failed_at >= self._dfu_cfg.failed_hold_s", "        return False")]),
    ("x11", "a bootloader port the device selector also takes is used", "hold.py",
     [("            self._boot_opener.avoid = self.cfg.device.selector", "            self._boot_opener.avoid = None")]),
    ("x12", "an application port the bootloader selector also takes is used while a DFU waits", "hold.py",
     [("            self.opener.avoid = dc.bootloader if dc is not None and self._dfu_phase in DFU_RECONNECT else None",
       "            self.opener.avoid = None")]),
    # a stop during a bootloader transfer
    ("z1", "the transfer ignores the stop signal (no check before a frame)", "nordic_dfu.py",
     [("        if self.stop is not None and self.stop.is_set():\n            raise TransferInterrupted", "        if False:\n            raise TransferInterrupted")]),
    ("z1b", "shutdown never sets the transfer's stop signal", "hold.py",
     [("        self._dfu_halt.set()  # a transfer ends", "        pass  # a transfer ends")]),
    ("z2", "the bootloader port is not closed by the writer", "hold.py",
     [('            finally:\n                link.close()\n            if err is not None and past_erase', '            finally:\n                pass\n            if err is not None and past_erase')]),
    ("z3", "the stop packet is sent anyway when the stop comes after the last data packet", "nordic_dfu.py",
     [("        if self.stop is not None and self.stop.is_set():\n            raise TransferInterrupted", "        if self.stop is not None and self.stop.is_set() and self.sent < self.total:\n            raise TransferInterrupted")]),
    ("z7", "the real sleep is not swapped for the stop signal (a stop sits out the erase wait)", "hold.py",
     [("            sleep = halt.wait  # a long wait", "            pass  # a long wait")]),
    ("z4", "shutdown waits for the writer without a bound", "hold.py",
     [("            w.join(dc.stop_wait_s)", "            w.join()")]),
    ("z5", "dfu_interrupted carries the wrong packet count", "hold.py",
     [('sent=e.sent, total=e.total)', 'sent=e.sent + 1, total=e.total)')]),
    ("z5b", "the acknowledged data packets are not counted as they go", "nordic_dfu.py",
     [("            self.sent = count + 1\n", "            self.sent = count\n")]),
    ("z5c", "dfu_interrupted carries the wrong total", "nordic_dfu.py",
     [("        self.total = len(chunks)\n", "        self.total = len(chunks) - 1\n")]),
    ("z6", "dfu_progress cadence is off by one", "hold.py",
     [("            if sent % DFU_PROGRESS_EVERY == 0 or sent == total:", "            if (sent + 1) % DFU_PROGRESS_EVERY == 0 or sent == total:")]),
    ("z6b", "dfu_progress is not logged at the end", "hold.py",
     [("            if sent % DFU_PROGRESS_EVERY == 0 or sent == total:", "            if sent % DFU_PROGRESS_EVERY == 0:")]),
    ("z6c", "dfu_progress is logged for every packet", "hold.py",
     [("            if sent % DFU_PROGRESS_EVERY == 0 or sent == total:", "            if True:")]),
    # a board that needs a UF2 copy (detected, reported, never retried by serial, never reported recovered)
    ("u1", "a transfer cut before the first data packet counts as past the erase (sent >= 0)", "hold.py",
     [("    return sent > 0", "    return sent >= 0")]),
    ("u2", "the marker is never written", "hold.py",
     [("            write_marker(self._dfu_cfg.state_dir, mark)", "            pass")]),
    ("u3", "the marker is ignored at start", "hold.py",
     [("            self._uf2 = read_marker(dc.state_dir)", "            self._uf2 = None")]),
    ("u4", "a serial retry is allowed while marked", "hold.py",
     [("        if mark is not None:\n            self._enter_uf2(mark)", "        if False:\n            self._enter_uf2(mark)")]),
    ("u5", "the marker is cleared on the application port without a hello", "hold.py",
     [("        if self._link is not None and self._hello is not None:\n            assert self._dfu_cfg is not None and self._uf2", "        if self._link is not None:\n            assert self._dfu_cfg is not None and self._uf2")]),
    ("u6", "the connector_device frame does not carry the needs-uf2 state", "hold.py",
     [('frame.update({"dfu_state": UF2, "job"', 'frame.update({"job"')]),
    ("u6b", "the health snapshot does not carry the needs-uf2 state", "hold.py",
     [('            snap["dfu_needs_uf2"] = ', '            snap["x"] = ')]),
    ("u7", "a new job is not refused while marked", "hold.py",
     [("        if phase == UF2:\n            # Never a serial transfer", "        if False:\n            # Never a serial transfer")]),
    ("u8", "the marker is written in place, not atomically", "dfu_marker.py",
     [('    tmp = path + ".tmp"', "    tmp = path")]),
    ("u9", "the marker file is left behind when cleared", "hold.py",
     [("                clear_marker(self._dfu_cfg.state_dir)", "                pass")]),
    ("u10", "the bootloader port is never looked for without an application port", "hold.py",
     [('            probe = getattr(self._boot_opener, "present", None)', "            probe = None")]),
    ("u11", "the marker is written by the loop, not the writer (a stop at shutdown leaves none)", "hold.py",
     [("                mark = self._record_uf2(jid, tr.sent, tr.total, err)  # here", "                mark = None  # here")]),
    ("u12", "a state_dir that cannot be written is ignored (serial DFU stays on)", "hold.py",
     [("                self._dfu_usable = False  # a restart", "                pass  # a restart")]),
    ("u13", "the marker clears on any hello (the identity is not compared)", "hold.py",
     [("            if who is None or hello_identity(self._hello) != who:", "            if False:")]),
    ("u14", "the device identity is read from the wrong field (device_id, not node_key)", "hold.py",
     [('    v = hello.get("node_key")', '    v = hello.get("device_id")')]),
    ("u15", "a marker with no identity clears on a hello", "hold.py",
     [("            if who is None or hello_identity(self._hello) != who:", "            if who is not None and hello_identity(self._hello) != who:")]),
    ("u16", "a retry after an erase-phase cut that never returns ends in plain failed", "hold.py",
     [("                if self._backstop:  # a retry after", "                if False:  # a retry after")]),
    ("u16b", "a retry after an erase-phase cut whose port returns without a hello ends abandoned", "hold.py",
     [("            elif self._backstop and self._hello is None and", "            elif False and self._hello is None and")]),
    ("u17", "an erase-phase cut is not remembered for the retry", "hold.py",
     [("        self._erase_cut = True  # before the first", "        pass  # before the first")]),
    ("u18", "a hello from another device is not logged", "hold.py",
     [('''                    self.log.warn("dfu_needs_uf2_other_device", job=mark["job"],  # kept: only the same device clears it\n                                  hint=f"if this board was recovered by UF2 and its node key changed, remove {path}")''', "                    pass")]),
    ("u20", "the other-device warning carries no hint", "hold.py",
     [('''                    self.log.warn("dfu_needs_uf2_other_device", job=mark["job"],  # kept: only the same device clears it\n                                  hint=f"if this board was recovered by UF2 and its node key changed, remove {path}")''', '''                    self.log.warn("dfu_needs_uf2_other_device", job=mark["job"])''')]),
    ("u19", "an unreadable marker file is read as no marker", "dfu_marker.py",
     [("    except OSError:\n        return dict(UNREADABLE)", "    except OSError:\n        return None")]),
    ("u21", "the identity is not cleared when a new application link opens", "hold.py",
     [("        self._last_identity = None  # a new application link is", "        pass  # a new application link is")]),
    ("u22", "a dfu_job is armed before the current link's hello", "hold.py",
     [("        elif phase in (\"none\", \"armed\") and self._hello is None:", "        elif False:")]),
    ('gp1h', 'a busy answer to deployment.get is read as not provisioned (the code before Issue 151)', 'hold.py',
     [('        if label == "busy":\n            # The gate', '        if label == "busy":\n            self._gate_result(False, "not_provisioned", now)\n            return\n        if label == "busy":\n            # The gate')]),
    ('gp2h', 'no quick retry after a busy answer (asked again on the normal interval)', 'hold.py',
     [('                self._next_probe = now + delay', '                self._next_probe = now + (g.recheck_s if self._gate_open else g.retry_s)')]),
    ('gp3h', 'the failed count is never started again by a decided answer', 'hold.py',
     [('        self._gate_failures = 0  # a decided answer ends a run of `failed` answers\n', '')]),
    ('gp4h', 'the gate closes one failed answer early (threshold off by one)', 'hold.py',
     [('            if self._gate_failures >= g.failed_threshold:', '            if self._gate_failures >= g.failed_threshold - 1:')]),
    ('gp5h', 'the warn line for a failed answer carries the usig', 'hold.py',
     [('            self._busy.end(self.log)\n            self.log.warn("gate_probe_not_ok", **probe_log_fields(obj))', '            self._busy.end(self.log)\n            self.log.warn("gate_probe_not_ok", usig=obj.get("usig"), **probe_log_fields(obj))')]),
    ('gb9h', 'closing the gate does not end a busy run (no run-ended line)', 'hold.py',
     [('        self._busy.end(self.log)\n        self._next_probe = now', '        self._next_probe = now')]),
    ('gb11h', 'a newly opened port does not start a new busy run and window', 'hold.py',
     [('        self._busy.decided(now, self.log)  # a new link also starts a new busy run and a new recheck window\n', '')]),
    ('gb12h', 'a failed answer does not end a busy run', 'hold.py',
     [('            self._busy.end(self.log)\n            self.log.warn("gate_probe_not_ok"', '            self.log.warn("gate_probe_not_ok"')]),
    ('gb1h', 'no back-off: a busy answer is always asked again after busy_retry_s', 'gate.py',
     [('        delay = gate.busy_retry_s if self.count <= gate.busy_backoff_after else gate.retry_s', '        delay = gate.busy_retry_s')]),
    ('gb2h', 'the back-off starts one busy answer early (off by one)', 'gate.py',
     [('self.count <= gate.busy_backoff_after', 'self.count < gate.busy_backoff_after')]),
    ('gb3h', 'busy never counts as failed, however long no decided answer has come', 'gate.py',
     [('        return delay, (now - self.since) > 2 * gate.recheck_s', '        return delay, False')]),
    ('gb4h', 'busy counts as failed before the window has passed (once recheck_s, not twice)', 'gate.py',
     [('(now - self.since) > 2 * gate.recheck_s', '(now - self.since) > gate.recheck_s')]),
    ('gb5h', 'every busy answer is a warning, not only the first of a run', 'gate.py',
     [('        if self.count == 1:\n            log.warn', '        if True:\n            log.warn')]),
    ('gb6h', 'the end of a busy run is not logged', 'gate.py',
     [('            log.info("gate_probe_busy_run_ended", count=self.count)\n', '            pass\n')]),
    ('gb7h', 'a decided answer does not start the window again (the time stays at the port opening)', 'gate.py',
     [('        self.end(log)\n        self.since = now', '        self.end(log)')]),
    ('gb8h', 'the run-ended line carries the wrong count', 'gate.py',
     [('count=self.count)', 'count=self.count + 1)')]),
    ("gb13h", "three failed answers in hold mode keep the hold (the closed state is not for good after probe_failed)", "hold.py",
     [("            self._gate_closed_for_good = True  # every close", "            self._gate_closed_for_good = reason != \"probe_failed\"  # every close")]),
    # [log] event_timing (Issue 229): off by default, a hash and never the text, every outcome logged once
    ("et1", "event_timing is on whatever the config says", "hold.py",
     [("self._timing_on = cfg.event_timing", "self._timing_on = True")]),
    ("et2", "event_timing is accepted with the MQTT transport", "config.py",
     [('if event_timing is True and transport != "hold":', "if False:")]),
    ("et3", "the hash is not the start of SHA-256 over the exact text", "hold.py",
     [("hashlib.sha256(payload).hexdigest()[:16]", "hashlib.sha256(payload).hexdigest()[-16:]")]),
    ("et4", "the message text is logged in place of its hash", "hold.py",
     [("_Timing(hashlib.sha256(payload).hexdigest()[:16], name,", "_Timing(payload.decode()[:200], name,")]),
    ("et5", "a refused ack is logged as accepted", "hold.py",
     [('            word = "refused"', '            word = "accepted"')]),
    ("et6", "a duplicate ack is logged as accepted", "hold.py",
     [('            word = "duplicate"', '            word = "accepted"')]),
    ("et7", "an event with no ack is never logged", "hold.py",
     [("now - t.sent_mono >= EVENT_TIMING_ACK_WAIT_S]", "now - t.sent_mono >= EVENT_TIMING_ACK_WAIT_S * 100]")]),
    ("et8", "an ack timeout is logged on every step", "hold.py",
     [('self._timing_line(self._timing.pop(ref), "ack_timeout")', 'self._timing_line(self._timing[ref], "ack_timeout")')]),
    ("et9", "an upload left unacked when the session ends is not logged", "hold.py",
     [('        for t in self._timing.values():\n            self._timing_line(t, "uncertain")',
       '        for t in self._timing.values():\n            pass')]),
    ("et10", "an event dropped with the socket down is not logged", "hold.py",
     [('"socket_down")\n            if timing is not None:\n                self._timing_line(timing, "not_sent")\n            return',
       '"socket_down")\n            return')]),
    ("et11", "the Backend's refusal text is not cut", "hold.py",
     [('for c in detail)[:64]', 'for c in detail)[:200]')]),
    ("et12", "the ack time is not recorded", "hold.py",
     [("ack_at=self._wall(), detail=", "ack_at=None, detail=")]),
    ("et13", "the send time is not recorded", "hold.py",
     [("            timing.sent_at = self._wall()\n", "")]),
    ("et14", "the boot epoch is not recorded", "hold.py",
     [("name, _epoch_of(obj), self._wall())", "name, None, self._wall())")]),
    ("et15", "the timing map is unbounded", "hold.py",
     [("            if len(self._timing) >= MAX_PENDING_REFS:", "            if False:")]),
]


TIMEOUT_S = 900  # a mutant that hangs the tests is not a kill
SUITE = ["--deselect", "tests/test_integration_mosquitto.py"]  # the whole suite, as the baseline runs it


def run_tests(files=None, tests=None):
    """Run pytest on ``tests`` (node ids from the coverage map), else on ``files``, else on the whole suite."""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    args = list(tests) if tests else list(files) if files else list(SUITE)
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider", *args],
                           cwd=ROOT, capture_output=True, text=True, env=env, timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return -1, "timeout"
    return p.returncode, p.stdout + p.stderr


def judge(narrowed, rc, out, rerun):
    """The verdict on one mutant: ("killed" | "survived" | "noverdict", output, note). ``rc`` and ``out`` are the result
    on the selection it ran; ``narrowed`` says that selection was the coverage map's. A mutant that survives a narrowed
    selection is run once more, by ``rerun()`` (the old selection, returning (rc, out)), before it counts as a survivor: a
    line only a fixture, a subprocess or a thread reaches can hide a kill from the selected tests (note "on re-run").
    A failure with no named failing test (collection error, crash, timeout) is no verdict and is never re-run."""
    note = ""
    if rc == 0 and narrowed:
        rc, out = rerun()
        note = "on re-run"
    if rc == 0:
        return "survived", out, ""
    if not any(ln.startswith("FAILED") for ln in out.splitlines()):
        return "noverdict", out, ""
    return "killed", out, note


def mutant_tests(m, cmap, files):
    """(node ids to run, None) for a mutant from the coverage map, or (None, why it keeps its old selection).
    A hold mutant (``files`` given) keeps to its own test files: the mapped tests inside them."""
    mid, desc, fname, edits = m
    text = (SRC / fname).read_text("utf-8")
    locations = []
    for old, _new in edits:
        if text.count(old) != 1:
            return None, f"fallback: the text to replace is not found once in {fname}"
        first, last = mutation_cov.locate(text, old)
        locations.append((mutation_cov.rel_key(fname), first, last))
    tests, note = mutation_cov.select_tests(cmap, locations)
    if tests is not None and files:
        tests = [t for t in tests if t.split("::")[0] in files]
        if not tests:
            return None, "fallback: no mapped test is in the mutant's own test files"
    return tests, note


def main():
    if hasattr(sys.stdout, "reconfigure"):  # a test may pass a StringIO
        sys.stdout.reconfigure(line_buffering=True)  # each mutant's line as it ends: a job killed at its time limit keeps its log
    argv, all_tests = mutation_cov.all_tests_wanted(sys.argv[1:])
    count_only = "--count" in argv
    only = set(a for a in argv if a != "--count")  # optional: run only these mutant ids, for example `h3 h5`
    todo = [(m, None) for m in MUTANTS] + [(m, HOLD_TESTS) for m in HOLD_MUTANTS]
    if only:
        todo = [(m, f) for m, f in todo if m[0] in only]
    todo = mutation_select.select(todo, spans, ALWAYS)
    if count_only:
        mutation_select.report_count(len(todo))
        return 0
    shard = os.environ.get("MUTATION_SHARD", "")  # "i/n": run the i-th of n parts of the selection (CI splits the run)
    if shard:
        todo, err = mutation_select.shard_of(todo, shard)
        if err:
            print(f"{err}, not {shard!r}")
            return 2
        print(f"shard {shard}: {len(todo)} mutants")
    if not todo:
        print("no mutant selected for this run: nothing to try, no baseline run")
        return 0
    survivors = []
    with tempfile.TemporaryDirectory() as tmp:
        cmap = None
        if all_tests:
            rc, out = run_tests()
        else:  # the baseline is the same suite run, under the plugin that records which tests reach which lines
            rc, out, cmap, why = mutation_cov.control_run(ROOT, SRC, SUITE, TIMEOUT_S, tmp)
            if cmap is None and rc == 0:
                print(f"fallback: every mutant keeps its old test selection ({why})")
        if rc != 0:
            print("baseline fails; fix the tests first\n" + out[-2000:])
            return 2
        print("baseline passes" + ("" if all_tests else f"; coverage map of {len(cmap or {})} source files"))
        for m, files in todo:
            mid, desc, fname, edits = m
            path = SRC / fname
            original = path.read_text()
            tests, note = (None, None) if all_tests else mutant_tests(m, cmap, files)  # read before any edit is made
            if note:
                print(f"{mid}: {note}")
            try:
                text = original
                for old, new in edits:
                    if text.count(old) != 1:
                        print(f"{mid}: pattern not found exactly once ({text.count(old)}): {old[:60]!r}")
                        survivors.append(mid)
                        break
                    text = text.replace(old, new)
                else:
                    path.write_text(text)
                    t0 = time.monotonic()
                    rc, out = run_tests(files, tests)
                    state, out, how = judge(tests is not None, rc, out, lambda: run_tests(files))
                    took = time.monotonic() - t0
                    ran = f"[{mutation_cov.describe(tests)}; {took:.1f}s]"
                    if state == "survived":
                        survivors.append(mid)
                        print(f"{mid}: SURVIVED  {desc} {ran}")
                    elif state == "noverdict":
                        # A collection error, a crash of pytest or a timeout proves nothing about the rule.
                        survivors.append(mid)
                        print(f"{mid}: NO VERDICT (no named test failed: {'timeout' if out == 'timeout' else 'collection error or crash'})  {desc} {ran}")
                    else:
                        failed = [ln for ln in out.splitlines() if ln.startswith("FAILED")]
                        by = failed[0].split(' - ')[0]
                        if how:
                            print(f"{mid}: killed    {desc} (on re-run: {len(tests)} tests did not reach it) {ran}\n        by {by}")
                            print(f"{mid}: map gap, the narrowed tests that missed the kill: {' '.join(tests)}")
                        else:
                            print(f"{mid}: killed    {desc} {ran}\n        by {by}")
            finally:
                path.write_text(original)
    rc, out = run_tests()
    print("restored; baseline " + ("passes" if rc == 0 else "FAILS"))
    if rc != 0:
        # The run after the matrix proves the tree is back; when it fails, say why (a timeout, or the failing test).
        print(out[-2000:])
    total = len(todo)
    print(f"{total - len(survivors)} of {total} mutants killed ({len(MUTANTS)} transport and packaging and {len(HOLD_MUTANTS)} hold in all)")
    return 1 if survivors or rc != 0 else 0


if __name__ == "__main__":
    sys.exit(main())
