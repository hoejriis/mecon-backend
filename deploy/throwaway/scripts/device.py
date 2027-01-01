"""A simulated Companion for the throwaway stack (README.md): a real MQTT client over TLS that keeps the firmware's wire
forms, with no radio, no screen and no storage behind it.

It proves its id for an enrolment, checks the read-back of its provisioning, and then holds one session on the broker it
was given: its login, a retained status and an ``online: false`` will. A request is taken only when a manager of the
provisioned authority set signed it for this device and this Deployment, and only once (the job number rises). What a
device without a radio cannot do (``message.send``, ``packet.transmit``) is refused, never reported as sent.

``python device.py <dir>`` waits for ``<dir>/provisioning.json`` (``seed.py`` writes it, in place of the USB cable) and
serves until stopped. ``<dir>/identity.json`` (``init.py``) holds its key. It differs from a board in one thing on
purpose: it repeats its status every 10 s, not every 300, so that a core that has just started sees it soon.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import ssl
import sys
import threading
import time

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

HARDWARE, FIRMWARE = "Simulated Companion", "0.0.0"
CAPABILITIES = ["health.read", "mqtt.profile.anchor"]
APPLIES = ("status.get", "device.reboot", "link.reset", "config.apply", "contact.put", "contact.remove")
NO_RADIO = ("message.send", "packet.transmit")
STATUS_EVERY_S = 10


def compact(v: object) -> str:
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)


class Device:
    def __init__(self, identity: dict) -> None:
        self.key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(identity["seed"]))
        self.node_key = self.key.public_key().public_bytes_raw().hex()
        self.uid = identity["device_uid"]
        self.password = identity["broker_password"]
        self.login = "mecon-" + self.node_key[:8]
        self.root = f"mecon/{self.uid}"
        self.provisioning: dict = {}
        self.boot, self.seq, self.mark = int(time.time()), 0, 0

    def _sign(self, message: bytes) -> str:
        return base64.b64encode(self.key.sign(message)).decode("ascii")

    def _result(self, members: dict) -> str:
        """A signed result: the members in order, then ``usig`` as the very last."""
        self.seq += 1
        text = compact({**members, "usig_boot": self.boot, "usig_seq": self.seq})
        return text[:-1] + ',"usig":"' + self._sign(b"MECON-UPLINK-v1\x00result\x00" + text.encode()) + '"}'

    # -- over the cable ------------------------------------------------------------------------------------------------

    def hello(self, nonce: str) -> dict:
        """The ``device`` member of a bind: who it is, bound to the enrolment's nonce."""
        bound = b"MECON-DEVID-v1\x00" + bytes.fromhex(self.uid) + bytes.fromhex(self.node_key) + nonce.encode("ascii")
        return {"device_uid": self.uid, "node_key": self.node_key, "device_id_sig_nonce": self._sign(bound),
                "hardware": HARDWARE, "role": "companion", "deployment_state": "none", "firmware_version": FIRMWARE,
                "capabilities": CAPABILITIES}

    def provision(self, provisioning: dict) -> str:
        """Take the Deployment's record and answer the signed read-back."""
        d = json.loads(provisioning["deployment_text"])
        if d["node_public_key"] != self.node_key:
            raise ValueError("this provisioning is another device's")
        self.provisioning = provisioning
        return self._result({"v": 1, "id": "cable-1", "status": "ok", "result": {
            "state": "provisioned", "device_id": self.uid, "node_key": self.node_key,
            "deployment_id": d["deployment_id"], "provision_revision": d["provision_revision"]},
            "op": "deployment.provision"})

    # -- over the broker -----------------------------------------------------------------------------------------------

    def open_request(self, payload: bytes) -> dict | None:
        """The request's body when a manager of this Deployment signed it for this device, else None."""
        d = json.loads(self.provisioning["deployment_text"])
        try:
            w = json.loads(payload)
            keys = {m["instance_id"]: m["public_key"] for m in json.loads(d["authority_set"])["members"]}
            Ed25519PublicKey.from_public_bytes(bytes.fromhex(keys[w["issuer"]])).verify(
                base64.b64decode(w["sig"], validate=True), b"MECON-DEVMSG-v1\x00iface\x00" + w["body"].encode())
            b = json.loads(w["body"])
            mine = (b["issuer"] == w["issuer"] and b["deployment_id"] == d["deployment_id"]
                    and b["target_public_key"] == self.node_key)
            return b if mine and isinstance(b["job_id"], int) else None
        except (InvalidSignature, ValueError, KeyError, TypeError):
            return None

    def answer(self, payload: bytes) -> str | None:
        """The signed answer to a request, or None for one it does not take."""
        b = self.open_request(payload)
        if b is None:
            return None
        head = {"v": 1, "id": b["id"]}
        tail = {"op": b["op"], "job_id": b["job_id"]}
        if b["job_id"] <= self.mark:
            return self._result({**head, "status": "refused", "error": "replay", "result": {"mark": self.mark}, **tail})
        self.mark = b["job_id"]
        if b["op"] in APPLIES:
            return self._result({**head, "status": "ok", "result": {"state": "applied"}, **tail})
        return self._result({**head, "status": "refused" if b["op"] in NO_RADIO else "unknown-op", **tail})


