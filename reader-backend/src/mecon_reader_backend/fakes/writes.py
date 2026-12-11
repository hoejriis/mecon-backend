"""The contact and channel writes of the fake core (contracts/reader-core/v1, draft 10), as a mixin of `FakeReaderCore`.

The model follows the Reader API's cases: a Companion holds contacts and carries channel slots (slot 0 is the public
channel and is never written); a write is accepted once the core can judge it, then ends `queued` (the Companion is
offline, or its inventory has not been read), `applied` or `failed`; the lists show what a Companion carries as if its
waiting writes were applied. The facade never decides any of it.
"""
from __future__ import annotations

import hashlib
import re
import secrets
from datetime import timedelta
from typing import Any
from urllib.parse import unquote_to_bytes

from ..ports import Caller, CoreError, DeviceWriteResult
from .world import World, iso, now

INVITE_LINK = re.compile(r"mecon-channel:v1\?invite=([A-Za-z0-9_-]{22,128})\Z")
CONTACT_LINK_PREFIX = "mecon-contact:v1?"
KEY64 = re.compile(r"[0-9a-f]{64}\Z")
PERCENT = re.compile(r"%(?![0-9A-Fa-f]{2})")
MAX_NAME_BYTES, MAX_LABEL_BYTES = 32, 64
MAX_INVITE_LIFETIME_S = 604800
INVITE_THROTTLE_RETRY_S = 30


def _bytes(s: str) -> int:
    return len(s.encode("utf-8"))


def parse_contact_link(link: str) -> tuple[str, str, str]:
    """(public key, name, kind) of `mecon-contact:v1?key=..&name=..[&kind=..]`, or `invalid_link`: another prefix or
    version, a repeated or unknown parameter, a key that is not 64 lowercase hex digits, a name that is empty, over 32
    UTF-8 bytes, badly percent-encoded or not UTF-8, or a kind outside the three."""
    bad = CoreError("invalid", "invalid_link", "not a contact link")
    if not link.startswith(CONTACT_LINK_PREFIX):
        raise bad
    params: dict[str, str] = {}
    for part in link[len(CONTACT_LINK_PREFIX):].split("&"):
        k, eq, val = part.partition("=")
        if not eq or k not in ("key", "name", "kind") or k in params:
            raise bad
        params[k] = val
    if "key" not in params or "name" not in params or not KEY64.match(params["key"]):
        raise bad
    if PERCENT.search(params["name"]):
        raise bad
    try:
        name = unquote_to_bytes(params["name"]).decode("utf-8")
    except UnicodeDecodeError:
        raise bad from None
    if not name or _bytes(name) > MAX_NAME_BYTES:
        raise bad
    kind = params.get("kind", "unknown")
    if kind != "unknown" and kind not in ("companion", "repeater", "room_server"):
        raise bad
    if "kind" in params and kind == "unknown":
        raise bad
    return params["key"], name, kind


