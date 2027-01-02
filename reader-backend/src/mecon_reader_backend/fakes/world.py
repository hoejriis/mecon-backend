"""An in-memory world for the fake adapters, built from a world description (see worlds.json).

Scoping lives here, as it will in the real core: a user sees their fleet's devices and contacts,
their own identities and conversations, and the channels shared with their fleet. The facade never
scopes anything; the isolation cases pass against the fakes only because this module scopes right.
"""
from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import hmac
import itertools
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from ..ports import Revocation


def now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def iso(dt: datetime | None) -> str | None:
    return None if dt is None else dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_time(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


@dataclass
class User:
    name: str
    id: str
    email: str
    display_name: str
    fleet: str
    devices: list[str]
    identities: list[str]
    role: str = "user"
    observations: str = "available"  # the grant GET /session reports as capabilities.observations
    owns: list[str] = field(default_factory=list)  # the fleets the user owns (session roles, Reader API draft 15)
    state: str = "active"  # active, or invited until a mailed invitation is confirmed


@dataclass
class Session:
    id: str
    credential: str
    user: str
    expires_at: datetime
    revoked: bool = False
    exchanged: bool = False  # created by an endpoint-discovery exchange (session lookup draft 11)


@dataclass
class AgentToken:
    """An agent token of contracts/access-tokens/v1, as session lookup draft 9 sees it: its areas, read or write."""
    id: str
    credential: str
    user: str
    areas: tuple[str, ...]
    access: str
    expires_at: datetime
    revoked: bool = False


@dataclass
class LoginRequest:
    id: str
    user: str | None  # None: no account (no mail was sent)
    expires_at: datetime
    state: str = "pending"  # pending, approved, delivered, dead (too many wrong codes)
    link_token: str | None = None  # the approve token the mail to the account carries (only for an account)
    code: str = ""  # the confirmation code the link's page shows (only for an account)
    requested_at: datetime | None = None
    attempts: int = 0  # wrong codes so far


@dataclass
class Link:
    """A single-use sign-in link: a login request's (`login`) or one that signs its confirmer in (`signin`)."""
    kind: str  # login, signin (a printed bearer link) or invite (a mailed invitation)
    user: str
    expires_at: datetime
    request_id: str | None = None  # with `login`
    used: bool = False


@dataclass
class Conversation:
    key: tuple  # ("contact", identity, contact) or ("channel", identity, channel)
    created_at: datetime
    read_mark: int = -1  # seq of the newest message read


@dataclass
class Message:
    id: str
    seq: int
    identity: str
    conv_key: tuple
    direction: str
    text: str
    sender_label: str | None
    observed_at: datetime
    read: bool
    source_path: str = "unknown"
    attempt_id: str | None = None
    packet_hash: str | None = None  # 16 uppercase hex digits, the merge key of the chat send extensions
    heard: dict | None = None  # {"count", "first_heard_at"} with a packet hash
    initial: bool = False  # a seeded row the world gave no `read` flag: its status is the initial read mark's (Reader API draft 25)


@dataclass
class Event:
    seq: int
    users: frozenset[str]  # user names allowed to see it
    kind: str
    resource: Any  # a conversation key, an attempt id or a device name, resolved per viewer
    occurred_at: datetime


@dataclass
class ObsReception:
    seq: int  # the reception's position: the observation cursor is made from it
    observer: str
    packet: str
    received_at: datetime
    rssi: int
    snr: float


@dataclass
class LeaseKey:
    key_id: str
    private: Any
    public_b64u: str
    not_before: datetime
    not_after: datetime | None = None  # set when retired


@dataclass
class World:
    fleets: list[str]
    users: dict[str, User]
    devices: dict[str, dict]
    identities: dict[str, dict]
    contacts: dict[str, dict]
    channels: dict[str, dict]
    switches: dict[str, str]
    ids: dict[tuple, str] = field(default_factory=dict)  # (kind, name) -> opaque id
    sessions: dict[str, Session] = field(default_factory=dict)  # by credential
    agent_tokens: dict[str, AgentToken] = field(default_factory=dict)  # by credential (session lookup draft 9)
    logins: dict[str, LoginRequest] = field(default_factory=dict)
    links: dict[str, Link] = field(default_factory=dict)  # by approve token
    conversations: dict[tuple, Conversation] = field(default_factory=dict)
    first_visible: dict[str, int] = field(default_factory=dict)  # user name -> newest message seq at the user's first sign-in
    messages: list[Message] = field(default_factory=list)
    attempts: dict[str, dict] = field(default_factory=dict)  # by attempt id
    attempt_index: dict[tuple, str] = field(default_factory=dict)  # (user, client_attempt_id) -> attempt id
    attempt_requests: dict[str, dict] = field(default_factory=dict)
    attempt_owner: dict[str, str] = field(default_factory=dict)
    reports: dict[tuple, dict] = field(default_factory=dict)  # (user, client_attempt_id) -> local send record
    report_requests: dict[tuple, dict] = field(default_factory=dict)  # the report each record answers
    events: list[Event] = field(default_factory=list)
    event_seq: int = 0
    retention_floor: int = 0
    lease_keys: list[LeaseKey] = field(default_factory=list)
    revocation_queues: list[asyncio.Queue] = field(default_factory=list)
    # Observations (contracts/observations/v1): present in a world that has an "observers" key.
    observers: dict[str, dict] = field(default_factory=dict)
    packets: dict[str, dict] = field(default_factory=dict)
    obs_receptions: list[ObsReception] = field(default_factory=list)
    obs_seq: int = 0
    obs_floor: int = 0
    observes: bool = False
    radio: dict[str, Any] | None = None  # the world's radio profile; None: no payload budget is enforced
    scopes: dict[str, dict] = field(default_factory=dict)  # region scopes, each with its own overhead
    fleet_default_scopes: dict[str, dict] = field(default_factory=dict)  # fleet -> target kind -> scope
    extensions: bool = False  # the world has region scopes: the core serves the chat send extensions
    reports_roles: bool = False  # whether the world says who owns a fleet or administers; then the session reports both roles
    # Contact and channel writes (reader-core draft 10): a world that has `invite_limits` serves them.
    writes: bool = False
    invite_limits: dict[str, Any] = field(default_factory=dict)
    device_writes: dict[str, dict] = field(default_factory=dict)  # by write id
    write_keys: dict[tuple, tuple] = field(default_factory=dict)  # (user, idempotency key) -> (fingerprint, write id)
    pending: list[str] = field(default_factory=list)  # ids of writes waiting for an offline Companion, oldest first
    contact_state: dict[tuple, dict] = field(default_factory=dict)  # (user, contact name) -> label, favourite, revision
    invites: dict[str, dict] = field(default_factory=dict)  # by token
    new_names: itertools.count = field(default_factory=lambda: itertools.count(1))
    # Web Push (reader-core draft 11): a world that has `push_hosts` serves it. The push service is a stand-in that
    # only records what it accepts; the fake makes no network call.
    push: bool = False
    push_hosts: tuple[str, ...] = ()
    push_key_id: str = ""
    push_subs: dict[str, dict] = field(default_factory=dict)  # by subscription id
    push_prefs: dict[str, dict] = field(default_factory=dict)  # by user name
    push_log: list[dict] = field(default_factory=list)  # what the push service accepted, oldest first
    # Native coverage credentials (Reader API draft 22): a world that lists the `coverage_sources` switch serves them.
    coverage: bool = False
    # Native push tokens (Reader API draft 28): a world that lists the `push_native` switch serves them.
    native_push: bool = False
    # Reports (Reader API draft 27): a world that lists the `reports` switch serves them. A report is kept by (user, target
    # kind, target id): one per user and target, with the note beside the answer it never appears in.
    reporting: bool = False
    abuse_reports: dict[tuple, dict] = field(default_factory=dict)
    # Device assignment offers (Reader API drafts 16 and 31): a world that has `offers` serves them. An
    # offer is {device, to, by, created_at, expires_at, state}; an answer is kept by (user, idempotency key).
    offering: bool = False
    offers: dict[str, dict] = field(default_factory=dict)
    offers_now: datetime = field(default_factory=now)  # the offers' clock, which only `advance_clock` moves
    offer_answers: dict[tuple[str, str], dict] = field(default_factory=dict)
    open_updates: set[str] = field(default_factory=set)  # devices an update is open on
    push_gone: set[str] = field(default_factory=set)  # endpoints the push service answers 410 for
    grants_seen: dict[tuple[str, str], int] = field(default_factory=dict)  # (issuer, jti) -> kept until (exchange)
    csrf_secret: bytes = field(default_factory=lambda: secrets.token_bytes(32))
    observer_secret: bytes = field(default_factory=lambda: secrets.token_bytes(32))
    reader_origins: tuple[str, ...] = ("https://reader.example.test",)
    login_lifetime: timedelta = timedelta(minutes=15)
    session_lifetime: timedelta = timedelta(hours=12)
    _seq: itertools.count = field(default_factory=lambda: itertools.count(1))

    # ---- construction ----

    @classmethod
    def from_description(cls, desc: dict[str, Any]) -> "World":
        desc = copy.deepcopy(desc)  # a world mutates its contacts, devices and channels: never the shared description
        users = {}
        for name, u in desc["users"].items():
            users[name] = User(name, "usr_" + secrets.token_hex(8), u["email"], u["display_name"], u["fleet"],
                               list(u.get("devices", [])), list(u.get("identities", [])), u.get("role", "user"),
                               u.get("observations", "available"), list(u.get("owns", [])))
        w = cls(fleets=list(desc["fleets"]), users=users, devices=dict(desc.get("devices", {})),
                identities=dict(desc.get("identities", {})), contacts=dict(desc.get("contacts", {})),
                channels=dict(desc.get("channels", {})), switches={"sending": "on", "lease_signing": "on"},
                observers=dict(desc.get("observers", {})), packets=dict(desc.get("packets", {})),
                observes="observers" in desc,
                reports_roles=any("owns" in u or "role" in u for u in desc["users"].values()))
        for kind, prefix in (("devices", "dev_"), ("identities", "idn_"), ("contacts", "cnt_"), ("channels", "chn_")):
            for name in getattr(w, kind):
                w.ids[(kind, name)] = prefix + secrets.token_hex(8)
        base = now() - timedelta(hours=1)
        for i, m in enumerate(desc.get("messages", [])):
            key = ("contact", m["identity"], m["peer"]) if "peer" in m else ("channel", m["identity"], m["channel"])
            at = base + timedelta(minutes=i)
            w.conversations.setdefault(key, Conversation(key, at))
            seq = next(w._seq)
            w.messages.append(Message("msg_" + secrets.token_hex(8), seq, m["identity"], key, m["direction"],
                                      m["text"], m.get("sender_label"), at, bool(m.get("read", False)),
                                      initial="read" not in m))
        for r in sorted(desc.get("receptions", []), key=lambda r: -r["ago_s"]):  # oldest first
            w.add_reception(r["observer"], r["packet"], r["rssi"], r.get("snr", 0), ago_s=r["ago_s"])
        w.radio = dict(desc["radio"]) if "radio" in desc else None
        w.scopes = dict(desc.get("scopes", {}))
        w.extensions = bool(w.scopes)
        for name in w.scopes:
            w.ids[("scopes", name)] = "scp_" + secrets.token_hex(8)
        w.fleet_default_scopes = dict(desc.get("fleet_default_scopes", {}))
        w.writes = "invite_limits" in desc
        w.invite_limits = dict(desc.get("invite_limits", {}))
        w.push = "push_hosts" in desc
        w.coverage = "coverage_sources" in desc.get("switches", {})
        w.native_push = "push_native" in desc.get("switches", {})
        w.reporting = "reports" in desc.get("switches", {})
        w.offering = "offers" in desc
        if w.offering:
            w.offers_now = parse_time(desc["now"])
            for name, o in desc["offers"].items():
                w.ids[("offers", name)] = "aoff_" + secrets.token_hex(8)
                w.offers[name] = {**o, "created_at": parse_time(o["created_at"]), "expires_at": parse_time(o["expires_at"]),
                                  "state": "pending"}
        w.push_hosts = tuple(desc.get("push_hosts", ()))
        w.push_key_id = "vapid_" + secrets.token_hex(6)
        w.switches.update(desc.get("switches", {}))
        w.switches.update({"sending": "on", "lease_signing": "on"})  # every case starts with both on
        w.add_lease_key()
        return w

    # ---- names and scope ----

    def id_of(self, kind: str, name: str) -> str:
        return self.ids[(kind, name)]

    def observer_id(self, user_id: str, name: str) -> str:
        """An observer's id as one caller sees it: a keyed hash of the caller and the observer, so two callers
        get different ids for one observer and no id shows an order (contracts/observations/v1, ObserverId)."""
        return "ob_" + hmac.new(self.observer_secret, f"{user_id}|{name}".encode(), hashlib.sha256).hexdigest()[:24]

    def name_of(self, kind: str, opaque: str) -> str | None:
        for (k, n), i in self.ids.items():
            if k == kind and i == opaque:
                return n
        return None

    def device_fleet(self, device: str) -> str | None:
        for u in self.users.values():
            if device in u.devices:
                return u.fleet
        return None

    def user_by_id(self, user_id: str) -> User | None:
        return next((u for u in self.users.values() if u.id == user_id), None)

    @property
    def writes_on(self) -> bool:
        """The world serves the contact and channel writes and the operator has not switched them off."""
        return self.writes and self.switches.get("contact_channel_writes", "on") == "on"

    def carried(self, device: str, effective: bool = True) -> list[str]:
        """The channels in the Companion's slots, slot 0 first. Effective: as if the writes waiting for it were applied
        (a queued join is listed, a queued leave is not), which is how a Backend lists a channel it has accepted."""
        slots = [s for s in self.devices[device].get("slots", [])]
        out = [s for s in slots if s]
        if effective:
            for wid in self.pending:
                wr = self.device_writes[wid]
                if wr["device"] != device:
                    continue
                if wr["kind"] == "channel_add" and wr["channel"] not in out:
                    out.append(wr["channel"])
                elif wr["kind"] == "channel_leave" and wr["channel"] in out:
                    out.remove(wr["channel"])
        return out

    def user_carried(self, user: User) -> list[str]:
        out: list[str] = []
        for d in user.devices:
            for c in self.carried(d):
                if c not in out:
                    out.append(c)
        return out

    def catalogue(self, user: User) -> list[str]:
        return [n for n, c in self.channels.items() if user.fleet in c.get("fleets", [])]

    def visible_channels(self, user: User) -> list[str]:
        if self.writes:
            # What the caller's own Companions carry: a channel only a catalogue lists is not yet the caller's to read.
            return self.user_carried(user)
        return [n for n, c in self.channels.items() if user.fleet in c.get("fleets", [])]

    def holders(self, contact: str, effective: bool = False) -> list[str]:
        """The Companions that hold a contact: `held_by` and `also_held_by`. One whose contact inventory has not been
        read yet (`inventory_read: false`) holds none. The same list decides who sees the contact and who can send.
        Effective: as if the writes waiting for a Companion were applied."""
        c = self.contacts[contact]
        out = [d for d in [c.get("held_by"), *c.get("also_held_by", [])]
               if d and self.devices.get(d, {}).get("inventory_read", True)]
        if effective:
            for wid in self.pending:
                wr = self.device_writes[wid]
                if wr["contact"] != contact:
                    continue
                if wr["kind"] == "contact_add" and wr["device"] not in out:
                    out.append(wr["device"])
                elif wr["kind"] == "contact_remove" and wr["device"] in out:
                    out.remove(wr["device"])
        return out

    def hold(self, contact: str, device: str) -> None:
        c = self.contacts[contact]
        raw = [d for d in [c.get("held_by"), *c.get("also_held_by", [])] if d]
        if device not in raw:
            raw.append(device)
        c["held_by"], c["also_held_by"] = raw[0], raw[1:]

    def unhold(self, contact: str, device: str) -> None:
        c = self.contacts[contact]
        raw = [d for d in [c.get("held_by"), *c.get("also_held_by", [])] if d and d != device]
        c["held_by"], c["also_held_by"] = (raw[0] if raw else None), raw[1:]

    def held_count(self, device: str) -> int:
        return sum(1 for c in self.contacts.values() if device in [c.get("held_by"), *c.get("also_held_by", [])])

    def visible_contacts(self, user: User) -> list[str]:
        out = []
        for n, c in self.contacts.items():
            if (c.get("public") or any(self.device_fleet(d) == user.fleet for d in self.holders(n, effective=True))
                    or user.fleet in c.get("heard_by_fleets", [])):
                out.append(n)
        # The peers of a caller's own conversations stay listed whoever holds them (the listing rule of 2026-11-18),
        # in a world with removals too.
        for key in self.conversations:
            if key[0] == "contact" and key[1] in user.identities and key[2] not in out:
                out.append(key[2])
        return out

    def user_conversations(self, user: User) -> list[Conversation]:
        return [c for k, c in self.conversations.items() if k[1] in user.identities]

    def conversation_id(self, user: User, key: tuple) -> str:
        # Per caller: two callers may see one thread under different ids.
        digest = hashlib.sha256(("|".join((user.id,) + tuple(key))).encode()).hexdigest()[:20]
        return "cnv_" + digest

    def conversation_for(self, user: User, conversation_id: str) -> Conversation | None:
        return next((c for c in self.user_conversations(user) if self.conversation_id(user, c.key) == conversation_id), None)

    def unread(self, conv: Conversation) -> int:
        """Rows newer than the caller's read mark. With no mark (Reader API draft 25, the initial read mark) the
        conversation reads as marked up to the newest row that existed at the caller's first sign-in: a seeded row with
        no `read` flag (`initial`) is covered by it, never counted. A row with an explicit flag, and every row that
        arrives later, is counted as before; a mark the caller has set always wins, since the rule applies only
        while `read_mark` is -1."""
        owner = next((u for u in self.users.values() if conv.key[1] in u.identities), None)
        # Before any sign-in nothing is visible yet, so every seeded row is covered.
        boundary = self.first_visible.get(owner.name, float("inf")) if owner is not None else float("inf")
        no_mark = conv.read_mark < 0
        return sum(1 for m in self.messages
                   if m.conv_key == conv.key and not m.read and m.seq > conv.read_mark
                   and not (no_mark and m.initial and m.seq <= boundary))

    # ---- sessions ----

    def mint_session(self, user: str) -> Session:
        # The user's first sign-in is when their conversations first become visible: the initial read mark is the
        # newest row of the world now (`unread`). A later sign-in leaves it where it was.
        self.first_visible.setdefault(user, max((m.seq for m in self.messages), default=0))
        cred = secrets.token_urlsafe(32)
        s = Session("ses_" + secrets.token_hex(8), cred, user, now() + self.session_lifetime)
        self.sessions[cred] = s
        return s

    @staticmethod
    def session_ref(session: Session) -> str:
        # The stored reference: a hash of the session record's id, never the cookie value.
        return "sr_" + hashlib.sha256(b"session-ref\x00" + session.id.encode()).hexdigest()[:32]

    @property
    def reports_on(self) -> bool:
        """The world serves reports and the operator has not switched them off."""
        return self.reporting and self.switches.get("reports", "on") == "on"

    @property
    def offers_on(self) -> bool:
        """The world serves device assignment offers and the operator has not switched them off."""
        return self.offering and self.switches.get("assignment_offers", "on") == "on"

    @property
    def push_on(self) -> bool:
        """The world serves Web Push and the operator has not switched it off."""
        return self.push and self.switches.get("web_push", "on") == "on"

    def mint_agent_token(self, user: str, areas: list[str], access: str,
                         lifetime: timedelta = timedelta(days=30)) -> AgentToken:
        cred = "mtk_" + secrets.token_hex(32)
        t = AgentToken("tok-" + secrets.token_hex(4), cred, user, tuple(areas), access, now() + lifetime)
        self.agent_tokens[cred] = t
        return t

    def revoke_agent_token(self, token: AgentToken) -> None:
        token.revoked = True
        for q in self.revocation_queues:
            q.put_nowait(Revocation(token.id, "revoked"))

    def agent_token_by_id(self, token_id: str) -> AgentToken | None:
        return next((t for t in self.agent_tokens.values() if t.id == token_id), None)

    def session_by_ref(self, session_ref: str) -> Session | None:
        return next((s for s in self.sessions.values() if self.session_ref(s) == session_ref), None)

    def csrf_for(self, session: Session) -> str:
        return b64u(hmac.new(self.csrf_secret, b"csrf\x00" + session.id.encode(), hashlib.sha256).digest())

    def revoke(self, session: Session, reason: str = "revoked") -> None:
        session.revoked = True
        # A push subscription lives with the session that registered it.
        self.push_subs = {i: sub for i, sub in self.push_subs.items() if sub["session"] != session.id}
        for q in self.revocation_queues:
            q.put_nowait(Revocation(self.session_ref(session), reason))

    # ---- events ----

    def emit(self, users: set[str], kind: str, resource: Any) -> None:
        self.event_seq += 1
        self.events.append(Event(self.event_seq, frozenset(users), kind, resource, now()))

    def holder(self, device: str) -> User | None:
        return next((u for u in self.users.values() if device in u.devices), None)

    def reassign_device(self, device: str, to: str) -> None:
        """Unassign ``device`` from its user and assign it to ``to`` (reader-core draft 14, ``reassign-device``): the
        former and the new assignee each get ``authorization_changed``, nobody else."""
        old, new = self.holder(device), self.users[to]
        if old is None or old.name == to or old.fleet != new.fleet:
            raise ValueError(f"reassign-device: {device} cannot move to {to}")
        old.devices.remove(device)
        new.devices.append(device)
        self.emit({old.name, to}, "authorization_changed", None)

    # ---- device assignment offers ----

    def assign_device(self, device: str, to: str) -> None:
        """Assign ``device`` to ``to``, with the identity it carries (an accepted offer). Its assignee gets
        ``authorization_changed``, as for any assignment."""
        user = self.users[to]
        if device not in user.devices:
            user.devices.append(device)
        user.identities += [n for n, i in self.identities.items() if i.get("device") == device and n not in user.identities]
        self.emit({to}, "authorization_changed", None)

    def advance_clock(self, to: str) -> None:
        """The offers' clock moves forward to ``to``; nothing is swept."""
        moved = parse_time(to)
        if moved < self.offers_now:
            raise ValueError("advance-clock: the clock never moves back")
        self.offers_now = moved

    def expire_offers(self) -> None:
        """A sweep that ends every pending offer, whatever the clock says."""
        for o in self.offers.values():
            if o["state"] == "pending":
                o["state"] = "expired"

    def withdraw_offer(self, offer: str) -> None:
        self.offers[offer]["state"] = "withdrawn"

    def lose_assign_right(self, user: str, fleet: str) -> None:
        self.users[user].owns.remove(fleet)

    def leave_fleet(self, user: str, fleet: str) -> None:
        if self.users[user].fleet != fleet:
            raise ValueError(f"leave-fleet: {user} is not in {fleet}")
        self.users[user].fleet = ""

    def set_update(self, device: str, state: str) -> None:
        if state == "open":
            self.open_updates.add(device)
        else:
            self.open_updates.discard(device)

    def device_status(self, device: str) -> None:
        """A status change of ``device`` (reader-core draft 14, ``device-status``), recorded for its assignee now. It
        reaches a user who held the device when it was recorded (here) and still holds it when a read is answered
        (``FakeReaderCore.read_events``): never a new assignee for a status of the former one's period."""
        u = self.holder(device)
        self.emit({u.name} if u is not None else set(), "device_status", device)

    def age_out(self) -> None:
        # Every cursor issued so far falls outside retention.
        self.event_seq += 1
        self.retention_floor = self.event_seq
        self.events = [e for e in self.events if e.seq > self.retention_floor]
        self.obs_seq += 1
        self.obs_floor = self.obs_seq
        self.obs_receptions = [r for r in self.obs_receptions if r.seq > self.obs_floor]

    # ---- observations ----

    def add_reception(self, observer: str, packet: str, rssi: int, snr: float = 0, *, ago_s: float = 0) -> ObsReception:
        self.obs_seq += 1
        r = ObsReception(self.obs_seq, observer, packet, now() - timedelta(seconds=ago_s), int(rssi), snr)
        self.obs_receptions.append(r)
        return r

    @staticmethod
    def obs_cursor(seq: int) -> str:
        return f"obc_{seq:08d}"

    def parse_obs_cursor(self, cursor: str) -> int | None:
        if not cursor.startswith("obc_"):
            return None
        try:
            seq = int(cursor[4:], 10)
        except ValueError:
            return None
        if seq < self.obs_floor or seq > self.obs_seq:
            return None
        return seq

    @staticmethod
    def cursor(seq: int) -> str:
        return f"evc_{seq:08d}"

    def parse_cursor(self, cursor: str) -> int | None:
        if not cursor.startswith("evc_"):
            return None
        try:
            seq = int(cursor[4:], 10)
        except ValueError:
            return None
        if seq < self.retention_floor or seq > self.event_seq:
            return None
        return seq

    # ---- lease keys ----

    def add_lease_key(self) -> LeaseKey:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

        priv = Ed25519PrivateKey.generate()
        pub = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        k = LeaseKey("lk_" + secrets.token_hex(6), priv, b64u(pub), now())
        self.lease_keys.append(k)
        return k

    def active_key(self) -> LeaseKey | None:
        return next((k for k in self.lease_keys if k.not_after is None), None)

    def rotate_lease_key(self) -> None:
        for k in self.lease_keys:
            if k.not_after is None:
                k.not_after = now()
        self.add_lease_key()

    def revoke_lease_keys(self) -> None:
        self.lease_keys = []
        self.add_lease_key()