def serve(device: Device, stop: threading.Event) -> None:
    import paho.mqtt.client as mqtt

    profile, anchor = device.provisioning["before"]
    der = base64.b64decode(anchor["ca"])
    tls = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(der))
    c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=device.login, protocol=mqtt.MQTTv311)
    c.username_pw_set(device.login, device.password)
    c.tls_set_context(tls)
    c.will_set(f"{device.root}/status", '{"online":false}', qos=1, retain=True)

    def status() -> None:
        c.publish(f"{device.root}/status", compact({"online": True, "profile": profile["profile"], "tls": "verified"}),
                  qos=1, retain=True)

    def on_connect(_c, _u, _f, reason, _p) -> None:
        print(f"broker session: {reason}", flush=True)
        if not reason.is_failure:
            c.subscribe(f"{device.root}/req", 1)
            status()

    def on_message(_c, _u, msg) -> None:
        out = device.answer(bytes(msg.payload))
        op = json.loads(out)["op"] if out else None
        print(f"request {op}: answered" if out else "request dropped: not signed for this device", flush=True)
        if out:
            c.publish(f"{device.root}/resp", out, qos=1)

    c.on_connect, c.on_message = on_connect, on_message
    c.connect_async(profile["keys"]["host"], profile["keys"]["port"], 30)
    c.loop_start()
    while not stop.wait(STATUS_EVERY_S):
        if c.is_connected():
            status()
    c.publish(f"{device.root}/status", '{"online":false}', qos=1, retain=True).wait_for_publish(2)
    c.disconnect()
    c.loop_stop()


def load(directory: str) -> Device:
    with open(os.path.join(directory, "identity.json"), encoding="utf-8") as f:
        return Device(json.load(f))


def new_identity() -> dict:
    return {"seed": os.urandom(32).hex(), "device_uid": hashlib.sha256(os.urandom(32)).hexdigest()[:32],
            "broker_password": os.urandom(24).hex()}


def main() -> int:
    import signal

    directory = sys.argv[1]
    stop = threading.Event()
    for s in (signal.SIGTERM, signal.SIGINT):
        signal.signal(s, lambda *_: stop.set())
    device, path = load(directory), os.path.join(directory, "provisioning.json")
    print(f"simulated device {device.uid}: waiting for its provisioning", flush=True)
    while not os.path.exists(path):
        if stop.wait(0.5):
            return 0
    with open(path, encoding="utf-8") as f:
        device.provisioning = json.load(f)
    serve(device, stop)
    return 0


if __name__ == "__main__":
    sys.exit(main())
