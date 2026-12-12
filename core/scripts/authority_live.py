#!/usr/bin/env python3
"""A live-test harness for Issue #520: a test board provisioned by cable with this core's Deployment authority set, a
request signed by this core's manager key run on it, and a request from a manager the set does not list refused.

It is a test tool, not part of the core. Run it inside the core's image or a venv with the core installed (it imports
``mecon_core`` and ``paho``). It talks to a board over a byte pipe: ``--bridge`` is a command whose stdin and stdout are
the board's serial port (for example a remote shell that runs a serial-to-stdio helper). It never opens a serial port
itself, never erases anything, and writes to the board only the setup requests, the provisioning, and nothing else.

Subcommands (each prints public values only; a credential is read from a mode-600 file and never printed):

  hello       read the board: ``hello`` and ``deployment.get`` (read-only). Writes ``--out`` with the device id, node
              key and Deployment state. Run first; nothing is written to the board.
  broker      write a mosquitto password file, ACL and config for the board and for the Backend login, from the
              device id and node key in ``--board``. Credentials are drawn here and written to mode-600 files.
  provision   write the broker profile (and anchor), then ``deployment.provision`` carrying this core's held set, then
              read the Deployment back. Refuses unless the board is the one expected, has no Deployment record, and
              its node key is the one in ``--board``.
  send        sign one request with ``--as member`` (the core's own manager key) or ``--as outsider`` (a key made
              here and listed in no set, never written anywhere) and deliver it ``--via usb`` (the same cable, the
              signed bytes sent as the request; needs no network from the board) or ``--via broker`` (published on the
              board's request topic). The authority contract (AUTHORITY.md 3.3) says the same signed bytes are valid
              on every transport. Over USB it also reads ``status.deployment.auth_rejections`` before and after, and
              asserts the answer: a member's request ``ok``, an outsider's ``refused`` with ``unknown_issuer``
              (check 2 of section 7). Exit status 2 when an assertion fails.

The framing follows hoejriis/mecon-firmware docs/contract/DEVICE_INTERFACE.md section 7 as the Reader's enrolment driver
(reader/src/device/enrolDriver.ts) uses it: a Companion takes ``0x7F`` frames inside the serial wrapper
(``<`` and a 16-bit little-endian length, answers behind ``>``); a Repeater or Room server takes the console line
``mecon> {json}``.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import secrets
import shutil
import shlex
import stat
import subprocess
import sys
import threading
import time

FRAME_BODY = 168
MAX_FRAMES = 25
HEX32 = set("0123456789abcdef")


def die(msg: str) -> "NoReturn":  # noqa: F821
    print(f"authority_live: {msg}", file=sys.stderr)
    sys.exit(1)


def read_secret(path: str) -> str:
    st = os.stat(path)
    if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o077:
        die(f"{os.path.basename(path)} must be a regular file with mode 600")
    with open(path, encoding="utf-8") as f:
        return f.read().strip()


def write_new_secret(path: str, text: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text + "\n")


# ---- the cable -----------------------------------------------------------------------------------------------------

class Cable:
    """One request at a time over a byte pipe to the board, with the device interface's framing."""

    def __init__(self, bridge: str | None, carriage: str, reply_s: float = 10.0, tcp: str | None = None) -> None:
        if carriage not in ("frames", "console"):
            die("--carriage is frames (a Companion) or console (a Repeater or Room server)")
        if bool(bridge) == bool(tcp):
            die("give exactly one of --bridge (a command piping the serial port) and --tcp HOST:PORT (a serial "
                "port on a TCP socket)")
        self.carriage, self.reply_s, self.xid, self.seq = carriage, reply_s, 0, 0
        if tcp:
            import socket
            host, _, port = tcp.rpartition(":")
            self.sock = socket.create_connection((host, int(port)), 10)
            self.sock.settimeout(None)
            self.proc = None
            self._in = self.sock.makefile("rb", buffering=0)
        else:
            self.proc = subprocess.Popen(shlex.split(bridge), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, bufsize=0)
            self._in = self.proc.stdout
        self.buf = bytearray()
        self.parts: dict[int, bytes] = {}
        self.cur = (-1, 0)
        self.answers: list[tuple[dict, str]] = []
        self.cv = threading.Condition()
        threading.Thread(target=self._read, daemon=True).start()

    def close(self) -> None:
        if self.proc is None:
            self.sock.close()
            return
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        self.proc.terminate()

    def _write(self, data: bytes) -> None:
        if self.proc is None:
            self.sock.sendall(data)
        else:
            self.proc.stdin.write(data)
            self.proc.stdin.flush()

    def _read(self) -> None:
        while True:
            chunk = self._in.read(256)
            if not chunk:
                return
            with self.cv:
                self.buf += chunk
                if self.carriage == "frames":
                    self._deframe()
                else:
                    self._lines()
                self.cv.notify_all()

    def _lines(self) -> None:
        while True:
            i = next((n for n, b in enumerate(self.buf) if b in (10, 13)), -1)
            if i < 0:
                del self.buf[:-8192]
                return
            line = bytes(self.buf[:i]).decode("utf-8", "replace").strip()
            del self.buf[:i + 1]
            if line.startswith("mecon> {"):
                self._take(line[len("mecon> "):])

    def _deframe(self) -> None:
        while True:
            while self.buf and self.buf[0] != 0x3E:
                del self.buf[0]
            if len(self.buf) < 3:
                return
            n = self.buf[1] | self.buf[2] << 8
            if n == 0 or n > 176:
                del self.buf[0]
                continue
            if len(self.buf) < 3 + n:
                return
            frame = bytes(self.buf[3:3 + n])
            del self.buf[:3 + n]
            if len(frame) >= 5 and frame[0] == 0x7F:
                xid, idx, count = frame[1], frame[2], frame[3]
                if (xid, count) != self.cur:
                    self.cur, self.parts = (xid, count), {}
                self.parts.setdefault(idx, frame[4:])
                if len(self.parts) == count:
                    self._take(b"".join(self.parts[i] for i in range(count)).decode("utf-8", "replace"))
                    self.cur, self.parts = (-1, 0), {}

    def _take(self, text: str) -> None:
        try:
            env = json.loads(text)
        except ValueError:
            return
        if isinstance(env, dict) and isinstance(env.get("status"), str):
            self.answers.append((env, text))

    def _units(self, text: str) -> list[bytes]:
        if self.carriage == "console":
            line = f"mecon> {text}\r".encode("utf-8")
            if len(line) > 1600:
                die("request too long for the console line")
            return [line[i:i + 64] for i in range(0, len(line), 64)]
        body = text.encode("utf-8")
        count = max(1, -(-len(body) // FRAME_BODY))
        if count > MAX_FRAMES:
            die("request too long for the frames")
        self.xid = (self.xid + 1) & 0xFF
        out = []
        for i in range(count):
            part = body[i * FRAME_BODY:(i + 1) * FRAME_BODY]
            payload = bytes([0x7F, self.xid, i, count]) + part
            out.append(b"<" + len(payload).to_bytes(2, "little") + payload)
        return out

    def ask(self, op: str, args: dict | None = None, *, raw_args_text: str | None = None) -> tuple[dict, str]:
        """One request and its answer. ``raw_args_text`` is the exact JSON text of ``args`` (the deployment record goes
        in byte for byte). Sent again after ``invalid``/``incomplete`` (nothing ran), at most twice."""
        for attempt in range(3):
            self.seq += 1
            rid = f"al{int(time.time()) % 100000}-{self.seq}"
            if raw_args_text is not None:
                text = json.dumps({"v": 1, "id": rid, "op": op, "args": "@@a@@"}, separators=(",", ":")) \
                    .replace('"@@a@@"', raw_args_text)
            else:
                text = json.dumps({"v": 1, "id": rid, "op": op, **({"args": args} if args is not None else {})},
                                  separators=(",", ":"))
            with self.cv:
                self.answers = [a for a in self.answers if a[0].get("id") != rid]
            for u in self._units(text):
                self._write(u)
                time.sleep(0.02)
            end = time.monotonic() + self.reply_s
            with self.cv:
                while time.monotonic() < end:
                    hit = next((a for a in self.answers if a[0].get("id") == rid), None)
                    if hit:
                        break
                    self.cv.wait(0.1)
                else:
                    hit = None
            if hit is None:
                die(f"no answer to {op} within {self.reply_s:.0f} s")
            if hit[0].get("status") == "invalid" and hit[0].get("error") == "incomplete" and attempt < 2:
                time.sleep(0.8)
                continue
            return hit
        raise AssertionError("unreachable")


def ask_raw(cable: Cable, text: str, rid: str) -> tuple[dict, str]:
    """Send ``text`` (a signed wrapper) as it is and return the first new answer whose id is ``rid`` or empty: a
    request refused at check 2 is refused before its body is parsed, so its answer may not name the id."""
    with cable.cv:
        cable.answers.clear()
    for u in cable._units(text):
        cable._write(u)
        time.sleep(0.02)
    end = time.monotonic() + cable.reply_s
    with cable.cv:
        while time.monotonic() < end:
            hit = next((a for a in cable.answers if a[0].get("id") in (rid, "", None)), None)
            if hit:
                return hit
            cable.cv.wait(0.1)
    die(f"no answer to the signed request within {cable.reply_s:.0f} s")


def hello(cable: Cable) -> dict:
    nonce = secrets.token_hex(16)
    env, _ = cable.ask("hello", {"nonce": nonce})
    if env.get("status") != "ok" or not isinstance(env.get("result"), dict):
        die(f"hello refused: {env.get('status')} {env.get('error')}")
    r = env["result"]
    got, _ = cable.ask("deployment.get")
    if got.get("status") != "ok":
        die(f"deployment.get refused: {got.get('status')} {got.get('error')}")
    state = (got.get("result") or {}).get("state") if isinstance(got.get("result"), dict) else None
    return {"device_id": r.get("device_id"), "node_key": r.get("node_key"), "role": r.get("role"),
            "nonce_fields": sorted(k for k in r if "nonce" in k and k not in ("nonce", "device_id_sig_nonce")),
            "_result": r,
            "hardware": r.get("hardware"), "firmware": r.get("firmware"),
            "capabilities_first_page": len(r.get("capabilities", [])), "has_mqtt": "mqtt.profile.anchor" in
            r.get("capabilities", []), "deployment_state": state, "deployment_get": got.get("result")}


def load_board(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        b = json.load(f)
    nk, di = b.get("node_key"), b.get("device_id")
    if not (isinstance(nk, str) and len(nk) == 64 and set(nk) <= HEX32) or not (
            isinstance(di, str) and len(di) == 32 and set(di) <= HEX32):
        die("--board has no device_id / node_key from a hello")
    return b


# ---- subcommands ---------------------------------------------------------------------------------------------------

def cmd_hello(a: argparse.Namespace) -> None:
    cable = Cable(a.bridge, a.carriage, tcp=a.tcp)
    try:
        out = hello(cable)
    finally:
        cable.close()
    out = {k: v for k, v in out.items() if not k.startswith("_")}
    if a.out:
        with open(a.out, "w", encoding="utf-8") as f:
            json.dump(out, f, indent=1)
    print(json.dumps(out, indent=1))


def cmd_broker(a: argparse.Namespace) -> None:
    b = load_board(a.board)
    d = a.dir
    os.makedirs(d, mode=0o700, exist_ok=True)
    backend_login, device_login = "backend-live520", f"mecon-{b['node_key'][:8]}"
    for name, login in (("backend.pwd", backend_login), ("device.pwd", device_login)):
        write_new_secret(os.path.join(d, name), secrets.token_urlsafe(24))
    pw = os.path.join(d, "passwords")
    if shutil.which("mosquitto_passwd"):
        for i, (login, f) in enumerate(((backend_login, "backend.pwd"), (device_login, "device.pwd"))):
            subprocess.run(["mosquitto_passwd", "-b"] + (["-c"] if i == 0 else []) +
                           [pw, login, read_secret(os.path.join(d, f))], check=True, capture_output=True)
    else:
        print("mosquitto_passwd is not on this host: make 'passwords' from backend.pwd and device.pwd with it "
              "(for example in the mosquitto image) for the two logins named below", file=sys.stderr)
    root = f"mecon/{b['device_id']}"
    with open(os.path.join(d, "acl"), "w", encoding="utf-8") as f:
        f.write(f"user {backend_login}\ntopic write {root}/req\ntopic read {root}/resp\ntopic read {root}/status\n"
                f"topic read {root}/ev/+\n\nuser {device_login}\ntopic write {root}/resp\n"
                f"topic write {root}/status\ntopic readwrite {root}/probe\ntopic write {root}/ev/+\n"
                f"topic read {root}/req\n")
    with open(os.path.join(d, "mosquitto.conf"), "w", encoding="utf-8") as f:
        f.write(f"listener 1883\npersistence false\nallow_anonymous false\npassword_file /mosquitto/live/passwords\n"
                f"acl_file /mosquitto/live/acl\nlog_dest stdout\n")
    print(json.dumps({"backend_login": backend_login, "device_login": device_login, "dir": d}))


def cmd_provision(a: argparse.Namespace) -> None:
    from mecon_core.federation import api as fed
    b = load_board(a.board)
    if a.expect_device_id != b["device_id"]:
        die("--expect-device-id is not the board file's device id")
    with open(a.held, encoding="utf-8") as f:
        shown = json.load(f)
    held = fed.HeldSet(deployment_id=shown["deployment_id"], genesis_public_key=shown["genesis_public_key"],
                       dak=shown["dak"], authority_epoch=shown["authority_epoch"],
                       authority_revision=shown["authority_revision"], authority_set=shown["authority_set"],
                       authority_set_sig=shown["authority_set_sig"])
    if not fed.verify_set(held.dak, held.authority_set, held.authority_set_sig):
        die("the held set does not verify against its own root; not sending it")
    if not a.no_broker and not (a.broker_host and a.device_pwd_file):
        die("give --broker-host and --device-pwd-file, or --no-broker (a provisioning with no broker profile; the "
            "board is then reached over the cable only)")
    broker: dict = {"profile": a.profile, "role": "primary", "keys": {
        "host": a.broker_host, "port": a.broker_port, "tls": a.tls, "user": f"mecon-{b['node_key'][:8]}"}}
    if a.tls and not a.no_broker:
        if bool(a.ca_b64_file) == bool(a.fingerprint):
            die("--tls needs exactly one of --ca-b64-file and --fingerprint")
        broker.update({"ca": read_secret(a.ca_b64_file)} if a.ca_b64_file else {"fingerprint": a.fingerprint})
    rec = fed.provisioning_record(held, deployment_name=a.deployment_name, broker=broker)
    # the Deployment's text, composed as devices.enrolment.Enrolments.provisioning composes it
    dep = {"contract_version": 1, "deployment_id": rec["deployment_id"], "deployment_name": rec["deployment_name"],
           "node_public_key": b["node_key"], "provision_revision": 1, "dak": rec["dak"],
           "authority_epoch": rec["authority_epoch"], "authority_set": rec["authority_set"],
           "authority_set_sig": rec["authority_set_sig"]}
    if not a.no_broker:
        dep["broker_roles"] = [{"profile": a.profile, "role": "primary"}]
    text = json.dumps(dep, separators=(",", ":"), ensure_ascii=False)
    if len(text.encode("utf-8")) > 4096:
        die("the Deployment text is over 4096 bytes")
    keys = dict(broker["keys"])
    if not a.no_broker:
        keys["pwd"] = read_secret(a.device_pwd_file)
    cable = Cable(a.bridge, a.carriage, tcp=a.tcp)
    try:
        now = hello(cable)
        if now["device_id"] != b["device_id"] or now["node_key"] != b["node_key"]:
            die("the board on this cable is not the one in --board; nothing was written")
        if now["deployment_state"] != "none":
            die(f"the board's Deployment state is {now['deployment_state']!r}, not 'none': a first provisioning "
                f"needs none. Nothing was written (no erase is done here)")
        if not a.no_broker and not now["has_mqtt"]:
            die("the board's first hello page lists no mqtt.profile.anchor: no MQTT in the build, or it is on a later "
                "page; nothing was written")
        # A first provisioning is accepted unsigned from the USB cable only (AUTHORITY.md 6.1): this request is
        # a plain envelope, not a signed wrapper, and it is sent over the cable.
        steps = []
        if a.wifi_ssid:
            steps.append(("config.apply", {"set": {f"wifi.profile.{a.wifi_profile}.ssid": a.wifi_ssid,
                                                   f"wifi.profile.{a.wifi_profile}.pwd": read_secret(a.wifi_pwd_file)}},
                          "wifi"))
        if not a.no_broker:
            steps.append(("config.apply", {"set": {f"mqtt.profile.{a.profile}.{k}": v for k, v in keys.items()}},
                          "broker profile"))
        if a.tls and not a.no_broker:
            steps.append(("mqtt.profile.anchor", {"profile": a.profile, **{k: broker[k] for k in ("ca", "fingerprint")
                                                                            if k in broker}}, "anchor"))
        for op, args, label in steps:
            env, _ = cable.ask(op, args)
            print(f"{label}: {env.get('status')} {env.get('error') or ''}".strip())
            if env.get("status") != "ok":
                die(f"{label} refused; the provisioning stopped before deployment.provision")
        env, raw = cable.ask("deployment.provision", raw_args_text=json.dumps({"deployment": "@@d@@"}).replace(
            '"@@d@@"', text))
        print(f"deployment.provision: {env.get('status')} {env.get('error') or ''}".strip())
        if env.get("status") != "ok":
            die("deployment.provision refused; the answer is above")
        got, graw = cable.ask("deployment.get")
        print("provision answer:", raw[:2000])
        print("deployment.get answer:", graw[:2000])
    finally:
        cable.close()


def make_signer(a: argparse.Namespace, b: dict, nonce=None):
    from mecon_core.jobs import api as jobs
    if a.as_ == "member":
        key = jobs.load_manager_key(a.manager_key_file)
    else:
        # test only: a key made now, in memory, listed in no authority set, never written anywhere
        key = jobs.ManagerKey(secrets.token_bytes(32))
    return jobs.DeviceSigner(key, deployment_id=a.deployment_id_hex, authority_revision=a.authority_revision,
                             node_key=lambda _d: b["node_key"], channel_nonce=nonce)


def member_mark(got: dict, instance_id: str) -> int | None:
    """The member's sequence mark from a ``deployment.get`` result (AUTHORITY.md 6.3 says each member's current mark
    comes in it; the member field names are not in the contract text, so a few are tried)."""
    r = got.get("result") if isinstance(got.get("result"), dict) else {}
    for m in r.get("members", []) if isinstance(r.get("members"), list) else []:
        if isinstance(m, dict) and m.get("instance_id") == instance_id:
            for k in ("mark", "seq", "sequence", "job_mark"):
                if isinstance(m.get(k), int):
                    return m[k]
    return None


def rejections(env: dict) -> int | None:
    r = env.get("result") if isinstance(env.get("result"), dict) else {}
    d = r.get("deployment") if isinstance(r.get("deployment"), dict) else {}
    return d.get("auth_rejections") if isinstance(d.get("auth_rejections"), int) else None


def cmd_send(a: argparse.Namespace) -> None:
    b = load_board(a.board)
    if a.as_ == "member" and not a.manager_key_file:
        die("--as member needs --manager-key-file")
    if a.via == "usb":
        send_usb(a, b)
    else:
        send_broker(a, b)


def send_usb(a: argparse.Namespace, b: dict) -> None:
    cable = Cable(a.bridge, a.carriage, tcp=a.tcp)
    failed = []
    try:
        h = hello(cable)  # the link's channel nonce, if the board gives one, is read here on this same link
        if h["node_key"] != b["node_key"] or h["device_id"] != b["device_id"]:
            die("the board on this cable is not the one in --board; nothing was sent")
        nonce_val = None
        if a.nonce_field:
            nonce_val = h["_result"].get(a.nonce_field)
            if not isinstance(nonce_val, str) or not nonce_val:
                die(f"the hello result has no {a.nonce_field!r}; its nonce-like fields are {h['nonce_fields']}")
        signer = make_signer(a, b, nonce=(lambda _d: nonce_val) if nonce_val else None)
        before_env, _ = cable.ask("status.get")
        before = rejections(before_env)
        got, graw = cable.ask("deployment.get")
        mark = member_mark(got, signer.instance_id)
        job = a.job_id if a.job_id is not None else (mark + 1 if mark is not None else None)
        if job is None:
            print("deployment.get answer (to read the member's mark by hand):", graw[:3000])
            die(f"no mark for issuer {signer.instance_id} found in deployment.get (an outsider has none: give "
                f"--job-id; a member: read it above and give --job-id mark+1)")
        rid = f"live{int(time.time()) % 1000000}{a.as_[0]}"
        wire = signer.sign("board", rid, job, {"op": a.op, "args": json.loads(a.args)})
        print(json.dumps({"via": "usb", "as": a.as_, "issuer": signer.instance_id, "request_id": rid, "job_id": job,
                          "mark_read": mark, "op": a.op, "wrapper_bytes": len(wire.encode()),
                          "auth_rejections_before": before}))
        env, raw = ask_raw(cable, wire, rid)
        print("answer:", raw[:2000])
        after_env, _ = cable.ask("status.get")
        after = rejections(after_env)
        print(json.dumps({"auth_rejections_after": after}))
        want = ("ok", None) if a.as_ == "member" else ("refused", "unknown_issuer")
        if (env.get("status"), env.get("error") if want[1] else None) != want:
            failed.append(f"expected status {want[0]!r}" + (f" error {want[1]!r}" if want[1] else "") +
                          f", got status {env.get('status')!r} error {env.get('error')!r}")
        if a.as_ == "outsider":
            if before is None or after is None or after != before + 1:
                failed.append(f"auth_rejections expected {None if before is None else before + 1}, got {after}")
        elif before is not None and after is not None and after != before:
            failed.append(f"auth_rejections moved from {before} to {after} on a member's request")
    finally:
        cable.close()
    print("RESULT:", "FAIL: " + "; ".join(failed) if failed else "PASS")
    if failed:
        sys.exit(2)


def send_broker(a: argparse.Namespace, b: dict) -> None:
    import paho.mqtt.client as mqtt
    signer = make_signer(a, b)
    job = a.job_id if a.job_id is not None else 1
    rid = f"live{int(time.time()) % 1000000}{a.as_[0]}"
    wire = signer.sign("board", rid, job, {"op": a.op, "args": json.loads(a.args)})
    print(json.dumps({"via": "broker", "as": a.as_, "issuer": signer.instance_id, "request_id": rid, "job_id": job,
                      "op": a.op, "wrapper_bytes": len(wire.encode())}))
    root = f"mecon/{b['device_id']}"
    got: list[tuple[str, str]] = []
    ready = threading.Event()
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=a.login, protocol=mqtt.MQTTv311, clean_session=True)
    c.username_pw_set(a.login, read_secret(a.pwd_file))
    c.on_message = lambda _c, _u, m: got.append((m.topic, m.payload.decode("utf-8", "replace")))
    c.on_subscribe = lambda *_a: ready.set()
    c.connect(a.broker_host, a.broker_port, 20)
    c.loop_start()
    try:
        c.subscribe([(f"{root}/resp", 0), (f"{root}/status", 0), (f"{root}/ev/+", 0)])
        if not ready.wait(10):
            die("the broker did not take the subscription")
        time.sleep(1)
        online = [p for t, p in got if t.endswith("/status")]
        print("status seen:", online[-1] if online else "none (the board is not on this broker)")
        got[:] = [g for g in got if not g[0].endswith("/status")]
        info = c.publish(f"{root}/req", wire.encode("utf-8"), 0, False)
        info.wait_for_publish(10)
        end = time.monotonic() + a.wait_s
        hit = None
        while time.monotonic() < end and hit is None:
            for t, p in got:
                if t.endswith("/resp") and f'"id":"{rid}"' in p.replace(" ", ""):
                    hit = p
            time.sleep(0.2)
        print("answer:", hit if hit else f"none within {a.wait_s} s (published; transport accepted)")
    finally:
        c.loop_stop()
        c.disconnect()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    def cable_args(s):
        s.add_argument("--bridge", help="command whose stdin/stdout is the board's serial port")
        s.add_argument("--tcp", help="HOST:PORT of a serial port on a TCP socket (bytes relayed verbatim)")
        s.add_argument("--carriage", default="frames", choices=("frames", "console"))

    s = sub.add_parser("hello")
    cable_args(s)
    s.add_argument("--out")
    s.set_defaults(fn=cmd_hello)

    s = sub.add_parser("broker")
    s.add_argument("--board", required=True)
    s.add_argument("--dir", required=True)
    s.set_defaults(fn=cmd_broker)

    s = sub.add_parser("provision")
    cable_args(s)
    s.add_argument("--board", required=True)
    s.add_argument("--expect-device-id", required=True)
    s.add_argument("--held", required=True, help="the output of `mecon-core deployment show`, saved to a file")
    s.add_argument("--deployment-name", default="live-test")
    s.add_argument("--no-broker", action="store_true", help="USB-only test: no broker profile, no broker_roles")
    s.add_argument("--broker-host")
    s.add_argument("--broker-port", type=int, default=1883)
    s.add_argument("--profile", type=int, default=1)
    s.add_argument("--tls", action="store_true")
    s.add_argument("--ca-b64-file")
    s.add_argument("--fingerprint")
    s.add_argument("--device-pwd-file")
    s.add_argument("--wifi-ssid")
    s.add_argument("--wifi-pwd-file")
    s.add_argument("--wifi-profile", type=int, default=0)
    s.set_defaults(fn=cmd_provision)

    s = sub.add_parser("send")
    cable_args(s)
    s.add_argument("--via", choices=("usb", "broker"), default="usb")
    s.add_argument("--as", dest="as_", required=True, choices=("member", "outsider"))
    s.add_argument("--board", required=True)
    s.add_argument("--manager-key-file")
    s.add_argument("--deployment-id-hex", required=True, help="the Deployment id without dep_ (32 hex)")
    s.add_argument("--authority-revision", type=int, default=1)
    s.add_argument("--op", default="cli.run", help="an operation that is not a plain read, so it carries a job_id")
    s.add_argument("--args", default='{"line":"get radio"}')
    s.add_argument("--job-id", type=int, help="USB default: the member's mark from deployment.get plus 1")
    s.add_argument("--nonce-field", help="name of the hello result member that holds the link's channel nonce "
                                         "(only a sensitive operation carries it; the core signs none yet)")
    s.add_argument("--broker-host")
    s.add_argument("--broker-port", type=int, default=1883)
    s.add_argument("--login", default="backend-live520")
    s.add_argument("--pwd-file")
    s.add_argument("--wait-s", type=float, default=20)
    s.set_defaults(fn=cmd_send)

    a = p.parse_args()
    if a.cmd == "provision" and a.wifi_ssid and not a.wifi_pwd_file:
        die("--wifi-ssid needs --wifi-pwd-file")
    if a.cmd == "send" and a.via == "broker" and not (a.broker_host and a.pwd_file):
        die("--via broker needs --broker-host and --pwd-file")
    a.fn(a)


if __name__ == "__main__":
    main()