class WritesMixin:
    """Methods of FakeReaderCore; `self.world` is the World and `self._user` resolves a caller."""

    world: World

    # ---- shapes ----

    def _contact_shape(self, u, name: str) -> dict[str, Any]:
        w = self.world
        ct = w.contacts[name]
        item = {"id": w.id_of("contacts", name), "display_name": ct["display_name"],
                "public_key_prefix": ct["public_key_prefix"], "kind": ct.get("kind", "unknown"),
                "favourite": False, "last_heard_at": None}
        if w.writes_on:
            st = w.contact_state.get((u.name, name), {})
            item.update(favourite=bool(st.get("favourite", False)), label=st.get("label"), revision=st.get("revision", 0))
        return item

    @staticmethod
    def _key_hash(secret: str | None) -> str | None:
        return None if secret is None else hashlib.sha256(bytes.fromhex(secret)).hexdigest()[:2]

    def _channel_shape(self, u, name: str) -> dict[str, Any]:
        w = self.world
        ch = w.channels[name]
        item = {"id": w.id_of("channels", name), "name": ch["name"], "visibility": ch["visibility"],
                "favourite": False, "hash": self._key_hash(ch.get("secret")) if w.writes else None}
        if w.writes_on:
            item["can_share"] = u.name in ch.get("sharers", [])
        return item

    def _write_shape(self, wr: dict) -> dict[str, Any]:
        w = self.world
        target_kind = "contact" if wr["kind"].startswith("contact") else "channel"
        target = wr["contact"] if target_kind == "contact" else wr["channel"]
        return {"id": wr["id"], "kind": wr["kind"], "identity_id": w.id_of("identities", wr["identity"]),
                "target": {"kind": target_kind, "id": w.id_of(target_kind + "s", target)}, "status": wr["status"],
                "detail": wr["detail"], "slot": wr["slot"], "created_at": wr["created_at"], "updated_at": wr["updated_at"]}

    def _serves_writes(self) -> None:
        if not self.world.writes_on:
            raise CoreError("not_found", "not_found", "this core does not serve the contact and channel writes")

    # ---- the checks the writes share ----

    def _held_key(self, u, key: str, fingerprint: str):
        """A key this caller already used: its write on the same request, else conflict."""
        held = self.world.write_keys.get((u.name, key))
        if held is None:
            return None
        if held[0] != fingerprint:
            raise CoreError("conflict", "conflict", "this idempotency key was used with a different request")
        return self.world.device_writes[held[1]]

    def _own_identity(self, u, identity_id: str) -> tuple[str, str | None]:
        """The caller's own identity and its Companion; 403 for one that may not use its Companion."""
        w = self.world
        ident = w.name_of("identities", identity_id)
        if ident is None or ident not in u.identities:
            raise CoreError("not_found")
        self._check_identity_may_send(ident)
        return ident, w.identities[ident].get("device")

    def _seen_contact(self, u, contact_id: str) -> str:
        w = self.world
        name = w.name_of("contacts", contact_id)
        if name is None or name not in w.visible_contacts(u):
            raise CoreError("not_found")
        return name

    def _seen_channel(self, u, channel_id: str) -> str:
        w = self.world
        name = w.name_of("channels", channel_id)
        if name is None or name not in w.visible_channels(u):
            raise CoreError("not_found")
        return name

    # ---- device writes ----

    def _new_write(self, u, key: str, fingerprint: str, kind: str, ident: str, device: str, **target) -> dict:
        w = self.world
        t = iso(now())
        wr = {"id": "dwr_" + secrets.token_hex(8), "owner": u.name, "kind": kind, "identity": ident, "device": device,
              "contact": target.get("contact"), "channel": target.get("channel"), "status": "queued", "detail": None,
              "slot": None, "created_at": t, "updated_at": t}
        w.device_writes[wr["id"]] = wr
        w.write_keys[(u.name, key)] = (fingerprint, wr["id"])
        if self._writable(device):
            self._dispatch(wr)
        else:
            w.pending.append(wr["id"])
        return wr

    def _writable(self, device: str) -> bool:
        """A write reaches a Companion that is online and whose inventory the core has read: a Companion never read is
        never written (Reader API draft 21, reader-core draft 16), so a slot the core has not seen is never overwritten."""
        dev = self.world.devices[device]
        return dev.get("reachable", True) and dev.get("inventory_read", True)

    def _label(self, wr: dict) -> str:
        w = self.world
        return w.contacts[wr["contact"]]["display_name"] if wr["contact"] else w.channels[wr["channel"]]["name"]

    def _dispatch(self, wr: dict) -> None:
        """The Companion's turn: apply the write if its room allows, else fail it. Nothing is half done."""
        w = self.world
        dev = w.devices[wr["device"]]
        status, detail, slot = "applied", None, None
        if wr["kind"] == "contact_add":
            c = w.contacts[wr["contact"]]
            if wr["device"] in [c.get("held_by"), *c.get("also_held_by", [])]:
                pass  # already held: nothing to do
            elif w.held_count(wr["device"]) >= dev.get("contact_capacity", 8):
                status, detail = "failed", f"device_full: {self._label(wr)}"
            else:
                w.hold(wr["contact"], wr["device"])
        elif wr["kind"] == "contact_remove":
            w.unhold(wr["contact"], wr["device"])
        elif wr["kind"] == "channel_add":
            slots = dev.setdefault("slots", [])
            if wr["channel"] in slots:
                slot = slots.index(wr["channel"])
            else:
                free = next((i for i in range(1, dev.get("channel_capacity", 8))
                             if i >= len(slots) or slots[i] is None), None)
                if free is None:
                    status, detail = "failed", f"no_free_slot: {self._label(wr)}"
                else:
                    while len(slots) <= free:
                        slots.append(None)
                    slots[free] = wr["channel"]
                    slot = free
        elif wr["kind"] == "channel_leave":
            slots = dev.get("slots", [])
            if wr["channel"] in slots:
                slots[slots.index(wr["channel"])] = None
        wr.update(status=status, detail=detail, slot=slot, updated_at=iso(now()))

    def set_reachability(self, device: str, online: bool) -> None:
        """The world action: a Companion goes offline, or online and takes its waiting writes in the order made."""
        w = self.world
        w.devices[device]["reachable"] = online
        self._drain(device)

    def read_inventory(self, device: str) -> None:
        """The world action: the core reads the Companion's contacts and slots; its waiting writes go out if it is online."""
        self.world.devices[device]["inventory_read"] = True
        self._drain(device)

    def _drain(self, device: str) -> None:
        w = self.world
        if self._writable(device):
            waiting = [i for i in w.pending if w.device_writes[i]["device"] == device]
            w.pending = [i for i in w.pending if i not in waiting]
            for wid in waiting:
                self._dispatch(w.device_writes[wid])

    def expire_device_writes(self) -> None:
        """The world action: every waiting write's lifetime ends; it fails and the contact or channel is as it was."""
        w = self.world
        for wid in w.pending:
            wr = w.device_writes[wid]
            wr.update(status="failed", detail=f"queue_expired: {self._label(wr)}", updated_at=iso(now()))
        w.pending = []

    def expire_invites(self) -> None:
        for inv in self.world.invites.values():
            inv["expires_at"] = now() - timedelta(seconds=1)

    # ---- contacts ----

    async def add_contact(self, caller: Caller, idempotency_key: str, request: dict[str, Any]) -> DeviceWriteResult:
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        fp = "addContact|" + _canon(request)
        held = self._held_key(u, idempotency_key, fp)
        if held is not None:
            return DeviceWriteResult(self._contact_answer(u, held), created=False)
        ident, device = self._own_identity(u, request["identity_id"])
        source = request["source"]
        kind = "unknown"
        if source["kind"] == "contact":
            name = self._seen_contact(u, source["contact_id"])
        else:
            if source["kind"] == "link":
                key, shown, kind = parse_contact_link(source["link"])
            else:
                key, shown = source["public_key"], source["name"]
                if _bytes(shown) > MAX_NAME_BYTES:
                    raise CoreError("invalid", "invalid", "the name is over 32 bytes")
            # A key of a node the caller can see is that node, under the name it advertises; any other key is the
            # caller's own record under the name the caller gave, never another's advertised name.
            name = next((n for n in w.visible_contacts(u) if w.contacts[n].get("public_key") == key), None)
            if name is None:
                name = f"added_{next(w.new_names)}"
                w.contacts[name] = {"display_name": shown, "public_key_prefix": key[:8], "public_key": key,
                                    "kind": kind, "held_by": None, "also_held_by": []}
                w.ids[("contacts", name)] = "cnt_" + secrets.token_hex(8)
        if device in w.holders(name, effective=True):
            raise CoreError("conflict", "already_held", "the Companion already holds this contact")
        wr = self._new_write(u, idempotency_key, fp, "contact_add", ident, device, contact=name)
        return DeviceWriteResult(self._contact_answer(u, wr), created=True)

    def _contact_answer(self, u, wr: dict) -> dict[str, Any]:
        w = self.world
        shown = wr["contact"] in w.visible_contacts(u)
        return {"contact": self._contact_shape(u, wr["contact"]) if shown else None,
                "device_write": self._write_shape(wr)}

    async def update_contact(self, caller: Caller, contact_id: str, request: dict[str, Any]) -> dict[str, Any]:
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        name = self._seen_contact(u, contact_id)
        st = dict(w.contact_state.get((u.name, name), {"label": None, "favourite": False, "revision": 0}))
        if "label" in request and request["label"] is not None:
            label = request["label"].strip()
            if not label or _bytes(label) > MAX_LABEL_BYTES:
                raise CoreError("invalid", "invalid", "the label is empty or over 64 bytes")
        if "expected_revision" in request and request["expected_revision"] != st["revision"]:
            raise CoreError("conflict", "revision_conflict", "the contact changed since it was read")
        changed = False
        if "label" in request:
            label = None if request["label"] is None else request["label"].strip()
            changed |= label != st["label"]
            st["label"] = label
        if "favourite" in request:
            changed |= request["favourite"] != st["favourite"]
            st["favourite"] = request["favourite"]
        if changed:
            st["revision"] += 1
            w.contact_state[(u.name, name)] = st
        return self._contact_shape(u, name)

    async def remove_contact(self, caller: Caller, contact_id: str, identity_id: str,
                             idempotency_key: str) -> DeviceWriteResult:
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        fp = f"removeContact|{contact_id}|{identity_id}"
        held = self._held_key(u, idempotency_key, fp)
        if held is not None:
            return DeviceWriteResult(self._contact_answer(u, held), created=False)
        ident, device = self._own_identity(u, identity_id)
        name = self._seen_contact(u, contact_id)
        if device not in w.holders(name, effective=True):
            raise CoreError("conflict", "not_held", "the Companion does not hold this contact")
        wr = self._new_write(u, idempotency_key, fp, "contact_remove", ident, device, contact=name)
        return DeviceWriteResult(self._contact_answer(u, wr), created=True)

    # ---- channels ----

    async def list_channel_catalogue(self, caller: Caller):
        from ..ports import Page
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        carried = set(w.user_carried(u))
        items = [{"id": w.id_of("channels", n), "name": w.channels[n]["name"], "visibility": w.channels[n]["visibility"],
                  "joined": n in carried, "hash": self._key_hash(w.channels[n].get("secret"))}
                 for n in w.catalogue(u)]
        return Page(items, None, now())

    def _invite(self, token_link: str, user_name: str) -> dict:
        """The invite a link names: 404 when unknown, expired or used up; 422 `invalid_link` when it is no link."""
        m = INVITE_LINK.match(token_link)
        if m is None:
            raise CoreError("invalid", "invalid_link", "not a channel invite link")
        inv = self.world.invites.get(m.group(1))
        if inv is None or inv["expires_at"] <= now() or len(inv["uses"]) >= inv["max_uses"]:
            raise CoreError("not_found")
        return inv

    def _channel_answer(self, u, wr: dict) -> dict[str, Any]:
        w = self.world
        shown = wr["channel"] in w.visible_channels(u)
        return {"channel": self._channel_shape(u, wr["channel"]) if shown else None,
                "device_write": self._write_shape(wr)}

    async def add_channel(self, caller: Caller, idempotency_key: str, request: dict[str, Any]) -> DeviceWriteResult:
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        fp = "addChannel|" + _canon(request)
        held = self._held_key(u, idempotency_key, fp)
        if held is not None:
            return DeviceWriteResult(self._channel_answer(u, held), created=False)
        ident, device = self._own_identity(u, request["identity_id"])
        source = request["source"]
        invite = None
        created_name = None
        if source["kind"] == "catalogue":
            name = w.name_of("channels", source["channel_id"])
            if name is None or name not in w.catalogue(u):
                raise CoreError("not_found")
        elif source["kind"] == "invite":
            invite = self._invite(source["invite"], u.name)
            name = invite["channel"]
        else:
            if _bytes(source["name"]) > MAX_NAME_BYTES:
                raise CoreError("invalid", "invalid", "the name is over 32 bytes")
            key = source["key"]
            # The key names a channel the caller already knows (catalogue or one of their Companions); else a new one.
            known = [*w.catalogue(u), *w.user_carried(u)]
            name = next((n for n in known if w.channels[n].get("secret") == key), None)
            if name is None:
                created_name = name = f"added_{next(w.new_names)}"
        if name in w.carried(device):
            raise CoreError("conflict", "already_member", "the Companion already carries this channel")
        if created_name is not None:
            w.channels[name] = {"name": source["name"], "visibility": "private", "fleets": [], "secret": source["key"],
                                "sharers": [u.name]}
            w.ids[("channels", name)] = "chn_" + secrets.token_hex(8)
        if invite is not None:
            invite["uses"].append(u.name)  # a successful redemption uses one; a refusal or a repeat never does
        wr = self._new_write(u, idempotency_key, fp, "channel_add", ident, device, channel=name)
        return DeviceWriteResult(self._channel_answer(u, wr), created=True)

    async def leave_channel(self, caller: Caller, channel_id: str, identity_id: str,
                            idempotency_key: str) -> DeviceWriteResult:
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        fp = f"leaveChannel|{channel_id}|{identity_id}"
        held = self._held_key(u, idempotency_key, fp)
        if held is not None:
            return DeviceWriteResult(self._channel_answer(u, held), created=False)
        ident, device = self._own_identity(u, identity_id)
        name = self._seen_channel(u, channel_id)
        if w.channels[name]["visibility"] == "public":
            raise CoreError("forbidden", "public_channel_fixed", "the public channel is slot 0 of every Companion")
        if name not in w.carried(device):
            raise CoreError("conflict", "not_member", "the Companion does not carry this channel")
        wr = self._new_write(u, idempotency_key, fp, "channel_leave", ident, device, channel=name)
        return DeviceWriteResult(self._channel_answer(u, wr), created=True)

    async def create_channel_invite(self, caller: Caller, channel_id: str, request: dict[str, Any] | None) -> dict[str, Any]:
        self._serves_writes()
        w = self.world
        u = self._user(caller)
        name = self._seen_channel(u, channel_id)
        if u.name not in w.channels[name].get("sharers", []):
            raise CoreError("forbidden", "channel_not_shareable", "the caller may not share this channel")
        if w.switches.get("invite_throttle", "off") == "on":
            raise CoreError("throttled", "throttled", "too many invites", retry_after_s=INVITE_THROTTLE_RETRY_S)
        request = request or {}
        lifetime = min(request.get("expires_in_s", MAX_INVITE_LIFETIME_S), int(w.invite_limits.get("max_lifetime_s", 86400)))
        allowed = int(w.switches.get("invite_max_uses", w.invite_limits.get("max_uses", 1)))
        max_uses = min(request.get("max_uses", allowed), allowed)
        token = secrets.token_urlsafe(16)
        expires = now() + timedelta(seconds=lifetime)
        w.invites[token] = {"channel": name, "owner": u.name, "expires_at": expires, "max_uses": max_uses, "uses": []}
        return {"channel_id": channel_id, "invite": f"mecon-channel:v1?invite={token}", "expires_at": iso(expires),
                "max_uses": max_uses}

    async def get_device_write(self, caller: Caller, write_id: str) -> dict[str, Any]:
        self._serves_writes()
        u = self._user(caller)
        wr = self.world.device_writes.get(write_id)
        if wr is None or wr["owner"] != u.name:
            raise CoreError("not_found")
        return self._write_shape(wr)


def _canon(obj: Any) -> str:
    import json
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
